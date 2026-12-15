/**
 * EMERGÊNCIA relatada numa conversa que JÁ está com a equipe.
 *
 * O turno de quem está em handoff é pulado logo no início (`isLeadInHandoff`): o
 * agente nunca reassume uma conversa transferida (regra dura 2). Por isso o gate
 * de emergência (spec §10.1, `medical-emergency.ts`), que orienta 192/CVV, nunca
 * roda ali, e quem escreve "dor no peito" para um atendente ocupado fica sem
 * resposta até alguém abrir a conversa.
 *
 * Decisão do Raphael (15/12/2026): nesse caso o assistente NÃO manda nada no meio
 * do atendimento humano. Ele só abre um aviso crítico na Central, para a equipe
 * responder na hora e, se for o caso, orientar o 192. Motivos: um falso positivo
 * ("dor no peito há uma semana, quero marcar cardiologista") interromperia o
 * atendente, e quem já está falando com uma pessoa tem a pessoa para orientá-lo.
 *
 * O aviso usa `kind = 'other'` de propósito: um `handoff` aberto a mais faria o
 * dedup de `performHumanHandoff` (um `handoff` aberto por contato) engolir o aviso
 * da próxima transferência de verdade.
 *
 * Nenhum texto do paciente vai para o aviso nem para log (PII fora de log, regra 8):
 * só o tipo da emergência detectada e o NOME do contato no corpo do aviso (tela
 * interna, mesmo nível do resumo que o aviso de handoff já leva), para a equipe
 * saber qual conversa abrir.
 *
 * Sempre ligado, mesmo com `medical_emergency_gate.enabled = false`: aqui nada é
 * enviado ao paciente, só um aviso interno, e a flag existe para desligar a
 * RESPOSTA automática.
 */
import type pg from 'pg';

import { detectMedicalEmergency, type EmergencyKind } from './medical-emergency';

/** O dedup compara pelo título: mudar o texto deixa de deduplicar os avisos já abertos. */
export const TITULO_EMERGENCIA_EM_HANDOFF =
  'EMERGÊNCIA relatada em conversa que já está com a equipe — responder agora';

/** Um aviso por contato a cada 3 h: paciente que repete o relato não enche a Central. */
export const JANELA_DEDUP_HORAS = 3;

function corpoDoAviso(kind: EmergencyKind, nome: string | null): string {
  const sinal =
    kind === 'self_harm'
      ? 'risco de autolesão (oriente o CVV 188 e o 192)'
      : 'possível emergência clínica (oriente o 192/SAMU ou o pronto-socorro)';
  return (
    `A última mensagem de ${nome?.trim() || 'um paciente'} parece relatar ${sinal}. ` +
    'A conversa já está com a equipe, então o assistente não respondeu. ' +
    'Abra a conversa agora e responda.'
  );
}

export interface ResultadoEmergenciaEmHandoff {
  emergency: EmergencyKind | null;
  /** 1 = aviso criado; 0 = sem emergência ou já havia um aberto recente. */
  criados: number;
}

/**
 * Lê a última mensagem recebida da conversa, roda o MESMO detector do gate de
 * emergência e, se casar, abre o aviso crítico. Só para turno de ENTRADA: o
 * follow-up relê a mesma mensagem antiga (mesmo critério do gate no turno).
 */
export async function alertarEmergenciaEmHandoff(
  db: pg.Pool,
  input: { tenantId: string; leadId: string; conversationId: string },
): Promise<ResultadoEmergenciaEmHandoff> {
  // Áudio transcrito conta: o texto derivado (`media_derived_text`) é o que o gate do
  // turno normal também lê (get-lead-context.ts). Legenda e derivado juntos.
  const { rows } = await db.query<{ body: string | null; media_derived_text: string | null; nome: string | null }>(
    `select m.body, m.media_derived_text, c.name as nome
     from messages m
     left join contacts c on c.organization_id = m.organization_id and c.id = m.contact_id
     where m.organization_id = $1 and m.conversation_id = $2 and m.direction = 'inbound'
     order by m.sent_at desc, m.id desc limit 1`,
    [input.tenantId, input.conversationId],
  );
  const ultima = rows[0];
  const sinal = [ultima?.body, ultima?.media_derived_text].filter(Boolean).join('\n');
  const emergency = detectMedicalEmergency(sinal);
  if (emergency === null) return { emergency: null, criados: 0 };

  const { rowCount } = await db.query(
    `insert into agent_inbox_items (organization_id, kind, severity, title, body, ref_kind, ref_id)
     select $1, 'other', 'critical', $2, $3, 'contact', $4
     where not exists (
       select 1 from agent_inbox_items
       where organization_id = $1 and kind = 'other' and title = $2
         and ref_kind = 'contact' and ref_id = $4 and status = 'open'
         and created_at > now() - make_interval(hours => $5)
     )`,
    [input.tenantId, TITULO_EMERGENCIA_EM_HANDOFF, corpoDoAviso(emergency, ultima?.nome ?? null), input.leadId, JANELA_DEDUP_HORAS],
  );
  return { emergency, criados: rowCount ?? 0 };
}
