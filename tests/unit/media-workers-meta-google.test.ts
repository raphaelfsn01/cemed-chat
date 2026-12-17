import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Os dois workers de mídia com o canal oficial da Meta e com o Google:
 *  - media-persist baixa pela Graph API quando a mensagem tem `meta_media_id`
 *    (e não `media_url`, que é do WAHA), com a credencial do número que recebeu;
 *  - media-derive usa o Gemini quando GOOGLE_GENERATIVE_AI_API_KEY existe, e
 *    apaga o marcador `[audio]` do corpo quando a transcrição fica pronta.
 */

const updates: Array<{ table: string; patch: Record<string, unknown> }> = [];
const consultas: Array<{ table: string; filtros: Array<[string, unknown]> }> = [];
const linhas: Record<string, unknown> = {};

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const filtros: Array<[string, unknown]> = [];
      consultas.push({ table, filtros });
      const cadeia: Record<string, unknown> = {
        select: () => cadeia,
        eq: (col: string, v: unknown) => {
          filtros.push([col, v]);
          return cadeia;
        },
        maybeSingle: async () => ({ data: linhas[table] ?? null, error: null }),
        update: (patch: Record<string, unknown>) => {
          updates.push({ table, patch });
          return cadeia;
        },
        then: (ok: (v: unknown) => unknown) => ok({ error: null }),
      };
      return cadeia;
    },
    storage: {
      from: () => ({
        upload: async () => ({ error: null }),
        download: async () => ({ data: new Blob([new Uint8Array([1, 2, 3])]), error: null }),
      }),
    },
    rpc: async () => ({ error: null }),
  }),
}));

vi.mock("@/lib/messaging/media/waha-source", () => ({ fetchWahaMedia: vi.fn() }));
vi.mock("@/lib/channels/meta/media-source", () => ({
  fetchMetaMedia: vi.fn(async () => ({ buffer: Buffer.from([9, 9]), mime: "audio/ogg" })),
}));
vi.mock("@/lib/channels/meta/credentials", () => ({
  resolveMetaCreds: vi.fn(async () => ({ phoneNumberId: "pn-1", token: "tok", graphVersion: "v22.0", source: "session" })),
}));
vi.mock("@/lib/agent-engine/edge/llm/credentials", () => ({
  resolveOrgLlmConfig: vi.fn(async () => {
    throw new Error("não deveria resolver a credencial da org com o Google configurado");
  }),
}));
vi.mock("@/lib/messaging/media/google-gemini", () => ({
  googleTranscriptionProvider: vi.fn(() => ({ transcribe: async () => "quero marcar um exame" })),
  googleDescribeImage: vi.fn(() => async () => "foto de um pedido médico"),
}));

import { resolveMetaCreds } from "@/lib/channels/meta/credentials";
import { fetchMetaMedia } from "@/lib/channels/meta/media-source";
import { fetchWahaMedia } from "@/lib/messaging/media/waha-source";
import { googleTranscriptionProvider } from "@/lib/messaging/media/google-gemini";
import { persistMessageMedia } from "@/workers/media-persist-worker";
import { deriveMessageMedia } from "@/workers/media-derive-worker";

function evento(tipo: string) {
  return {
    id: "ev1",
    organization_id: "org1",
    event_type: tipo,
    entity_kind: "message",
    entity_id: "msg1",
    payload: { message_id: "msg1" },
    metadata: {},
    consumed_by: [],
    attempts: 0,
  };
}

beforeEach(() => {
  updates.length = 0;
  consultas.length = 0;
  for (const k of Object.keys(linhas)) delete linhas[k];
  vi.mocked(fetchMetaMedia).mockClear();
  vi.mocked(fetchWahaMedia).mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe("media-persist com mídia da Meta", () => {
  it("baixa pela Graph API com o token do número da sessão da mensagem", async () => {
    linhas.messages = {
      id: "msg1",
      organization_id: "org1",
      conversation_id: "conv1",
      channel_session_id: "sessao-1",
      media_url: null,
      media_mime: "audio/ogg",
      media_storage_path: null,
      metadata: { meta_media_id: "778899", voice: true },
    };
    linhas.channel_sessions = { meta_phone_number_id: "pn-1" };

    const r = await persistMessageMedia(evento("media.persist_requested"));

    expect(r.status).toBe("ok");
    expect(fetchWahaMedia).not.toHaveBeenCalled();
    expect(resolveMetaCreds).toHaveBeenCalledWith(expect.anything(), "pn-1");
    expect(fetchMetaMedia).toHaveBeenCalledWith("778899", expect.objectContaining({ token: "tok" }), "audio/ogg");
    // A sessão é procurada DENTRO da organização da mensagem.
    const sessao = consultas.find((c) => c.table === "channel_sessions")!;
    expect(sessao.filtros).toEqual(expect.arrayContaining([["id", "sessao-1"], ["organization_id", "org1"]]));
    expect(updates.find((u) => u.table === "messages")?.patch).toMatchObject({
      media_storage_path: "org1/conv1/msg1.ogg",
    });
  });

  it("sem media_url e sem meta_media_id: nada a baixar", async () => {
    linhas.messages = {
      id: "msg1", organization_id: "org1", conversation_id: "conv1", channel_session_id: "s",
      media_url: null, media_mime: null, media_storage_path: null, metadata: {},
    };
    const r = await persistMessageMedia(evento("media.persist_requested"));
    expect(r.status).toBe("skipped");
    expect(fetchMetaMedia).not.toHaveBeenCalled();
  });
});

describe("media-derive com o Google", () => {
  const audioDaMeta = () => ({
    id: "msg1",
    organization_id: "org1",
    type: "audio",
    media_mime: "audio/ogg",
    media_storage_path: "org1/conv1/msg1.ogg",
    media_derived_status: null,
    body: "[audio]",
  });

  it("transcreve pelo Gemini e apaga o marcador [audio] do corpo", async () => {
    vi.stubEnv("GOOGLE_GENERATIVE_AI_API_KEY", "g-key");
    vi.stubEnv("GOOGLE_MEDIA_MODEL", "");
    linhas.messages = audioDaMeta();

    const r = await deriveMessageMedia(evento("media.derive_requested"));

    expect(r.status).toBe("ok");
    expect(googleTranscriptionProvider).toHaveBeenCalledWith({ apiKey: "g-key", model: undefined });
    expect(updates.find((u) => u.table === "messages")?.patch).toEqual({
      media_derived_text: "quero marcar um exame",
      media_derived_status: "ready",
      body: null,
    });
  });

  it("legenda escrita pelo paciente não é apagada", async () => {
    vi.stubEnv("GOOGLE_GENERATIVE_AI_API_KEY", "g-key");
    linhas.messages = { ...audioDaMeta(), type: "image", media_mime: "image/jpeg", body: "meu pedido" };

    await deriveMessageMedia(evento("media.derive_requested"));

    const patch = updates.find((u) => u.table === "messages")!.patch;
    expect(patch).toMatchObject({ media_derived_text: "foto de um pedido médico", media_derived_status: "ready" });
    expect(patch).not.toHaveProperty("body");
  });
});
