import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";

import type * as InboundTurn from "@/lib/agent-engine/agent/inbound-turn";
import type * as Providers from "@/lib/agent-engine/edge/llm/providers";
import type * as Queue from "@/lib/agent-engine/queue/queue";

/**
 * PROMESSA DE TRANSFERÊNCIA ENTREGUE VIRA TRANSFERÊNCIA (bug 3).
 *
 * Caso real (prova 1 de 25/11/2026, número de teste): o modelo enviou "Vou passar sua
 * conversa para a nossa equipe" e pediu o nome, mas não chamou `request_human_handoff`. O
 * runtime só concluía a transferência quando a tool tinha sido chamada e recusada; a
 * promessa sozinha não acionava ninguém, e o paciente esperou uma equipe que não sabia dele.
 *
 * Agora o texto ENTREGUE que anuncia a transferência a deixa pendente, e o runtime a conclui
 * no fim do turno. Oferta em pergunta ("quer que eu te passe para a equipe?") não conta.
 *
 * Postgres real e handler REAL do turno; só o modelo e o canal são dublês.
 */

const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}

process.env.NEXT_PUBLIC_SUPABASE_URL ??= "https://placeholder.supabase.co";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= "placeholder-anon";
process.env.SUPABASE_SERVICE_ROLE_KEY ??= "placeholder-service";

const PORT = Number(process.env.TEST_DB_PORT ?? 54329);
const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`,
  max: 4,
});

const ORG = "b3b3c4c4-0000-4000-8000-000000000001";
const CONTACT = "b3b3c4c4-0000-4000-8000-000000000002";
const SESSION = "b3b3c4c4-0000-4000-8000-000000000003";
const CONV = "b3b3c4c4-0000-4000-8000-000000000004";
const MSG = "b3b3c4c4-0000-4000-8000-000000000005";
const EVENTO = "b3b3c4c4-0000-4000-8000-000000000006";

type Modules = {
  inbound: typeof InboundTurn;
  createInboundTurnHandler: typeof InboundTurn.createInboundTurnHandler;
  queue: typeof Queue;
  createFakeRegistry: typeof Providers.createFakeRegistry;
};
let m: Modules;

let enviados: string[] = [];
let logs: string[] = [];

const USO = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

type Chamada = { toolName: string; input: Record<string, unknown> };

const CHECKPOINT = '{"commitments":[],"objections":[],"next_action":null,"rolling_summary":"x"}';

/** Modelo roteirizado: cada passo é uma lista de tool calls; acabou o roteiro, encerra em texto. */
function modeloRoteirizado(passos: Chamada[][]) {
  let n = 0;
  return async () => {
    const passo = passos[n++];
    if (passo === undefined) {
      return {
        content: [{ type: "text" as const, text: CHECKPOINT }],
        finishReason: { unified: "stop" as const, raw: undefined },
        usage: USO,
        warnings: [],
      };
    }
    return {
      content: passo.map((c, i) => ({
        type: "tool-call" as const,
        toolCallId: `c${n}-${i}`,
        toolName: c.toolName,
        input: JSON.stringify(c.input),
      })),
      finishReason: { unified: "tool-calls" as const, raw: undefined },
      usage: USO,
      warnings: [],
    };
  };
}

/** Dentro da janela horária do anti-ban (12h BRT). */
const DENTRO_DA_JANELA = new Date("2026-07-30T15:00:00Z");

function montaHandler(doGenerate: unknown) {
  const registra = (msg: string) => {
    logs.push(msg);
  };
  return m.createInboundTurnHandler({
    crmCfg: { supabase: {} as never },
    llmCfg: { anthropicApiKey: "fake" } as never,
    knobs: {
      historyLimit: 10,
      maxContextTokens: 1000,
      notesIndexMaxTokens: 500,
      maxSteps: 6,
      queuedRetryDelayMs: 1000,
      breaker: {
        exactFailureWarn: 2,
        exactFailureBlock: 5,
        sameToolFailureWarn: 3,
        sameToolFailureHalt: 8,
        noProgressWarn: 3,
        noProgressBlock: 5,
      },
    },
    log: { info: registra, warn: registra, error: registra },
    registry: m.createFakeRegistry(doGenerate as never),
    channel: () =>
      ({
        channel: "captura",
        send: async (i: { body: string }) => {
          enviados.push(i.body);
          return { kind: "sent" as const, idempotencyKey: "k", messageId: `m${enviados.length}` };
        },
        sessionHealth: async () => ({ healthy: true, status: "WORKING" }),
        capabilities: () => ({ freeform: true, media: true, audio: true }),
        costPerMessage: () => ({ currency: "BRL", cents: 0 }),
      }) as never,
    clock: () => DENTRO_DA_JANELA,
    sleep: async () => {},
  });
}

/** Roda o turno e devolve o erro (ou null) e o status final do job na fila. */
async function rodaTurno(
  handler: ReturnType<typeof montaHandler>,
): Promise<{ erro: Error | null; status: string }> {
  // O PG efêmero é compartilhado: neutraliza jobs alheios para o claim FIFO pegar o deste.
  await pool.query("update job_queue set status = 'done' where status = 'pending'");
  const { job } = await m.queue.enqueueJob(pool, ORG, {
    kind: "inbound_turn",
    leadId: CONTACT,
    payload: {
      conversation_id: CONV,
      contact_id: CONTACT,
      channel_session_id: SESSION,
      inbound_message_id: MSG,
      crm_event_id: EVENTO,
    },
    maxAttempts: 3,
  });
  const [claimed] = await m.queue.claimJobs(pool, { workerId: "ptr", maxConcurrency: 1 });
  expect(claimed?.id).toBe(job.id);
  let erro: Error | null = null;
  try {
    await handler(claimed!, pool, { workerId: "ptr" });
    await m.queue.completeJob(pool, claimed!.id, "ptr");
  } catch (err) {
    await m.queue.failJob(pool, claimed!.id, "ptr", err);
    erro = err as Error;
  }
  const { rows } = await pool.query<{ status: string }>(`select status from job_queue where id = $1`, [job.id]);
  return { erro, status: rows[0]!.status };
}

async function avisosNaCentral(): Promise<string[]> {
  const { rows } = await pool.query<{ title: string }>(
    `select title from agent_inbox_items where organization_id = $1 and ref_id = $2 and status = 'open'
      order by created_at`,
    [ORG, CONTACT],
  );
  return rows.map((r) => r.title);
}

async function forceHuman(): Promise<boolean> {
  const { rows } = await pool.query<{ force_human: boolean }>(
    `select force_human from contacts where organization_id = $1 and id = $2`,
    [ORG, CONTACT],
  );
  return rows[0]!.force_human;
}

beforeAll(async () => {
  m = {
    inbound: await import("@/lib/agent-engine/agent/inbound-turn"),
    createInboundTurnHandler: (await import("@/lib/agent-engine/agent/inbound-turn"))
      .createInboundTurnHandler,
    queue: await import("@/lib/agent-engine/queue/queue"),
    createFakeRegistry: (await import("@/lib/agent-engine/edge/llm/providers")).createFakeRegistry,
  };

  await pool.query(
    `insert into organizations (id, slug, legal_name, display_name)
     values ($1,'promessa-de-transferencia','Promessa de Transferência','Promessa de Transferência') on conflict (id) do nothing`,
    [ORG],
  );
  await pool.query(
    `insert into contacts (id, organization_id, name, phone_number)
     values ($1,$2,'Paciente Fictício','+5511900000132') on conflict (id) do nothing`,
    [CONTACT, ORG],
  );
  await pool.query(
    `insert into channel_sessions (id, organization_id, provider, waha_session_name,
                                   status, webhook_secret_encrypted)
     values ($1,$2,'waha','ptr-waha','WORKING','\\x00'::bytea)
     on conflict (id) do nothing`,
    [SESSION, ORG],
  );
  await pool.query(
    `insert into conversations (id, organization_id, contact_id, channel_session_id, status, is_group)
     values ($1,$2,$3,$4,'ai_handling',false) on conflict (id) do nothing`,
    [CONV, ORG, CONTACT, SESSION],
  );
  await pool.query(
    `insert into messages (id, organization_id, conversation_id, channel_session_id, contact_id,
       type, direction, status, body, sent_via, sent_at)
     values ($1,$2,$3,$4,$5,'text','inbound','delivered','Oi, quero marcar uma consulta','external_device', now())
     on conflict (id) do nothing`,
    [MSG, ORG, CONV, SESSION, CONTACT],
  );
  // Cada arquivo semeia o que usa: o turno precisa de um playbook de plataforma.
  await pool.query(
    `with v as (
       insert into playbook_versions (organization_id, layer, content)
       select null, 'platform', E'## Identidade\nAssistente de teste.'
       where not exists (select 1 from playbook_pointers where organization_id is null and layer = 'platform')
       returning id)
     insert into playbook_pointers (organization_id, layer, version_id)
     select null, 'platform', id from v`,
  );
});

beforeEach(async () => {
  enviados = [];
  logs = [];
  await pool.query(
    `update contacts set force_human = false, is_blocked = false where organization_id = $1 and id = $2`,
    [ORG, CONTACT],
  );
  await pool.query(
    `update conversations set status = 'ai_handling', bot_silenced_until = null
      where organization_id = $1 and id = $2`,
    [ORG, CONV],
  );
  for (const tabela of ["outbound_copies", "pacing_ledger"]) {
    await pool.query(`delete from ${tabela} where organization_id = $1 and channel_session_id = $2`, [
      ORG,
      SESSION,
    ]);
  }
  await pool.query(`delete from agent_inbox_items where ref_id = $1`, [CONTACT]);
  await pool.query(`delete from send_ledger where organization_id = $1 and contact_id = $2`, [ORG, CONTACT]);
  await pool.query(`delete from cron_jobs where organization_id = $1 and contact_id = $2`, [ORG, CONTACT]);
  await pool.query(
    `delete from messages where organization_id = $1 and conversation_id = $2 and direction = 'outbound'`,
    [ORG, CONV],
  );
});

async function motivoDaTransferencia(): Promise<string | null> {
  const { rows } = await pool.query<{ last_handoff_reason: string | null }>(
    `select last_handoff_reason from conversations where organization_id = $1 and id = $2`,
    [ORG, CONV],
  );
  return rows[0]!.last_handoff_reason;
}

const envio = (body: string) => ({ toolName: "send_message", input: { body } });

describe("promessa de transferência entregue vira transferência (bug 3)", () => {
  it("anunciou a transferência e não chamou a tool: o runtime transfere, com motivo próprio", async () => {
    const promessa =
      "Vou passar sua conversa para a nossa equipe, que te informa certinho. Pode me confirmar seu nome?";
    const { erro, status } = await rodaTurno(montaHandler(modeloRoteirizado([[envio(promessa)]])));

    expect(erro).toBeNull();
    expect(status).toBe("done");
    expect(enviados).toEqual([promessa]);
    expect(await forceHuman()).toBe(true);
    expect(await motivoDaTransferencia()).toBe(m.inbound.MOTIVO_HANDOFF_PROMETIDO);
    expect(logs).toContain(
      "handoff concluído pelo runtime: o turno anunciou a transferência ao paciente e o modelo não a chamou",
    );
    expect(await avisosNaCentral()).toHaveLength(1);
  });

  it("anunciou e chamou a tool: transfere uma vez só, com o motivo do modelo", async () => {
    const handoff = { toolName: "request_human_handoff", input: { reason: "pediu_humano" } };
    const { erro } = await rodaTurno(
      montaHandler(modeloRoteirizado([[envio("Vou passar sua conversa para a nossa equipe.")], [handoff]])),
    );

    expect(erro).toBeNull();
    expect(await forceHuman()).toBe(true);
    expect(await motivoDaTransferencia()).toBe("pediu_humano");
    expect(await avisosNaCentral()).toHaveLength(1);
  });

  it("oferta em pergunta não transfere: o paciente ainda não respondeu", async () => {
    const { erro } = await rodaTurno(
      montaHandler(modeloRoteirizado([[envio("Quer que eu te passe para a nossa equipe?")]])),
    );

    expect(erro).toBeNull();
    expect(await forceHuman()).toBe(false);
    expect(await avisosNaCentral()).toEqual([]);
  });

  it("anúncio barrado pelo spinning: o código manda o aviso fixo e a transferência sai (prova de 28/11)", async () => {
    // O mesmo anúncio já saiu para outros pacientes pelo número: o `mass_identical` o barra.
    const anuncio = "Vou passar sua conversa para a nossa equipe, que vai te ajudar com o agendamento.";
    const { recordCopy } = await import("@/lib/agent-engine/spinning/store");
    await recordCopy(pool, ORG, SESSION, anuncio);
    await recordCopy(pool, ORG, SESSION, anuncio);
    // O contato JÁ recebeu mensagem nossa antes (o dublê do canal não grava o ledger): a
    // isenção da 1ª resposta não se aplica, como na produção.
    const { job: anterior } = await m.queue.enqueueJob(pool, ORG, {
      kind: "inbound_turn",
      leadId: CONTACT,
      payload: { conversation_id: CONV, contact_id: CONTACT, channel_session_id: SESSION, inbound_message_id: MSG, crm_event_id: EVENTO },
      maxAttempts: 1,
    });
    await pool.query(`update job_queue set status = 'done' where id = $1`, [anterior.id]);
    await pool.query(
      `insert into send_ledger (organization_id, contact_id, job_id, seq, body_hash, status)
       values ($1,$2,$3,1,'semente','accepted')`,
      [ORG, CONTACT, anterior.id],
    );

    const { erro } = await rodaTurno(
      montaHandler(modeloRoteirizado([[envio("Entendido, Andrea!")], [envio(anuncio)]])),
    );

    expect(erro).toBeNull();
    expect(enviados[0]).toBe("Entendido, Andrea!");
    // Antes: o paciente lia só "Entendido, Andrea!" e era transferido sem saber.
    expect(enviados).toHaveLength(2);
    expect(enviados[1]).toContain("Vou passar sua conversa agora para uma pessoa da nossa equipe.");
    expect(logs).toContain("aviso de transferência do modelo barrado pelo spinning — aviso fixo enviado pelo código");
    expect(await forceHuman()).toBe(true);
  });

  it("resposta comum não transfere", async () => {
    const { erro } = await rodaTurno(
      montaHandler(modeloRoteirizado([[envio("Claro! Qual especialidade você procura?")]])),
    );

    expect(erro).toBeNull();
    expect(await forceHuman()).toBe(false);
  });
});
