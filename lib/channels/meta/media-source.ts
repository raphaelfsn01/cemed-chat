/**
 * MediaSource da Meta (WhatsApp Cloud API): baixa o binário de uma mídia
 * RECEBIDA a partir do `media_id` que o webhook entrega.
 *
 * São duas idas, as duas com o token do número (Bearer):
 *   1. `GET graph.facebook.com/<versão>/<media_id>` → `{ url, mime_type, file_size }`;
 *   2. `GET <url>` → o binário. A URL expira em minutos, então não se guarda:
 *      cada tentativa pede uma nova.
 *
 * O token vai no header das duas chamadas, por isso a URL da etapa 2 só é seguida
 * se for https num host da própria Meta (`*.fbsbx.com`, onde a Meta hospeda os
 * anexos). Uma resposta adulterada da etapa 1 não leva o token a outro lugar.
 * Redirect não é seguido pelo mesmo motivo.
 */
import {
  MAX_MEDIA_BYTES,
  MediaTooLargeError,
  type FetchedMedia,
} from "@/lib/messaging/media/types";

const FETCH_TIMEOUT_MS = 30_000;

export interface MetaMediaCreds {
  token: string;
  graphVersion: string;
}

/** A URL de download é de um host da Meta, por https? */
export function urlDeMidiaMetaConfiavel(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  return host === "fbsbx.com" || host.endsWith(".fbsbx.com");
}

/** `media_id` da Meta: só dígitos. Qualquer outra coisa não vai para o path da Graph API. */
const MEDIA_ID = /^[0-9]{1,40}$/;

export async function fetchMetaMedia(
  mediaId: string,
  creds: MetaMediaCreds,
  hintMime?: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<FetchedMedia> {
  if (!MEDIA_ID.test(mediaId)) throw new Error("meta_media_id_invalido");
  const auth = { Authorization: `Bearer ${creds.token}` };

  const info = await fetchImpl(
    `https://graph.facebook.com/${creds.graphVersion}/${mediaId}`,
    { headers: auth, redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
  );
  if (!info.ok) throw new Error(`meta_media_info_${info.status}`);
  const meta = (await info.json()) as { url?: unknown; mime_type?: unknown; file_size?: unknown };

  if (typeof meta.file_size === "number" && meta.file_size > MAX_MEDIA_BYTES) {
    throw new MediaTooLargeError();
  }
  const url = typeof meta.url === "string" ? meta.url : "";
  if (!urlDeMidiaMetaConfiavel(url)) throw new Error("meta_media_url_nao_confiavel");

  const res = await fetchImpl(url, {
    headers: auth,
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`meta_media_${res.status}`);

  const declarado = Number(res.headers.get("content-length") ?? 0);
  if (declarado > MAX_MEDIA_BYTES) throw new MediaTooLargeError();
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.byteLength > MAX_MEDIA_BYTES) throw new MediaTooLargeError();

  const mime =
    (typeof meta.mime_type === "string" && meta.mime_type) ||
    res.headers.get("content-type") ||
    hintMime ||
    "application/octet-stream";
  return { buffer, mime };
}
