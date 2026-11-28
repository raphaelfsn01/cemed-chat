import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

import type * as Live from "@/lib/agent-engine/flywheel/live";
import type * as Providers from "@/lib/agent-engine/edge/llm/providers";

/**
 * O FLYWHEEL JULGA COM O PROVIDER E O MODELO QUE O TURNO USOU.
 *
 * Caso real (15/11 a 28/11/2026, produção): toda rodada agendada do flywheel falhava com
 * `claude-haiku-4-5 is not a valid model ID`. O módulo fixava o id NU da Anthropic
 * (`claude-haiku-4-5`) e mandava pelo provider da org — a OpenRouter, que só aceita id
 * qualificado (`anthropic/claude-haiku-4.5`). 39+ falhas, uma a cada 6h, sem alerta.
 *
 * A regra é a de `aux-model-args.ts`: modelo e provider vêm SEMPRE do mesmo lugar. O
 * flywheel julga um turno que já rodou, e a chamada `agent_turn` desse turno, em
 * `llm_calls`, diz exatamente qual provider e qual modelo funcionaram ali. Cair no
 * `default_model` da org não serve: na produção do CEMED ele é o modelo caro, e a
 * doutrina é rodar o que é barato.
 *
 * Postgres real; o provider é um dublê que SÓ conhece `openrouter` e registra o id do
 * modelo pedido — provider errado vira erro, como na produção.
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
  max: 2,
});

const ORG = "f17ee1f1-0000-4000-8000-000000000001";
const CONTATO = "f17ee1f1-0000-4000-8000-000000000002";
const JOB = "f17ee1f1-0000-4000-8000-000000000003";
/** Turno mais antigo cujo provider ficou sem credencial: não pode derrubar a rodada. */
const JOB_SEM_CREDENCIAL = "f17ee1f1-0000-4000-8000-000000000004";

/** O que o turno usou de fato (o mesmo par da produção do CEMED). */
const PROVIDER_DO_TURNO = "openrouter";
const MODELO_DO_TURNO = "google/gemini-2.5-flash";

let live: typeof Live;
let providers: typeof Providers;

const silencioso = { info: () => {}, warn: () => {}, error: () => {} };

beforeAll(async () => {
  live = await import("@/lib/agent-engine/flywheel/live");
  providers = await import("@/lib/agent-engine/edge/llm/providers");

  // O default da org é OUTRO provider (anthropic, sem chave) e um modelo caro: se o
  // flywheel ignorar o provider do turno, ou cair no default, o dublê — que só conhece
  // openrouter — nem chega a ser chamado e a rodada não julga nada.
  await pool.query(
    `insert into organizations (id, slug, legal_name, display_name, settings)
     values ($1, 'flywheel-modelo', 'Flywheel Modelo', 'Flywheel Modelo',
             '{"llm":{"provider":"anthropic","default_model":"anthropic/claude-sonnet-5"}}')
     on conflict (id) do update set settings = excluded.settings`,
    [ORG],
  );
  await pool.query(
    `insert into contacts (id, organization_id, display_name) values ($1, $2, 'Contato Flywheel')
     on conflict do nothing`,
    [CONTATO, ORG],
  );
  // created_at no futuro: a coleta pega os N turnos mais recentes do BANCO inteiro, e o
  // PG efêmero é compartilhado com os outros arquivos da suíte.
  await pool.query(
    `insert into job_queue (id, organization_id, contact_id, kind, status, created_at)
     values ($1, $2, $3, 'inbound_turn', 'done', now() + interval '1 day')
     on conflict (id) do nothing`,
    [JOB, ORG, CONTATO],
  );
  await pool.query(
    `insert into llm_calls (organization_id, contact_id, job_id, purpose, provider, model)
     values ($1, $2, $3, 'agent_turn', $4, $5)`,
    [ORG, CONTATO, JOB, PROVIDER_DO_TURNO, MODELO_DO_TURNO],
  );
  await pool.query(
    `insert into job_queue (id, organization_id, contact_id, kind, status, created_at)
     values ($1, $2, $3, 'inbound_turn', 'done', now() + interval '12 hours')
     on conflict (id) do nothing`,
    [JOB_SEM_CREDENCIAL, ORG, CONTATO],
  );
  await pool.query(
    `insert into llm_calls (organization_id, contact_id, job_id, purpose, provider, model)
     values ($1, $2, $3, 'agent_turn', 'anthropic', 'claude-haiku-4-5')`,
    [ORG, CONTATO, JOB_SEM_CREDENCIAL],
  );
});

afterAll(async () => {
  await pool.query(`delete from organizations where id = $1`, [ORG]);
  await pool.end();
});

describe("flywheel: provider e modelo do turno julgado", () => {
  it("julga com o provider e o modelo que o turno usou — não com id fixo nem com o default da org", async () => {
    const pedidos: Array<{ provider: string; modelo: string }> = [];
    const dublê = providers.createFakeRegistry(undefined, {
      text: '{"verdict":"yes","missing_facts":[]}',
    });
    const registry = {
      openrouter: (apiKey: string, modelo: string) => {
        pedidos.push({ provider: "openrouter", modelo });
        return dublê.fake!(apiKey, modelo);
      },
    };

    const res = await live.runFlywheelOnce(
      pool,
      { openrouterApiKey: "fake" } as never,
      { limit: 2, log: silencioso as never, registry },
    );

    expect(pedidos).toEqual([{ provider: "openrouter", modelo: MODELO_DO_TURNO }]);
    // O turno sem credencial falha SOZINHO: o outro é julgado do mesmo jeito.
    expect(res.judged).toBe(1);
    expect(res.failed).toBe(1);

    const { rows } = await pool.query<{ model: string; judge_family: string }>(
      `select model, judge_family from flywheel_judge_verdicts where trace_id = $1`,
      [JOB],
    );
    // O registro diz com o que se julgou de verdade — não um nome fixo que nunca rodou.
    expect(rows).toEqual([{ model: MODELO_DO_TURNO, judge_family: "google" }]);
  });
});
