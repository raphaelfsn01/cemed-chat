import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));

import { audit } from "@/lib/audit";
import { ingestMetaInbound } from "@/lib/channels/meta/ingest";
import type { InboundMessageEvent } from "@/lib/channels/meta/webhook";
import { dispatchWahaEvent, type WahaEnvelope } from "@/lib/waha/ingest";

/**
 * MENSAGEM QUE CHEGA PELO CANAL OFICIAL DA META ACORDA O AGENTE.
 *
 * O defeito: `ingestMetaInbound` gravava a mensagem, carimbava a conversa e
 * parava. Quem acorda o agente é o evento `ai_agent.dispatch_requested` — o
 * único que o drain do worker consome —, e só o ingest do WAHA o emitia. O
 * trigger de `messages` emite `message.received`, que nenhum consumidor converte
 * em turno. Resultado: o paciente que escrevia pelo número oficial ficava sem
 * resposta, com a mensagem aparecendo no inbox e nenhum erro em log.
 *
 * Todas as provas do agente até então tinham sido pelo WAHA, por isso ninguém
 * viu. O teste compara os dois canais lado a lado: o payload do despacho tem de
 * ser O MESMO, porque o drain valida um contrato só (`dispatchPayloadSchema`).
 */

interface Chamada {
  fn: string;
  args: Record<string, unknown>;
}

/**
 * Admin de mentira com cadeia livre: todo método devolve a própria cadeia, e o
 * fim (`maybeSingle` ou `await`) devolve o que a tabela teria. Registra RPCs e
 * escritas para o teste conferir.
 */
function adminFalso() {
  const rpcs: Chamada[] = [];
  const updates: Array<{ table: string; patch: Record<string, unknown> }> = [];
  const inserts: Array<{ table: string; row: Record<string, unknown> }> = [];

  const linhaDe = (table: string, op: string): unknown => {
    if (table === "channel_sessions") return { id: "sessao-1", organization_id: "org-1" };
    if (table === "messages" && op === "insert") return { id: "msg-1" };
    return null;
  };

  const from = (table: string) => {
    let op = "select";
    const cadeia: Record<string, unknown> = {};
    const devolve = () => cadeia;
    for (const m of ["select", "eq", "is", "in", "limit", "order"]) cadeia[m] = devolve;
    cadeia.insert = (row: Record<string, unknown>) => {
      op = "insert";
      inserts.push({ table, row });
      return cadeia;
    };
    cadeia.update = (patch: Record<string, unknown>) => {
      op = "update";
      updates.push({ table, patch });
      return cadeia;
    };
    cadeia.maybeSingle = async () => ({ data: linhaDe(table, op), error: null });
    cadeia.then = (ok: (v: unknown) => unknown) => ok({ data: null, error: null });
    return cadeia;
  };

  const admin = {
    from,
    rpc: async (fn: string, args: Record<string, unknown>) => {
      rpcs.push({ fn, args });
      if (fn === "fn_upsert_wa_contact") return { data: "contato-1", error: null };
      if (fn === "fn_upsert_wa_conversation") return { data: "conversa-1", error: null };
      return { data: "evento-1", error: null };
    },
  };
  return { admin, rpcs, updates, inserts };
}

function eventoMeta(over: Partial<InboundMessageEvent> = {}): InboundMessageEvent {
  return {
    kind: "inbound_message",
    wabaId: "waba-1",
    phoneNumberId: "pnid-1",
    externalId: "wamid.ABC",
    from: "5522999998888",
    profileName: "Paciente",
    sentAt: new Date("2026-12-16T12:00:00Z"),
    type: "text",
    rawType: "text",
    text: "Bom dia, queria marcar uma consulta",
    media: null,
    ...over,
  };
}

const ENVELOPE_WAHA: WahaEnvelope = {
  event: "message",
  session: "default",
  payload: {
    id: "false_5522999998888@c.us_ABC",
    from: "5522999998888@c.us",
    fromMe: false,
    body: "Bom dia, queria marcar uma consulta",
    timestamp: 1_760_000_000,
  },
};

const despachos = (rpcs: Chamada[]) =>
  rpcs.filter((c) => c.fn === "emit_event" && c.args.p_event_type === "ai_agent.dispatch_requested");

describe("inbound da Meta acorda o agente", () => {
  beforeEach(() => vi.mocked(audit).mockClear());

  it("emite ai_agent.dispatch_requested com o contrato que o drain consome", async () => {
    const { admin, rpcs } = adminFalso();

    const r = await ingestMetaInbound(admin as never, eventoMeta(), "req-1");

    expect(r.status).toBe("ingested");
    const d = despachos(rpcs);
    expect(d, "a mensagem da Meta entrou e o agente não foi acordado").toHaveLength(1);
    expect(d[0]!.args).toMatchObject({
      p_entity_kind: "message",
      p_entity_id: "msg-1",
      p_organization_id: "org-1",
      p_payload: {
        organization_id: "org-1",
        conversation_id: "conversa-1",
        contact_id: "contato-1",
        channel_session_id: "sessao-1",
        inbound_message_id: "msg-1",
      },
    });
  });

  it("o payload do despacho é o MESMO nos dois canais", async () => {
    const meta = adminFalso();
    await ingestMetaInbound(meta.admin as never, eventoMeta(), "req-1");
    const waha = adminFalso();
    await dispatchWahaEvent(waha.admin as never, { id: "sessao-1", organization_id: "org-1" } as never, ENVELOPE_WAHA, "req-1");

    const [dm] = despachos(meta.rpcs);
    const [dw] = despachos(waha.rpcs);
    expect(dw, "o WAHA deixou de despachar — o controle do teste quebrou").toBeDefined();
    expect(dm?.args.p_payload).toEqual(dw!.args.p_payload);
  });

  it("mensagem repetida pela Meta (23505) não acorda o agente de novo", async () => {
    const { admin, rpcs } = adminFalso();
    const fromOriginal = admin.from;
    admin.from = (table: string) => {
      const c = fromOriginal(table) as Record<string, unknown>;
      if (table === "messages") {
        c.insert = () => ({
          select: () => ({ maybeSingle: async () => ({ data: null, error: { code: "23505", message: "dup" } }) }),
        });
      }
      return c;
    };

    const r = await ingestMetaInbound(admin as never, eventoMeta(), "req-1");

    expect(r.status).toBe("duplicate");
    expect(despachos(rpcs)).toHaveLength(0);
  });

  it("registra message.received na auditoria, como o WAHA", async () => {
    const { admin } = adminFalso();
    await ingestMetaInbound(admin as never, eventoMeta(), "req-1");

    const acoes = vi.mocked(audit).mock.calls.map(([e]) => e.action);
    expect(acoes).toContain("message.received");
  });

  it("palavra de opt-out bloqueia o contato também pela Meta", async () => {
    const { admin, updates } = adminFalso();
    await ingestMetaInbound(admin as never, eventoMeta({ text: "PARAR" }), "req-1");

    const bloqueio = updates.find((u) => u.table === "contacts");
    expect(bloqueio?.patch).toMatchObject({ is_blocked: true, blocked_reason: "stop_keyword" });
    const acoes = vi.mocked(audit).mock.calls.map(([e]) => e.action);
    expect(acoes).toContain("contact.blocked");
  });

  it("texto comum não bloqueia ninguém", async () => {
    const { admin, updates } = adminFalso();
    await ingestMetaInbound(admin as never, eventoMeta(), "req-1");
    expect(updates.some((u) => u.table === "contacts")).toBe(false);
  });

  it("mídia da Meta pede o download (media.persist_requested) com o id da mensagem", async () => {
    // Sem isto a mídia nunca era baixada: sem arquivo, sem transcrição do áudio e
    // sem descrição da imagem — o agente só via o marcador.
    const { admin, rpcs, inserts } = adminFalso();
    await ingestMetaInbound(
      admin as never,
      eventoMeta({ type: "audio", rawType: "audio", text: null, media: { id: "123", url: null, mime: "audio/ogg", voice: true } }),
      "req-1",
    );
    const pedido = rpcs.find((c) => c.fn === "emit_event" && c.args.p_event_type === "media.persist_requested");
    expect(pedido?.args).toMatchObject({
      p_entity_id: "msg-1",
      p_organization_id: "org-1",
      p_payload: { message_id: "msg-1", conversation_id: "conversa-1" },
    });
    const linha = inserts.find((i) => i.table === "messages")!.row;
    expect(linha.metadata).toMatchObject({ meta_media_id: "123", meta_type: "audio" });
    // A derivação vai acontecer: o drain deve esperá-la, então nada de estado final aqui.
    expect(linha.media_derived_status).toBeUndefined();
  });

  it("texto não pede download de mídia", async () => {
    const { admin, rpcs } = adminFalso();
    await ingestMetaInbound(admin as never, eventoMeta(), "req-1");
    expect(rpcs.some((c) => c.args.p_event_type === "media.persist_requested")).toBe(false);
  });

  it("áudio da Meta chega ao agente como [audio], não como mensagem em branco", async () => {
    const { admin, inserts, rpcs } = adminFalso();
    await ingestMetaInbound(
      admin as never,
      eventoMeta({ type: "audio", rawType: "audio", text: null, media: { id: "m1", url: null, mime: "audio/ogg", voice: true } }),
      "req-1",
    );
    expect(inserts.find((i) => i.table === "messages")!.row.body).toBe("[audio]");
    expect(despachos(rpcs)).toHaveLength(1);
  });

  it("aviso de sistema da Meta (troca de número) não acorda o agente", async () => {
    const { admin, rpcs } = adminFalso();
    await ingestMetaInbound(admin as never, eventoMeta({ type: "system", rawType: "system", text: "mudou de número" }), "req-1");
    expect(despachos(rpcs)).toHaveLength(0);
  });

  it("figurinha não ganha marcador no corpo", async () => {
    const { admin, inserts } = adminFalso();
    await ingestMetaInbound(
      admin as never,
      eventoMeta({ type: "sticker", rawType: "sticker", text: null, media: { id: "5", url: null, mime: "image/webp", voice: false } }),
      "req-1",
    );
    expect(inserts.find((i) => i.table === "messages")!.row.body).toBeNull();
  });

  it("reação 👍 entra no histórico mas não acorda o agente (Meta)", async () => {
    const { admin, inserts, rpcs } = adminFalso();
    const r = await ingestMetaInbound(admin as never, eventoMeta({ type: "reaction", rawType: "reaction", text: "👍" }), "req-1");
    expect(r.status).toBe("ingested");
    expect(inserts.some((i) => i.table === "messages")).toBe(true);
    expect(despachos(rpcs)).toHaveLength(0);
  });
});
