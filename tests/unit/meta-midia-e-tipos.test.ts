import { describe, expect, it, vi } from "vitest";

import { conteudoDaMensagemMeta, parseMetaWebhook } from "@/lib/channels/meta/webhook";
import { fetchMetaMedia, urlDeMidiaMetaConfiavel } from "@/lib/channels/meta/media-source";
import {
  GOOGLE_MEDIA_MODEL_PADRAO,
  MAX_INLINE_BYTES,
  googleDescribeImage,
  googleTranscriptionProvider,
  mimeParaGemini,
} from "@/lib/messaging/media/google-gemini";

/** O que o CHECK `messages_type_check` aceita (baseline, apêndice da migration de template). */
const TIPOS_DO_BANCO = new Set([
  "text", "image", "video", "audio", "document", "sticker",
  "location", "contact", "reaction", "system", "template",
]);

describe("tipos da Meta viram tipos que o banco aceita, sem perder o conteúdo", () => {
  const casos: Array<[string, Record<string, unknown>, string, string | null]> = [
    ["texto", { type: "text", text: { body: "oi" } }, "text", "oi"],
    ["botão de lista/resposta (interactive)",
      { type: "interactive", interactive: { type: "button_reply", button_reply: { id: "b1", title: "Quero agendar" } } },
      "text", "Quero agendar"],
    ["item de lista com descrição",
      { type: "interactive", interactive: { type: "list_reply", list_reply: { id: "l1", title: "Cardiologia", description: "Consulta" } } },
      "text", "Cardiologia — Consulta"],
    ["resposta rápida de template (button)", { type: "button", button: { text: "Sim, confirmo", payload: "SIM" } }, "text", "Sim, confirmo"],
    ["cartão de contato (contacts)",
      { type: "contacts", contacts: [{ name: { formatted_name: "Maria" }, phones: [{ phone: "+55 22 99999-0000" }] }] },
      "contact", "Contato compartilhado — Maria: +55 22 99999-0000"],
    ["localização", { type: "location", location: { latitude: -22.5, longitude: -41.9, name: "CEMED" } }, "location", "Localização: CEMED (-22.5, -41.9)"],
    ["legenda de imagem", { type: "image", image: { id: "1", caption: "meu pedido de exame" } }, "image", "meu pedido de exame"],
    ["áudio", { type: "audio", audio: { id: "2" } }, "audio", null],
    ["reação", { type: "reaction", reaction: { emoji: "👍", message_id: "x" } }, "reaction", "👍"],
    ["não suportado", { type: "unsupported", errors: [{ code: 131051 }] }, "text", "[unsupported]"],
    ["aviso da Meta (troca de número)", { type: "system", system: { body: "Fulano mudou de número" } }, "system", "Fulano mudou de número"],
    ["tipo que a Meta inventar amanhã", { type: "order", order: {} }, "text", "[order]"],
  ];

  it.each(casos)("%s", (_nome, raw, tipo, texto) => {
    const r = conteudoDaMensagemMeta(raw);
    expect(TIPOS_DO_BANCO.has(r.type), `${r.type} viola messages_type_check`).toBe(true);
    expect(r.type).toBe(tipo);
    expect(r.text).toBe(texto);
  });

  it("o parser entrega o tipo normalizado e guarda o tipo cru", () => {
    const [e] = parseMetaWebhook({
      object: "whatsapp_business_account",
      entry: [{
        id: "waba-1",
        changes: [{
          field: "messages",
          value: {
            metadata: { phone_number_id: "pn-1" },
            messages: [{ id: "wamid.1", from: "5522999990000", timestamp: "1760000000", type: "button", button: { text: "Sim" } }],
          },
        }],
      }],
    });
    expect(e).toMatchObject({ kind: "inbound_message", type: "text", rawType: "button", text: "Sim", media: null });
  });
});

describe("download de mídia da Meta", () => {
  const creds = { token: "tok-segredo", graphVersion: "v22.0" };

  function fetchFalso(urlDoArquivo: string, corpo = Buffer.from("OggS-audio")) {
    const chamadas: Array<{ url: string; init?: RequestInit }> = [];
    const impl = (async (url: string, init?: RequestInit) => {
      chamadas.push({ url, init });
      if (url.startsWith("https://graph.facebook.com/")) {
        return new Response(JSON.stringify({ url: urlDoArquivo, mime_type: "audio/ogg", file_size: corpo.length }), { status: 200 });
      }
      return new Response(corpo, { status: 200, headers: { "content-length": String(corpo.length) } });
    }) as unknown as typeof fetch;
    return { impl, chamadas };
  }

  it("pede a URL pelo media_id e baixa o binário com o token", async () => {
    const { impl, chamadas } = fetchFalso("https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=123");
    const m = await fetchMetaMedia("123", creds, null, impl);

    expect(m.mime).toBe("audio/ogg");
    expect(m.buffer.toString()).toBe("OggS-audio");
    expect(chamadas[0]!.url).toBe("https://graph.facebook.com/v22.0/123");
    expect(chamadas.map((c) => (c.init?.headers as Record<string, string>).Authorization)).toEqual([
      "Bearer tok-segredo",
      "Bearer tok-segredo",
    ]);
  });

  it("não leva o token para uma URL fora da Meta", async () => {
    const { impl, chamadas } = fetchFalso("https://atacante.example/roubo");
    await expect(fetchMetaMedia("123", creds, null, impl)).rejects.toThrow("meta_media_url_nao_confiavel");
    expect(chamadas).toHaveLength(1);
  });

  it("media_id que não é número não chega ao path da Graph API", async () => {
    const { impl, chamadas } = fetchFalso("https://lookaside.fbsbx.com/x");
    await expect(fetchMetaMedia("../me/accounts", creds, null, impl)).rejects.toThrow("meta_media_id_invalido");
    expect(chamadas).toHaveLength(0);
  });

  it.each([
    ["https://lookaside.fbsbx.com/a", true],
    ["http://lookaside.fbsbx.com/a", false],
    ["https://fbsbx.com.atacante.example/a", false],
    ["https://evilfbsbx.com/a", false],
    ["não é url", false],
  ])("URL %s confiável? %s", (url, esperado) => {
    expect(urlDeMidiaMetaConfiavel(url)).toBe(esperado);
  });
});

describe("transcrição e visão pelo Google (Gemini)", () => {
  function fetchGemini(texto: string) {
    const chamadas: Array<{ url: string; init: RequestInit }> = [];
    const impl = (async (url: string, init: RequestInit) => {
      chamadas.push({ url, init });
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: texto }] } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    return { impl, chamadas };
  }

  it("transcreve o áudio: modelo padrão, chave no header e áudio inline", async () => {
    const { impl, chamadas } = fetchGemini("  Bom dia, quero marcar um exame.  ");
    const t = await googleTranscriptionProvider({ apiKey: "g-key" }, impl).transcribe(Buffer.from("OggS"), "audio/ogg; codecs=opus");

    expect(t).toBe("Bom dia, quero marcar um exame.");
    const { url, init } = chamadas[0]!;
    expect(url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${GOOGLE_MEDIA_MODEL_PADRAO}:generateContent`);
    expect(url).not.toContain("g-key");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("g-key");
    const corpo = JSON.parse(init.body as string);
    expect(corpo.contents[0].parts[1].inline_data).toEqual({ mime_type: "audio/ogg", data: Buffer.from("OggS").toString("base64") });
  });

  it("descreve a imagem com o modelo configurado", async () => {
    const { impl, chamadas } = fetchGemini("Pedido médico de hemograma.");
    const d = await googleDescribeImage({ apiKey: "g-key", model: "gemini-x" }, impl)(Buffer.from("jpg"), "image/jpeg");
    expect(d).toBe("Pedido médico de hemograma.");
    expect(chamadas[0]!.url).toContain("/models/gemini-x:generateContent");
  });

  it("erro da API vira exceção (o drain re-tenta), não texto vazio calado", async () => {
    const impl = (async () => new Response("quota", { status: 429 })) as unknown as typeof fetch;
    await expect(googleTranscriptionProvider({ apiKey: "k" }, impl).transcribe(Buffer.from("a"), "audio/ogg")).rejects.toThrow("google_media_429");
  });

  it("400 (formato que o Gemini não lê) vira derivado vazio, sem retentativa", async () => {
    const impl = (async () => new Response("bad", { status: 400 })) as unknown as typeof fetch;
    await expect(googleTranscriptionProvider({ apiKey: "k" }, impl).transcribe(Buffer.from("a"), "audio/amr")).resolves.toBe("");
  });

  it.each([
    ["audio/ogg; codecs=opus", "audio/ogg"],
    ["audio/mpeg", "audio/mp3"],
    ["image/jpeg", "image/jpeg"],
  ])("mime %s vai ao Gemini como %s", (de, para) => {
    expect(mimeParaGemini(de)).toBe(para);
  });

  it("mídia acima do teto inline não é enviada", async () => {
    const impl = vi.fn() as unknown as typeof fetch;
    const t = await googleTranscriptionProvider({ apiKey: "k" }, impl).transcribe(Buffer.alloc(MAX_INLINE_BYTES + 1), "audio/ogg");
    expect(t).toBe("");
    expect(impl).not.toHaveBeenCalled();
  });
});
