/**
 * Tipos de mensagem cujo conteúdo vira TEXTO antes de o agente responder
 * (áudio → transcrição, imagem → descrição, documento → extração).
 *
 * Vive fora do worker porque duas peças precisam da MESMA resposta e não podem
 * discordar: o worker que deriva e o drain que decide se vale esperar a
 * derivação antes de despachar o turno. Duas listas separadas divergiriam no
 * primeiro tipo novo, e o sintoma seria o agente respondendo "não consigo
 * ouvir" só para um formato.
 */
export const TIPOS_DERIVAVEIS: ReadonlySet<string> = new Set([
  "audio",
  "image",
  "document",
  "video",
]);

/** Estados finais de `messages.media_derived_status` — não há o que esperar. */
export const DERIVACAO_TERMINADA: ReadonlySet<string> = new Set(["ready", "failed"]);

/**
 * Corpo provisório de mídia recebida SEM legenda (canal oficial da Meta): `[audio]`,
 * `[image]`… Mantém o agente sabendo que chegou mídia mesmo antes (ou sem) a
 * derivação. O media-derive apaga o marcador quando o texto derivado fica pronto,
 * senão o contexto o mostraria como "legenda do cliente".
 */
export function marcadorDeMidia(tipo: string): string {
  return `[${tipo}]`;
}
