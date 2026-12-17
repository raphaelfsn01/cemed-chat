/**
 * Transcrição de áudio e descrição de imagem pela API do Google (Gemini).
 *
 * Uma chave só (`GOOGLE_GENERATIVE_AI_API_KEY`) cobre as duas coisas: o Gemini é
 * multimodal, ouve o áudio e olha a imagem na mesma chamada `generateContent`. É
 * a alternativa ao Whisper da OpenAI, que exigia chave OpenAI dedicada — sem ela,
 * o áudio do paciente ficava sem transcrição.
 *
 * REST direto, sem SDK novo: uma chamada, um formato estável, e o `fetch` injetável
 * deixa testar sem rede.
 *
 * ⚠️ Dado de saúde sai para o Google. Use chave de projeto PAGO: no nível gratuito
 * da API do Gemini o Google pode usar o conteúdo para melhorar os produtos dele.
 */
import { logger } from "@/lib/logger";
import type { TranscriptionProvider } from "@/lib/messaging/media/transcription";

/** Modelo padrão: faixa barata. Troque por `GOOGLE_MEDIA_MODEL` sem mexer em código. */
export const GOOGLE_MEDIA_MODEL_PADRAO = "gemini-3.5-flash-lite";

const BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const TIMEOUT_MS = 60_000;
/**
 * Dados inline têm teto de ~20MB por requisição na API. Acima disso seria preciso
 * a File API (upload separado); áudio e foto de WhatsApp ficam muito abaixo.
 */
export const MAX_INLINE_BYTES = 18 * 1024 * 1024;

export interface GoogleMediaCreds {
  apiKey: string;
  model?: string;
}

const PROMPT_AUDIO =
  "Transcreva literalmente este áudio, em português. Devolva só a transcrição, " +
  "sem comentários, sem aspas e sem rótulos. Se não houver fala compreensível, devolva vazio.";

const PROMPT_IMAGEM =
  "Descreva objetivamente esta imagem em 1 a 3 frases, em português, para a equipe de " +
  "atendimento de uma clínica médica entender o que o paciente enviou. Se houver texto " +
  "legível (pedido médico, guia, receita, carteirinha de convênio, documento), transcreva " +
  "o texto relevante. Não dê opinião médica.";

/**
 * Mime como o Gemini o conhece. Os parâmetros saem (`audio/ogg; codecs=opus` →
 * `audio/ogg`) e `audio/mpeg` vira `audio/mp3`, que é o nome da lista do Gemini.
 */
export function mimeParaGemini(mime: string): string {
  const base = mime.split(";")[0]!.trim().toLowerCase();
  return base === "audio/mpeg" ? "audio/mp3" : base;
}

async function gerar(
  creds: GoogleMediaCreds,
  prompt: string,
  midia: Buffer,
  mime: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  if (midia.byteLength > MAX_INLINE_BYTES) return ""; // grande demais para inline: sem derivado
  const modelo = creds.model || GOOGLE_MEDIA_MODEL_PADRAO;
  const res = await fetchImpl(`${BASE}/${encodeURIComponent(modelo)}:generateContent`, {
    method: "POST",
    // Chave no header, nunca na query string (CLAUDE.md: API key em URL vaza em log).
    headers: { "content-type": "application/json", "x-goog-api-key": creds.apiKey },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            { text: prompt },
            { inline_data: { mime_type: mimeParaGemini(mime), data: midia.toString("base64") } },
          ],
        },
      ],
      generationConfig: { temperature: 0 },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  // 400 = o Gemini recusou ESTA mídia (formato que ele não lê, como `audio/amr`).
  // Repetir dá o mesmo 400: sem derivado, e o agente segue com o marcador `[tipo]`
  // em vez de esperar as retentativas. Chave inválida (401/403), cota (429) e erro
  // do servidor continuam lançando — o drain re-tenta e a falha fica registrada.
  if (res.status === 400) {
    logger.warn("google-media: mídia recusada pelo Gemini", { mime: mimeParaGemini(mime), modelo });
    return "";
  }
  if (!res.ok) throw new Error(`google_media_${res.status}`);
  const json = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const partes = json.candidates?.[0]?.content?.parts ?? [];
  return partes
    .map((p) => p.text ?? "")
    .join("")
    .trim();
}

export function googleTranscriptionProvider(
  creds: GoogleMediaCreds,
  fetchImpl: typeof fetch = fetch,
): TranscriptionProvider {
  return { transcribe: (audio, mime) => gerar(creds, PROMPT_AUDIO, audio, mime, fetchImpl) };
}

export function googleDescribeImage(
  creds: GoogleMediaCreds,
  fetchImpl: typeof fetch = fetch,
): (buffer: Buffer, mime: string) => Promise<string> {
  return (buffer, mime) => gerar(creds, PROMPT_IMAGEM, buffer, mime, fetchImpl);
}
