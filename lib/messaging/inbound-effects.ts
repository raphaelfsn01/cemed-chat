/**
 * O que acontece DEPOIS que uma mensagem recebida foi gravada — igual para todo
 * canal.
 *
 * Existe porque cada canal tinha a sua cópia e as cópias divergiram: o ingest do
 * canal de teste bloqueava o contato que mandava STOP, auditava `message.received`
 * e acordava o agente; o do canal oficial (por onde entram os pacientes) gravava a
 * mensagem e parava. O paciente escrevia, a mensagem aparecia no inbox,
 * e o agente nunca respondia — sem erro em log, porque nada falhava: o evento que
 * acorda o agente simplesmente não era emitido.
 *
 * Quem grava a mensagem (cada canal mapeia o seu payload) chama `applyInboundEffects`
 * UMA vez, só quando a mensagem é nova — reentrega (23505) não passa por aqui, senão
 * o agente responderia duas vezes à mesma mensagem.
 *
 * Fora daqui, de propósito:
 *  - o evento `message.received` do event_log: o trigger `trg_messages_emit_event`
 *    já o emite em TODO insert de `messages`, de qualquer canal (o ingest do
 *    canal de teste ainda emite um segundo à mão, legado anterior a este módulo — não copie para canal novo);
 *  - persistência de mídia: depende de como cada canal entrega o binário.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { audit } from "@/lib/audit";
import { logger } from "@/lib/logger";

/** Qualquer client com service role — os dois canais tipam o seu de jeito diferente. */
type Admin = SupabaseClient;

/** Palavra de opt-out no inbound → contato bloqueado (CLAUDE.md, STOP detection). */
export const STOP_RX = /\b(STOP|PARAR|SAIR|UNSUBSCRIBE)\b/i;

/**
 * Tipos que entram no histórico mas não pedem resposta. Uma reação 👍 à resposta
 * do agente abria um turno novo — o agente "respondia" a um joinha. `system` é
 * aviso do canal (ex.: troca de número), não fala do paciente. O restante do
 * engine já ignora `reaction` (aviso de transferência, reagendamento da janela).
 */
const NAO_ACORDA_O_AGENTE: ReadonlySet<string> = new Set(["reaction", "system"]);

export interface InboundGravada {
  organizationId: string;
  conversationId: string;
  contactId: string;
  channelSessionId: string;
  /** `messages.id` da linha recém-inserida. */
  messageId: string;
  body: string | null;
  /** `messages.type` gravado (decide se o agente acorda). */
  messageType: string;
  /** Tipo como o canal o informou (vai para a auditoria). */
  rawType: string | null;
  externalId: string;
}

export interface OrigemInbound {
  /**
   * Quem recebeu (ex.: o webhook de cada canal): entra no `metadata` do evento para
   * rastrear o caminho. Texto livre de propósito: este módulo não nomeia canal
   * (doutrina de restrição de canal, `pnpm lint:channels`).
   */
  source: string;
  requestId: string;
}

export async function applyInboundEffects(
  admin: Admin,
  m: InboundGravada,
  origem: OrigemInbound,
): Promise<void> {
  if (m.body && STOP_RX.test(m.body)) {
    const { error } = await admin
      .from("contacts")
      .update({ is_blocked: true, blocked_reason: "stop_keyword", blocked_at: new Date().toISOString() })
      .eq("organization_id", m.organizationId)
      .eq("id", m.contactId);
    if (error) {
      logger.error("inbound: falha ao bloquear contato por opt-out", {
        organization_id: m.organizationId,
        contact_id: m.contactId,
        erro: error.message,
      });
    } else {
      await audit({
        action: "contact.blocked",
        organizationId: m.organizationId,
        resourceType: "contact",
        requestId: origem.requestId,
        metadata: { reason: "stop_keyword", contact_id: m.contactId },
      });
    }
  }

  await audit({
    action: "message.received",
    organizationId: m.organizationId,
    resourceType: "message",
    requestId: origem.requestId,
    metadata: { conversation_id: m.conversationId, type: m.rawType, external_id: m.externalId },
  });

  if (NAO_ACORDA_O_AGENTE.has(m.messageType)) return;

  // O payload é o contrato do drain (`dispatchPayloadSchema` em
  // lib/agent-engine/edge/crm/drain.ts) — o mesmo para todo canal.
  // Esperado (await), não solto: uma rota serverless pode encerrar antes de uma
  // promise solta terminar, e aí o agente não acorda sem deixar rastro.
  // Falha aqui não derruba o webhook (a mensagem já está gravada), mas fica no log.
  const { error } = await admin.rpc("emit_event" as never, {
    // Literal, não constante: o guardião tests/unit/evento-comando-tem-consumidor
    // acha os emissores procurando `p_event_type: "<tipo>"` no código.
    p_event_type: "ai_agent.dispatch_requested",
    p_entity_kind: "message",
    p_entity_id: m.messageId,
    p_payload: {
      organization_id: m.organizationId,
      conversation_id: m.conversationId,
      contact_id: m.contactId,
      channel_session_id: m.channelSessionId,
      inbound_message_id: m.messageId,
    },
    p_metadata: { source: origem.source, request_id: origem.requestId },
    p_organization_id: m.organizationId,
  } as never);
  if (error) {
    logger.error("inbound: falha ao emitir dispatch do agente", {
      organization_id: m.organizationId,
      message_id: m.messageId,
      source: origem.source,
      erro: error.message,
    });
  }
}
