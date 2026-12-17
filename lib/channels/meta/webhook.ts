/**
 * Webhook da Meta (Cloud API) — verificação e parse. **Puro e síncrono**: nada
 * aqui toca banco nem rede, para que cada regra seja testável sem ambiente.
 *
 * Duas diferenças em relação ao webhook do WAHA (`lib/waha/ingest.ts`), e as duas
 * já morderam quem tentou reaproveitar o outro:
 *
 *   1. **HMAC SHA-256, não SHA-512**, e o header vem prefixado: `X-Hub-Signature-256:
 *      sha256=<hex>`. Comparar sem tirar o prefixo reprova sempre.
 *   2. **A chave é o App Secret**, não um segredo por sessão. Um App Secret vale para
 *      todas as WABAs do app — por isso a rota ainda usa token no path, para amarrar
 *      o payload a UMA organização antes de confiar nele.
 *
 * `hub.challenge` (GET) faz parte do protocolo: a Meta só passa a entregar eventos
 * depois que o endpoint devolve o desafio **em texto puro** — não JSON, não
 * `{data:...}`. Envelopar quebra a verificação com uma mensagem inútil no dashboard.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** Assinatura da Meta: `sha256=<hex>` no header `X-Hub-Signature-256`. */
export function verifyMetaSignature(
  rawBody: string,
  signatureHeader: string | null,
  appSecret: string,
): boolean {
  if (!signatureHeader || !appSecret) return false;
  const [algo, received] = signatureHeader.split("=");
  if (algo !== "sha256" || !received) return false;

  const expected = createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");
  // timingSafeEqual estoura se os tamanhos diferem — comparar antes evita
  // transformar assinatura malformada em exceção 500.
  if (received.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(received, "hex"), Buffer.from(expected, "hex"));
}

/** Resposta do handshake de verificação (GET). `null` = recusar com 403. */
export function verificationChallenge(
  params: URLSearchParams,
  expectedVerifyToken: string,
): string | null {
  if (params.get("hub.mode") !== "subscribe") return null;
  if (!expectedVerifyToken) return null;
  if (params.get("hub.verify_token") !== expectedVerifyToken) return null;
  return params.get("hub.challenge");
}

/** Um template mudou de estado na Meta — o evento que a Fase 3a persegue. */
export interface TemplateStatusEvent {
  kind: "template_status";
  wabaId: string;
  templateName: string;
  templateLanguage: string;
  event: string;
  reason: string | null;
}

/**
 * Mensagem ENVIADA PELO CONTATO. A metade que faltava do canal: sem ela o oficial
 * é um megafone — o cliente responde e nada chega, nenhum lead se move, o agente não
 * acorda, e a janela de 24h (que deriva de `last_inbound_at`) nunca abre.
 */
export interface InboundMessageEvent {
  kind: "inbound_message";
  wabaId: string;
  /** Qual número NOSSO recebeu — é o que amarra a mensagem à sessão certa. */
  phoneNumberId: string;
  /** `wamid` — a chave de idempotência. A Meta re-entrega o que não recebe 2xx. */
  externalId: string;
  /**
   * `wa_id` do contato. **Pode vir sem o nono dígito** em celular brasileiro
   * (medido: 553198966398 para quem recebemos como 5531998966398) — quem resolve o
   * contato TEM de usar `phoneLookupVariants`, senão duplica a pessoa.
   */
  from: string;
  profileName: string | null;
  sentAt: Date;
  /**
   * Tipo JÁ no vocabulário de `messages.type` (ver `conteudoDaMensagemMeta`). A Meta
   * manda tipos que o banco não aceita (`interactive`, `button`, `contacts`, …);
   * gravá-los crus fazia o insert falhar e a mensagem sumir.
   */
  type: string;
  /** Tipo como a Meta mandou — diagnóstico e auditoria. */
  rawType: string;
  /** Texto legível: corpo, legenda da mídia, título do botão, contato, local. */
  text: string | null;
  media: {
    id: string;
    /** A Meta manda URL pronta, com `ext=` de expiração — baixe na hora, não guarde. */
    url: string | null;
    mime: string | null;
    /** Nota de voz de verdade (não anexo de áudio). */
    voice: boolean;
  } | null;
}

/** Status de entrega de uma mensagem que ENVIAMOS (sent/delivered/read/failed). */
export interface MessageStatusEvent {
  kind: "message_status";
  wabaId: string;
  externalId: string;
  status: string;
  recipient: string | null;
  errorCode: number | null;
  errorTitle: string | null;
}

export type MetaWebhookEvent = TemplateStatusEvent | MessageStatusEvent | InboundMessageEvent;

interface MetaChange {
  field?: string;
  value?: Record<string, unknown>;
}
interface MetaEntry {
  id?: string;
  changes?: MetaChange[];
}
export interface MetaWebhookEnvelope {
  object?: string;
  entry?: MetaEntry[];
}

/**
 * A Meta manda `rejected_reason: "NONE"` em template APROVADO (medido contra a WABA
 * real). Guardar o literal faz a tela anunciar um motivo de recusa que não existe.
 *
 * Mora aqui, no módulo puro, porque tem DOIS escritores da mesma coluna — o sync e
 * este webhook. Na prova ao vivo o webhook gravou `"NONE"` enquanto o sync gravava
 * `null`: a mesma linha ficava com convenções diferentes dependendo de quem a
 * tocou por último. Regra duplicada é regra que diverge.
 */
export function normalizeRejectedReason(v: unknown): string | null {
  const s = typeof v === "string" && v.length > 0 ? v : null;
  return s === null || s.toUpperCase() === "NONE" ? null : s;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Tipos de mídia que a Meta entrega com `id` para download pela Graph API. */
export const TIPOS_DE_MIDIA_META: ReadonlySet<string> = new Set([
  "image",
  "audio",
  "video",
  "document",
  "sticker",
]);

/**
 * O tipo da Meta traduzido para o vocabulário de `messages.type` (CHECK
 * `messages_type_check`), com o conteúdo legível que a equipe e o agente leem.
 *
 * Existe porque o ingest gravava o `type` cru. `interactive` (o paciente tocou
 * num botão ou item de lista), `button` (resposta rápida de template), `contacts`
 * (cartão de contato) e `unsupported` violam o CHECK: o insert falhava, a rota
 * devolvia 200 (para a Meta não re-entregar em loop) e a mensagem se perdia —
 * justamente a resposta de quem clicou num botão que NÓS mandamos.
 *
 * Regra: nada é descartado. O que o banco não tem como tipo próprio vira `text`
 * com o conteúdo por extenso; o desconhecido vira `text` com o marcador `[tipo]`,
 * para a equipe ver que algo chegou.
 */
export function conteudoDaMensagemMeta(raw: Record<string, unknown>): {
  type: string;
  text: string | null;
} {
  const tipo = str(raw.type) ?? "unknown";
  const corpo = obj(raw[tipo]);

  switch (tipo) {
    case "text":
      return { type: "text", text: str(corpo.body) };
    case "image":
    case "video":
    case "document":
      // Legenda é o que o paciente escreveu junto da mídia — não pode sumir.
      return { type: tipo, text: str(corpo.caption) };
    case "audio":
    case "sticker":
      return { type: tipo, text: null };
    case "reaction":
      return { type: "reaction", text: str(corpo.emoji) };
    case "interactive": {
      const resposta = obj(corpo.button_reply ?? corpo.list_reply ?? corpo.nfm_reply);
      const titulo = str(resposta.title) ?? str(resposta.body);
      const descricao = str(resposta.description);
      const texto = [titulo, descricao].filter(Boolean).join(" — ");
      return { type: "text", text: texto || "[interactive]" };
    }
    case "button":
      // Resposta rápida de TEMPLATE: o texto do botão é a resposta do paciente.
      return { type: "text", text: str(corpo.text) ?? str(corpo.payload) ?? "[button]" };
    case "contacts": {
      const lista = Array.isArray(raw.contacts) ? (raw.contacts as unknown[]) : [];
      const linhas = lista.map((c) => {
        const contato = obj(c);
        const nome = str(obj(contato.name).formatted_name) ?? "Contato";
        const fones = (Array.isArray(contato.phones) ? contato.phones : [])
          .map((f) => str(obj(f).phone))
          .filter((f): f is string => f !== null);
        return fones.length > 0 ? `${nome}: ${fones.join(", ")}` : nome;
      });
      return {
        type: "contact",
        text: linhas.length > 0 ? `Contato compartilhado — ${linhas.join("; ")}` : "[contato]",
      };
    }
    case "location": {
      const partes = [str(corpo.name), str(corpo.address)].filter(Boolean);
      const lat = typeof corpo.latitude === "number" ? corpo.latitude : null;
      const lng = typeof corpo.longitude === "number" ? corpo.longitude : null;
      if (lat !== null && lng !== null) partes.push(`(${lat}, ${lng})`);
      return {
        type: "location",
        text: partes.length > 0 ? `Localização: ${partes.join(" ")}` : "[localização]",
      };
    }
    case "system":
      // Aviso da própria Meta (ex.: o paciente trocou de número). Fica no histórico
      // para a equipe, mas não é fala do paciente — o agente não responde a ele.
      return { type: "system", text: str(corpo.body) ?? "[system]" };
    default:
      // `unsupported`, `order`, `request_welcome` e o que a Meta inventar.
      return { type: "text", text: `[${tipo}]` };
  }
}

/**
 * Extrai os eventos que nos interessam. **Evento desconhecido é IGNORADO, não erro** —
 * a Meta re-entrega tudo que não recebe 2xx, então devolver falha para um evento que
 * não nos interessa vira auto-DDoS: ela re-tenta o mesmo payload em backoff por horas.
 */
export function parseMetaWebhook(envelope: MetaWebhookEnvelope): MetaWebhookEvent[] {
  const out: MetaWebhookEvent[] = [];
  if (envelope?.object !== "whatsapp_business_account") return out;

  for (const entry of envelope.entry ?? []) {
    const wabaId = str(entry.id) ?? "";
    for (const change of entry.changes ?? []) {
      const v = change.value ?? {};

      if (change.field === "message_template_status_update") {
        const name = str(v.message_template_name);
        const language = str(v.message_template_language);
        if (!name || !language) continue; // payload capenga não vira linha meia-boca
        out.push({
          kind: "template_status",
          wabaId,
          templateName: name,
          templateLanguage: language,
          event: str(v.event) ?? "UNKNOWN",
          reason: normalizeRejectedReason(v.reason),
        });
        continue;
      }

      // Mensagens RECEBIDAS. Vem no mesmo `field: "messages"` das entregas — o que
      // separa é `messages[]` (do contato) vs `statuses[]` (das nossas). Tratar os
      // dois no mesmo `if` faria um mascarar o outro quando ambos vêm juntos.
      if (change.field === "messages" && Array.isArray(v.messages)) {
        const meta = (v.metadata ?? {}) as Record<string, unknown>;
        const contatos = Array.isArray(v.contacts) ? (v.contacts as Record<string, unknown>[]) : [];
        for (const raw of v.messages as Record<string, unknown>[]) {
          const id = str(raw.id);
          const from = str(raw.from);
          if (!id || !from) continue; // payload capenga não vira linha meia-boca

          const perfil = contatos.find((c) => str(c.wa_id) === from);
          const tipo = str(raw.type) ?? "unknown";
          const conteudo = conteudoDaMensagemMeta(raw);
          const corpoMidia = TIPOS_DE_MIDIA_META.has(tipo) ? obj(raw[tipo]) : undefined;

          out.push({
            kind: "inbound_message",
            wabaId,
            phoneNumberId: str(meta.phone_number_id) ?? "",
            externalId: id,
            from,
            profileName: str((perfil?.profile as Record<string, unknown> | undefined)?.name),
            // A Meta manda epoch em SEGUNDOS, string. Passar direto ao Date daria 1970.
            sentAt: new Date(Number(str(raw.timestamp) ?? "0") * 1000),
            type: conteudo.type,
            rawType: tipo,
            text: conteudo.text,
            media:
              corpoMidia && str(corpoMidia.id)
                ? {
                    id: str(corpoMidia.id)!,
                    url: str(corpoMidia.url),
                    mime: str(corpoMidia.mime_type),
                    voice: corpoMidia.voice === true,
                  }
                : null,
          });
        }
        continue;
      }

      if (change.field === "messages" && Array.isArray(v.statuses)) {
        for (const raw of v.statuses as Record<string, unknown>[]) {
          const id = str(raw.id);
          if (!id) continue;
          const errors = Array.isArray(raw.errors)
            ? (raw.errors as Record<string, unknown>[])
            : [];
          const first = errors[0] ?? {};
          out.push({
            kind: "message_status",
            wabaId,
            externalId: id,
            status: str(raw.status) ?? "unknown",
            recipient: str(raw.recipient_id),
            errorCode: typeof first.code === "number" ? first.code : null,
            errorTitle: str(first.title),
          });
        }
      }
      // Qualquer outro `field` cai fora de propósito — ver o comentário acima.
    }
  }
  return out;
}
