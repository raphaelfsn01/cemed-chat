/**
 * Loop do agente v0 — handler do job `inbound_turn` (F2-09; blueprint 8.8).
 *
 * Cada job vira uma sessão FRESCA do motor LLM (via seam F2-23 — provider
 * instanciado POR CHAMADA, nunca cache por lead em memória de processo): TODO o
 * estado do run (seq de envio, outcomes, mensagens) vive no closure desta
 * invocação — isolamento entre leads por construção (acceptance 3).
 *
 * Ritual imposto pelo RUNTIME, não pelo modelo:
 *   1. abre lendo playbook (system, por ponteiro — F2-07) + checkpoint anterior de
 *      `lead_checkpoints` (compromissos/objeções/next_action + rolling summary) +
 *      `lead_state` (estágio do funil — F2-10) + últimas N mensagens via
 *      get_lead_context (F2-08);
 *   2. o modelo decide tools livremente: `get_lead_context` (releitura),
 *      `send_message` — enviar é SEMPRE tool call (CLAUDE.md princípio 2); texto
 *      direto do modelo NUNCA vira mensagem (é descartado) — e `update_lead_state`
 *      (F2-10): o modelo MARCA avanços; a máquina de estados no código valida e o
 *      avanço é espelhado no CRM (crm_move_lead_stage); falha do espelho NÃO
 *      reverte o harness (fonte da verdade) — vira log + inbox_items;
 *   3. fecha com uma 2ª chamada de modelo (purpose 'checkpoint') que devolve
 *      SOMENTE o JSON do checkpoint, validado por Zod e persistido — mecanismo
 *      escolhido por ser imposto pelo runtime (tool update_checkpoint dependeria
 *      de o modelo lembrar de chamá-la; a chamada de fechamento sempre acontece).
 *
 * Falhas: transporte/tool do CRM viram mensagem de ensino pro modelo no meio do
 * run (padrão F2-08) E erro do job no fim (retry da fila com o ledger segurando
 * duplicata); veto is_blocked cancela o job em definitivo (JobSettledError —
 * main.ts não completa nem re-tenta). PII nunca entra em log/erro de job.
 */
import type pg from 'pg';
import { z } from 'zod';
import { auxModelArgs, type AuxModelArgs } from './aux-model-args';
import type { ChannelAdapter, ChannelSendResult } from '../channel-adapter';

import { withFields, type Logger } from '../obs/logger';
import { getLeadContext, type LeadContext, type LeadContextResult } from '../edge/crm/get-lead-context';
import { citationsFromHits, searchKnowledge } from './search-knowledge';
import type { CrmEdgeConfig } from '../edge/crm/mcp-client';
import { WahaChannelAdapter } from '../edge/channel/waha-adapter';
// applySendOutcome é disposição de FILA (cancel/reschedule + cache de opt-out), não
// egress de canal — o envio em si vai pelo adapter (ChannelAdapter). Ver F2-25.
import { applySendOutcome } from '../edge/crm/send-message';
import {
  runModelCall,
  tool,
  type LlmEdgeConfig,
  type ModelMessage,
  type ToolSet,
} from '../edge/llm/run-model-call';
import type { ProviderRegistry } from '../edge/llm/providers';
import { MIRROR_WARN_ONLY, mirrorLeadStageToCrm } from '../edge/crm/move-lead-stage';
import { insertInboxItem } from '../db/repository';
import { buildNativeMediaParts } from './media-parts';
import type { JobRow, Queryable } from '../queue/queue';
import { applyLeadStateUpdate, getLeadState, type LeadStage, type LeadStateRow } from './lead-state';
import { applySaveLeadNote, buildNotesIndexBlock, getLeadNoteBody } from './lead-notes';
import { applyScheduleFollowup, type FollowupWindowKnobs } from './schedule-followup';
import {
  applyRequestHumanHandoff,
  buildHandoffSummary,
  CODIGOS_DE_VETO_DE_QUALIDADE,
  criarEnviosEmAndamento,
  detectAmbiguousOptOut,
  detectHumanHandoffRequest,
  isLeadInHandoff,
  MAX_VETOS_DE_QUALIDADE,
  mensagemDeFallbackDoVeto,
  mensagemDeReescrita,
  performHumanHandoff,
  prometeTransferencia,
  transferenciaPendente,
} from './human-handoff';
import { alertarEmergenciaEmHandoff } from './emergencia-em-handoff';
import { detectMedicalEmergency, EMERGENCY_MESSAGES } from './medical-emergency';
import { etiquetaNegocioDoAgente } from '@/lib/leads/agent-tag-sync';
import { garanteNegocioDoContato } from '@/lib/leads/ensure-active-lead';
import { maybeCompact, renderCompactedSummary, trimTranscriptToBudget, type CompactionKnobs } from './compaction';
import { pruneToolResults, type PruneToolResultsKnobs } from './prune-tool-results';
import {
  classifyStage,
  recordStageDivergenceCandidate,
  renderStageHint,
  type StageClassifierKnobs,
} from './stage-classifier';
import { fecharCheckpoint } from './fechar-checkpoint';
import { loadPlaybook } from './playbook';
import { composeSystemPrompt, loadOrgMemory, renderOrgMemory } from './org-memory';
import { matchesHandoffKeyword } from './agent-config';
import { resolveTurnAgent } from './resolve-turn-agent';
import {
  hasOpenCaseForContact,
  getCaseAwaitingLead,
  openCase,
  provideCaseUpdate,
  openHumanCaseInputSchema,
  provideCaseUpdateInputSchema,
} from './human-cases';
import { buildMcpTurnTools } from '../edge/crm/mcp-tools';
import { cancelPendingCronsForLead } from '../cron/scheduler';
import {
  latestInboundSignal,
  loadSkills,
  matchSkills,
  recordSkillMissCandidates,
  renderMatchedSkillBodies,
  renderSkillIndex,
} from './skills';
import { readSkillReference, skillHasReferences } from './skill-references';
import { READ_ONLY_TOOLS, wrapToolsWithBreaker, type ToolBreakerThresholds } from './tool-breaker';
import { logToolCallSummary, wrapToolsWithCallLog } from './tool-call-log';
import {
  alertarTransferenciaNaoConcluida,
  alertarTurnoInterrompido,
  alertarTurnoSemResposta,
  turnoFicouMudo,
} from './turn-no-reply';
import { conversaJaRespondida, deveReagendarPorJanela, reagendarTurnoPorJanela } from './window-reschedule';
import {
  agendarAvisoDeTransferencia,
  contatoComAEquipe,
  mensagemDeTransferenciaFeita,
  motivoParaDispensarAviso,
} from './aviso-de-transferencia';
import {
  loadChannelProvider,
  runBeforeSend,
  type BeforeSendResult,
} from '../guardrails/before-send';
import { isStatusSendable } from '../../channels/meta/template-binding';
import { capabilitiesOf } from '@/lib/channels/capabilities';
import { renderTemplateBody } from '@/lib/channels/meta/render-template';
import { sendInBubbles } from './split-message';
import type { DisclosureMode } from '../guardrails/disclosure/template';
import { decidePromise } from '../guardrails/promise/engine';
import { loadPromiseTable } from '../guardrails/promise/table';
import { classifyPromise } from '../guardrails/promise/semantic';
import { expectativaDeAtendimento } from '@/lib/escalacao/disponibilidade';
import {
  AVISO_DE_TRANSFERENCIA_POR_PRECO,
  MOTIVO_HANDOFF_PRECO,
  detectarPerguntaDePreco,
} from '../guardrails/pergunta-de-preco';
import { diffCheckpoint } from '@/lib/leads/checkpoint-diff';
import { emitAgentActivityForContact } from '@/lib/leads/agent-activity';
import { resolveActiveLeadForContact, type LeadCandidate } from '@/lib/leads/active-lead';
import { recalculaScoreDoLead } from '@/lib/leads/score-writer';
import {
  JAILBREAK_ESCALATION_LEVEL,
  classifyJailbreak,
  escalateJailbreakPromise,
  type JailbreakClassifierKnobs,
  type JailbreakLevel,
} from '../guardrails/jailbreak/classifier';

/**
 * Superfície ESTÁTICA das tools do agente (description + inputSchema) — parte do
 * prefixo estável de cache (F2-17). Única fonte: o handler monta as tools reais
 * daqui (+ execute do closure) e `scripts/ops-count-prefix.ts` mede o prefixo
 * real sem precisar de um run. Nada volátil entra aqui, por construção.
 */
export const AGENT_TOOL_DEFS = {
  get_lead_context: {
    description:
      'Relê o contexto curado do lead nesta organização: dados do contato e as últimas mensagens da conversa.',
    inputSchema: z.object({}),
  },
  send_message: {
    description:
      'Envia UMA mensagem de WhatsApp ao lead desta conversa. É o ÚNICO jeito de falar com o lead; texto fora desta tool nunca é enviado.',
    inputSchema: z.object({
      body: z.string().min(1).describe('corpo da mensagem, em pt-br, pronto para envio'),
    }),
  },
  update_lead_state: {
    description:
      'Marca um avanço REAL no funil deste lead: stage (new → contacted → qualifying → qualified → ' +
      'negotiating → won | lost; só o PRÓXIMO estágio válido — regressão é rejeitada), qualification ' +
      '(budget/authority/need/timeline), next_action e reason (evidência curta do avanço). ' +
      'Nunca invente avanço sem evidência na conversa.',
    // Schema LARGO só para o SDK (o modelo vê os campos); a validação REAL é a
    // whitelist .strict() dentro de applyLeadStateUpdate — campo extra/forjado
    // vira erro de ENSINO ao modelo, nunca exceção do SDK nem strip silencioso.
    inputSchema: z.object({
      stage: z.string().optional().describe('novo estágio do funil (só o próximo válido)'),
      qualification: z.object({}).passthrough().optional().describe('qualificação: budget, authority, need, timeline'),
      next_action: z.string().nullable().optional().describe('próxima ação concreta combinada com o lead'),
      reason: z.string().optional().describe('evidência curta do avanço (vai ao audit do CRM)'),
    }).passthrough(),
  },
  set_lead_tags: {
    description:
      'Registra no CRM a LINHA DE SERVIÇO que você identificou nesta conversa (o resultado da ' +
      'triagem). Use assim que souber do que se trata — uma vez por conversa basta. ' +
      'Passe apenas os valores listados no seu prompt; valor fora da lista é recusado com a ' +
      'lista correta na resposta. As tags SOMAM: o que já estava no card é preservado, então ' +
      'você nunca apaga o que um humano marcou. Você não precisa saber qual é o card — o ' +
      'sistema identifica sozinho pelo contato desta conversa.',
    inputSchema: z.object({
      tags: z
        .array(z.string())
        .min(1)
        .describe('linha(s) de serviço identificada(s), ex.: ["exames"]'),
    }),
  },
  schedule_followup: {
    description:
      'Agenda o SEU próprio retorno a este lead num momento futuro (follow-up). Use sempre que ' +
      'prometer voltar a falar depois (ex.: "te retorno amanhã de manhã", "confirmo na segunda"). ' +
      'Um agendamento por promessa; o sistema fará o follow-up sozinho no horário combinado — ' +
      'depois de agendar, encerre o turno.',
    // Schema LARGO para o SDK (o modelo vê os campos); a validação REAL é a whitelist
    // .strict() + guard de prototype pollution dentro de applyScheduleFollowup — campo
    // extra/forjado e data inválida viram erro de ENSINO ao modelo, nunca exceção do SDK.
    inputSchema: z.object({
      reason: z.string().describe('por que agendar o retorno'),
      promised_at: z.string().describe('data/hora ISO 8601 do retorno (no futuro), ex.: "2026-07-15T14:00:00Z"'),
      promise: z.string().describe('o que você prometeu ao lead'),
      context_snapshot: z.string().nullable().optional().describe('contexto curto para o seu run futuro'),
    }).passthrough(),
  },
  save_lead_note: {
    description:
      'Salva uma nota DURÁVEL na memória deste lead (persiste entre conversas). Use para fatos que ' +
      'você vai querer lembrar depois: preferências, contexto pessoal, restrições, o que já foi ' +
      'oferecido. A headline (linha curta) entra sempre no índice de memória do lead; o corpo completo ' +
      'fica guardado e você o relê sob demanda com get_lead_note. Para CONSOLIDAR notas antigas, ' +
      'liste os ids delas em "supersedes" (você os vê no índice) — elas são removidas ao salvar a nova.',
    // Schema LARGO para o SDK (o modelo vê os campos); a validação REAL é a whitelist
    // .strict() + guard de prototype pollution dentro de applySaveLeadNote — campo
    // extra/forjado vira erro de ENSINO ao modelo, nunca exceção do SDK nem strip silencioso.
    inputSchema: z.object({
      headline: z.string().describe('linha curta do índice (sempre visível no prompt)'),
      body: z.string().describe('corpo completo da nota (lido sob demanda por get_lead_note)'),
      supersedes: z
        .array(z.string())
        .optional()
        .describe('ids de notas que esta substitui/consolida (vistos no índice de memória)'),
    }).passthrough(),
  },
  get_lead_note: {
    description:
      'Lê o CORPO completo de UMA nota da memória deste lead pelo id (o id aparece no índice de memória, ' +
      'entre colchetes). Use quando a headline no índice não bastar e você precisar do detalhe.',
    inputSchema: z.object({
      note_id: z.string().describe('id da nota (como aparece no índice, entre colchetes)'),
    }).passthrough(),
  },
  search_knowledge: {
    description:
      'Busca na BASE DE CONHECIMENTO da organização (FAQ, políticas, catálogo) os trechos mais ' +
      'relevantes para uma pergunta. Use ANTES de responder qualquer dúvida factual sobre produto, ' +
      'preço, prazo, política ou funcionamento — responda com base nos trechos retornados e não ' +
      'invente o que não encontrar. Sem resultados = diga que vai confirmar, nunca chute.',
    inputSchema: z.object({
      query: z.string().min(2).describe('a pergunta ou termos a buscar, em pt-br'),
    }).passthrough(),
  },
  request_human_handoff: {
    description:
      'Passa a conversa para um ATENDENTE HUMANO imediatamente. Use quando o lead pedir para falar com ' +
      'uma pessoa, quando a situação exigir alguém humano (reclamação séria, questão jurídica/financeira ' +
      'sensível) ou quando você atingir o limite do que pode resolver. Depois de acionar, o bot silencia ' +
      'para este lead e NENHUMA mensagem chega a ele — por isso avise o lead com send_message ANTES de ' +
      'chamar esta tool, e depois encerre o turno.',
    // Schema LARGO para o SDK (o modelo vê o campo); a validação REAL é a whitelist .strict()
    // + guard de prototype pollution dentro de applyRequestHumanHandoff — campo extra/forjado
    // vira erro de ENSINO ao modelo, nunca exceção do SDK nem strip silencioso.
    inputSchema: z.object({
      reason: z.string().optional().describe('por que passar ao humano (curto)'),
    }).passthrough(),
  },
  read_skill_reference: {
    description:
      'Lê o conteúdo de UMA reference (arquivo de apoio) do pacote de uma skill situacional que já ' +
      'CASOU neste turno. Use quando o corpo da skill ativa mencionar uma reference e você precisar do ' +
      'detalhe completo dela. Só funciona para skills ativas AGORA — pedir skill não ativa ou caminho ' +
      'fora do manifesto dela volta erro.',
    inputSchema: z.object({
      skill_name: z.string().min(1).describe('nome da skill ativa neste turno (como aparece no bloco de skills)'),
      ref_path: z.string().min(1).describe('caminho da reference dentro do pacote da skill'),
    }).passthrough(),
  },
  open_human_case: {
    description:
      'Abra um caso para um humano de retaguarda quando você NÃO conseguir resolver o pedido do lead ' +
      'sozinho (liberar acesso, corrigir algo num sistema, uma decisão que exige uma pessoa). Você CONTINUA ' +
      'conversando com o lead normalmente — não silencia. Use SEMPRE que for prometer ao lead que alguém vai ' +
      'verificar/resolver: prometer sem abrir o caso é proibido.',
    // Schema LARGO para o SDK (o modelo vê os campos); a validação REAL é a whitelist
    // .strict() openHumanCaseInputSchema (human-cases.ts) — campo extra/forjado vira
    // erro de ENSINO ao modelo, nunca exceção do SDK nem strip silencioso.
    inputSchema: z.object({
      title: z.string().describe('título curto, ex.: "Liberar acesso ao painel"'),
      summary: z.string().describe('o que o lead precisa, em pt-br'),
      blocker: z.string().describe('por que você não consegue resolver sozinho'),
    }).passthrough(),
  },
  provide_case_update: {
    description:
      'Quando um caso está esperando informação do cliente e você já colheu essa informação na conversa, ' +
      'use esta tool para devolver a informação ao humano responsável. Não invente — só o que o lead disse.',
    // Schema LARGO para o SDK; a validação REAL é a whitelist .strict()
    // provideCaseUpdateInputSchema (human-cases.ts).
    inputSchema: z.object({
      case_id: z.string().describe('id do caso aberto'),
      info: z.string().describe('a informação colhida do lead'),
    }).passthrough(),
  },
  send_template: {
    description:
      'Envia um TEMPLATE aprovado do WhatsApp. Use SOMENTE quando o send_message for recusado ' +
      'porque a janela de 24 horas com o contato fechou — a mensagem de erro diz quando é o caso. ' +
      'Você precisa do nome exato do template, do idioma e de um valor para CADA parâmetro. ' +
      'Se faltar valor, a resposta diz quais e você pode chamar de novo; qualquer outro erro ' +
      'significa que um humano precisa agir — encerre o turno sem insistir.',
    inputSchema: z.object({
      template_name: z.string().min(1).describe('nome exato do template, como aprovado na Meta'),
      language: z.string().min(2).describe('código do idioma, ex.: pt_BR'),
      values: z
        .record(z.string(), z.string())
        .describe('valor de cada parâmetro, na chave que a tela de templates mostra (ex.: "1", "2")'),
    }).passthrough(),
  },
} as const;

/**
 * Quantos vetos de `internal_vocabulary_leak` o turno tolera antes de o fail-safe soltar
 * o envio (ver o bloco em `send_message.execute`). Mesmo degrau do fail-safe de casos
 * humanos — 1ª vez ensina, a 2ª decide — porque a assimetria é a mesma: uma reescrita
 * que o modelo não fez não vale um cliente sem resposta.
 */
export const MAX_VETOS_DE_VOCABULARIO_INTERNO = 2;

/**
 * Job já saiu de 'running' por decisão do próprio run (ex.: cancelJob no veto
 * is_blocked) — o worker NÃO deve completar nem re-tentar. main.ts trata via
 * failJob, que no-opa (lease já não é dele) — estado final é o que o run deixou.
 */
export class JobSettledError extends Error {
  override readonly name = 'job_settled';
}

// Shape que o drain (F2-05) grava no payload do job — organization/lead vêm da
// ROW do job (fonte confiável), nunca daqui; o payload só carrega ponteiros do CRM.
const inboundTurnPayloadSchema = z
  .object({
    conversation_id: z.string().uuid(),
    contact_id: z.string().uuid(),
    channel_session_id: z.string().uuid(),
    inbound_message_id: z.string().uuid(),
    crm_event_id: z.string().uuid(),
  })
  .passthrough();

/** Conteúdo do checkpoint — o modelo devolve, o Zod valida, o Postgres guarda. */
export const checkpointContentSchema = z.object({
  commitments: z.array(z.string()).default([]),
  objections: z.array(z.string()).default([]),
  next_action: z.string().nullable().default(null),
  rolling_summary: z.string().default(''),
});
export type CheckpointContent = z.infer<typeof checkpointContentSchema>;

export interface LeadCheckpointRow extends CheckpointContent {
  id: string;
  seq: string;
  organization_id: string;
  contact_id: string;
  job_id: string | null;
  created_at: Date;
}

/**
 * Instrução FIXA do fechamento — o runtime a impõe; o teste a usa como marcador.
 *
 * Não pede para o modelo datar os fatos: o fechamento não sabe quando aconteceu o que já
 * vinha no resumo sem data, e em 28/11/2026 carimbou com o dia de hoje uma dor no peito de
 * 15/11. A data confiável é a do sistema, no cabeçalho do bloco (`ritualBlocks`).
 */
export const CHECKPOINT_INSTRUCTION =
  'Feche o turno AGORA. Responda SOMENTE com um JSON válido no formato ' +
  '{"commitments": string[], "objections": string[], "next_action": string|null, "rolling_summary": string} ' +
  '— compromissos assumidos, objeções do lead, próxima ação e o resumo acumulado ' +
  'da conversa até aqui (inclua o que o resumo anterior já dizia, e não descreva como atual o que ' +
  'veio de atendimento anterior). Sem texto fora do JSON.';

/** Motivo da transferência concluída pelo runtime porque o turno a anunciou ao paciente. */
export const MOTIVO_HANDOFF_PROMETIDO =
  'O assistente avisou o paciente que passaria a conversa para a equipe e não concluiu a transferência.';

/**
 * Bloco de sistema RESIDENTE das tools de caso (spec 15 §5.2) — entra no prefixo
 * cacheável junto do índice de skills quando `casesEnabled`, pra não sumir em
 * conversa longa (ao contrário do índice de skills, este bloco não some).
 */
const CASES_SYSTEM_BLOCK =
  '## Casos para um humano de retaguarda\n' +
  'Quando você NÃO conseguir resolver o pedido do lead sozinho (liberar acesso, corrigir algo num ' +
  'sistema, uma decisão que exige uma pessoa), use a tool open_human_case — você CONTINUA conversando ' +
  'com o lead, não silencia. NUNCA prometa ao lead que um humano vai verificar/resolver sem antes chamar ' +
  'open_human_case. Quando um caso estiver esperando informação do cliente e você já a obteve na ' +
  'conversa, use provide_case_update para devolver ao responsável.';

export interface InboundTurnKnobs {
  /** últimas N mensagens no contexto de abertura (LEAD_CONTEXT_HISTORY_LIMIT) */
  historyLimit: number;
  /** teto do payload do contexto (LEAD_CONTEXT_MAX_TOKENS) */
  maxContextTokens: number;
  /** orçamento fixo do índice de notas do lead injetado no sufixo (LEAD_NOTES_INDEX_MAX_TOKENS) */
  notesIndexMaxTokens: number;
  /** teto de steps do loop de tools por run (AGENT_MAX_STEPS) — circuit breaker fino é F2-15 */
  maxSteps: number;
  /** atraso do reagendamento em veto/queued herdado da F2-06 (SEND_QUEUED_RETRY_MS) */
  queuedRetryDelayMs: number;
  /** circuit breaker de tools por run (F2-15) — env TOOL_BREAKER_* */
  breaker: ToolBreakerThresholds;
  /**
   * Janela aceitável do follow-up agendado pela tool schedule_followup (F3-02).
   * Ausente = a tool NÃO é oferecida ao modelo neste run (main.ts sempre a preenche
   * pelos knobs do env; testes que não exercitam a tool a omitem sem custo).
   */
  followup?: FollowupWindowKnobs;
  /**
   * Compaction + flush pré-compaction (F3-07). Ausente = desligada (o turno usa o
   * transcript cru, capado por get_lead_context) — main.ts sempre a preenche pelos
   * knobs do env; testes que não a exercitam a omitem sem custo.
   */
  compaction?: CompactionKnobs;
  /**
   * Pruning de tool results antigos (F3-10). Ausente = desligado (as responseMessages do
   * run seguem íntegras na chamada de fechamento) — main.ts sempre o preenche pelos knobs
   * do env; testes que não o exercitam o omitem sem custo.
   */
  prune?: PruneToolResultsKnobs;
  /**
   * Skills situacionais (F3-09): diretório onde os near-misses de matching viram
   * candidatos ao golden set (GOLDEN_CANDIDATES_DIR). Ausente = misses NÃO gravados (o
   * matching + injeção de corpo seguem valendo) — main.ts sempre o preenche pelo env;
   * testes injetam um dir TEMP e nunca o golden real (freeze do tree).
   */
  goldenCandidatesDir?: string;
  /**
   * Stage-classifier por turno (F3-11; SalesGPT). Ausente = classificador NÃO roda (o
   * turno segue sem hint de estágio) — main.ts sempre o preenche pelo env; testes que não
   * o exercitam o omitem sem custo. A DIVERGÊNCIA classificador×modelo é gravada em
   * goldenCandidatesDir (mesmo dir da F3-09) — só se ele estiver configurado.
   */
  stageClassifier?: StageClassifierKnobs;
  /**
   * Classifier anti-jailbreak no inbound do lead (F4-04; advisório). Ausente = NÃO roda (o
   * turno segue sem flag) — main.ts sempre o preenche pelo env; testes que não o exercitam o
   * omitem sem custo. Flag ALTA + tentativa de promessa fora de tabela (F4-01) no MESMO turno
   * escala para inbox_items (dedup por episódio).
   */
  jailbreak?: JailbreakClassifierKnobs;
  /**
   * Modo do gate de disclosure (F4-05; DISCLOSURE_MODE): 'inject' (default — o disclosure é
   * sempre adicionado à 1ª mensagem) ou 'veto' (bloqueia + ensina). Ausente = default 'inject'
   * do runBeforeSend. main.ts sempre o preenche pelo env.
   */
  disclosureMode?: DisclosureMode;
  /**
   * Camada SEMÂNTICA de promessa (F4-02) na cadeia before_send (gate 5 da ordem final F4-08).
   * Ausente = camada NÃO roda (o gate fica no-op) — testes que não a exercitam a omitem; main.ts
   * a preenche pelo env (PROMISE_SEMANTIC_*). `enabled=false` também mantém o gate no-op.
   * CUSTO: com enabled, é UMA chamada de modelo auxiliar POR TENTATIVA DE ENVIO (não por turno).
   */
  promiseSemantic?: { enabled: boolean; model?: string };
  /**
   * Tempo máximo (ms) que `request_human_handoff` espera um `send_message` do mesmo turno
   * terminar antes de gravar `force_human`. Ausente = `ESPERA_MAXIMA_DO_ENVIO_MS`; só os
   * testes o reduzem.
   */
  esperaEnvioNoHandoffMs?: number;
  /**
   * Onda 5 (Task 5.1) — modelo auxiliar dos turnos `classify`/`decide_timing` do
   * sistema de fluxos de follow-up (lib/agent-engine/agent/followup-flow-classify.ts).
   * Ausente = usa o defaultModel da org (mesma convenção de stageClassifier/jailbreak).
   */
  followupAi?: { model?: string };
}

export interface InboundTurnDeps {
  crmCfg: CrmEdgeConfig;
  llmCfg: LlmEdgeConfig;
  knobs: InboundTurnKnobs;
  log: Logger;
  /** testes: registry com provider fake — produção usa o default do seam */
  registry?: ProviderRegistry;
  /**
   * Seam de canal (F2-25): fábrica do ChannelAdapter para o pool do job. Default =
   * WAHA-via-CRM (o único adapter da v1). Trocar o adapter (ex.: Cloud API) NÃO
   * muda este handler — prova em daemon/test/channel-adapter.test.ts.
   */
  channel?: (pool: pg.Pool) => ChannelAdapter;
  /**
   * Relógio injetável (F2-13) — a janela horária do gate anti-ban é avaliada nele.
   * Default `() => new Date()`; os testes fixam um instante dentro da janela para
   * determinismo.
   */
  clock?: () => Date;
  /**
   * Espera do throttle da cadeia before_send (F2-13) — injetável só para teste.
   * Default = sleep real (runBeforeSend cai em `realSleep`). O E2E de fase (F2-18)
   * passa um spy que registra o waitMs sem esperar de verdade: torna o espaçamento
   * anti-ban observável no artefato de trace de forma determinística.
   */
  sleep?: (ms: number) => Promise<void>;
}

/** Checkpoint mais recente do lead — a memória que atravessa sessões. */
export async function latestCheckpoint(
  db: Queryable,
  tenantId: string,
  leadId: string,
): Promise<LeadCheckpointRow | null> {
  const { rows } = await db.query<LeadCheckpointRow>(
    `select * from lead_checkpoints
     where organization_id = $1 and contact_id = $2
     order by seq desc
     limit 1`,
    [tenantId, leadId],
  );
  return rows[0] ?? null;
}

async function insertCheckpoint(
  db: Queryable,
  input: { tenantId: string; leadId: string; jobId: string; content: CheckpointContent },
): Promise<void> {
  await db.query(
    `insert into lead_checkpoints (organization_id, contact_id, job_id, commitments, objections, next_action, rolling_summary)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      input.tenantId,
      input.leadId,
      input.jobId,
      JSON.stringify(input.content.commitments),
      JSON.stringify(input.content.objections),
      input.content.next_action,
      input.content.rolling_summary,
    ],
  );
}

/**
 * Extrai e valida o JSON do fechamento. Tolerante a cerca de código e prosa em
 * volta (pega do primeiro '{' ao último '}'); inválido → erro SEM o texto do
 * modelo na mensagem (pode carregar PII da conversa) — o job re-tenta.
 */
export function parseCheckpointText(text: string): CheckpointContent {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw new Error('fechamento do turno sem JSON de checkpoint — run re-tentado pela fila');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error('JSON de checkpoint inválido no fechamento do turno — run re-tentado pela fila');
  }
  const parsed = checkpointContentSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(raiz)'}: ${i.code}`).join('; ');
    throw new Error(`checkpoint do fechamento com shape inválido (${issues}) — run re-tentado pela fila`);
  }
  return parsed.data;
}

/**
 * Aviso que acompanha o resumo acumulado do contato.
 *
 * O resumo é por CONTATO, acumula todos os atendimentos e nunca expira (o fechamento manda
 * incluir o que o anterior dizia). Sem data nem aviso, o modelo o lia como a situação de
 * hoje: em 28/11/2026 transferiu uma pergunta de preço com o motivo "sinal de urgência
 * médica anterior" — a dor no peito era de 15/11. A data do checkpoint não basta sozinha:
 * "Devolver ao automático" grava um checkpoint novo com o resumo acumulado inteiro.
 */
export const AVISO_RESUMO_E_HISTORICO =
  'Isto é histórico do contato e pode juntar atendimentos de vários dias. Sintomas, urgências ' +
  'e pedidos citados aqui só valem agora se aparecerem nas mensagens recentes abaixo (veja as ' +
  'datas): não os trate, nem os use como motivo de transferência, como se fossem de hoje.';

/** DD/MM no fuso da clínica (o mesmo do pacing). */
function diaEMesDeBrasilia(data: Date): string {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
  }).format(data);
}

/**
 * Blocos do ritual de abertura (pt-br: é a língua do agente), compartilhados entre
 * o turno inbound e o follow-up (F3-03) — checkpoint + resumo + estado do funil +
 * contexto curado. Só o CABEÇALHO e o RODAPÉ mudam entre os dois tipos de turno.
 */
export function ritualBlocks(
  previous: LeadCheckpointRow | null,
  leadState: LeadStateRow | null,
  context: LeadContext,
  notesIndexBlock: string,
): string[] {
  const checkpointBlock = previous
    ? JSON.stringify({
        commitments: previous.commitments,
        objections: previous.objections,
        next_action: previous.next_action,
      })
    : 'primeiro turno — sem checkpoint anterior';
  const summaryBlock = previous?.rolling_summary ? previous.rolling_summary : '—';
  const dataDoRegistro = previous ? diaEMesDeBrasilia(new Date(previous.created_at)) : null;
  // slot previsto na F2-09, preenchido pela F2-10: estado do funil no ritual de
  // abertura — sem registro ainda, o lead está em "new" (default da 0008).
  const stateBlock = leadState
    ? JSON.stringify({
        stage: leadState.stage,
        qualification: leadState.qualification,
        next_action: leadState.next_action,
      })
    : 'sem registro — o lead está em "new"';
  return [
    dataDoRegistro !== null
      ? `## Checkpoint anterior (de ${dataDoRegistro}) — compromissos, objeções, próxima ação`
      : '## Checkpoint anterior (compromissos, objeções, próxima ação)',
    checkpointBlock,
    '',
    dataDoRegistro !== null
      ? `## Resumo acumulado do contato (histórico, último registro em ${dataDoRegistro})`
      : '## Resumo acumulado do contato',
    ...(dataDoRegistro !== null ? [AVISO_RESUMO_E_HISTORICO] : []),
    summaryBlock,
    '',
    '## Estado do funil (lead_state)',
    stateBlock,
    '',
    // Índice da memória durável do lead (F3-05): headlines + id, orçamento fixo. O
    // corpo vem sob demanda (get_lead_note). Injetado AQUI, no SUFIXO — depois do
    // prefixo cacheável (F2-17), como o bloco temporal da F3-03.
    '## Memória do lead (índice de notas — corpo sob demanda via get_lead_note)',
    notesIndexBlock,
    '',
    '## Contexto do lead (contato + últimas mensagens)',
    JSON.stringify(context),
  ];
}

/**
 * Abertura determinística do run inbound — o ritual em texto (pt-br).
 * Exportada para `scripts/bench-modelos.ts` medir modelos com a MESMA abertura de
 * produção, em vez de uma cópia do texto que divergiria em silêncio.
 */
export function buildOpeningMessage(
  previous: LeadCheckpointRow | null,
  leadState: LeadStateRow | null,
  context: LeadContext,
  notesIndexBlock: string,
): string {
  return [
    'Novo turno de atendimento: o lead enviou uma mensagem (a última inbound do histórico abaixo).',
    '',
    ...ritualBlocks(previous, leadState, context, notesIndexBlock),
    '',
    'Responda ao lead usando a tool send_message — NUNCA escreva a resposta como texto direto',
    '(texto fora de tool é descartado pelo runtime). Use get_lead_context se precisar reler o contexto.',
    'Houve avanço REAL no funil neste turno? Marque-o com update_lead_state (só o próximo estágio válido).',
    'Aprendeu algo durável sobre o lead? Salve com save_lead_note (a headline entra no índice de memória).',
  ].join('\n');
}

/**
 * Parâmetros do run que DIFEREM entre inbound (F2-09) e follow-up (F3-03): os ids
 * de envio (de fonte confiável — payload do drain no inbound, row do lead no
 * follow-up, nunca do payload do modelo) e a montagem da mensagem de abertura,
 * chamada DEPOIS do ritual de leitura (o follow-up injeta o bloco temporal aqui,
 * no SUFIXO — depois do prefixo cacheável, sem invalidar o cache F2-17).
 */
export interface AgentTurnInput {
  /** número (channel_sessions.id do CRM) — chave da serialização anti-ban do envio. */
  channelSessionId: string;
  /** conversa do CRM — destino do send_message. */
  conversationId: string;
  /** monta a abertura APÓS o ritual de leitura (inbound vs. bloco temporal do follow-up). */
  buildOpening: (ritual: {
    previous: LeadCheckpointRow | null;
    leadState: LeadStateRow | null;
    context: LeadContext;
    /** índice da memória do lead (F3-05), já dentro do orçamento; vai no sufixo. */
    notesIndexBlock: string;
  }) => string;
}

/**
 * Núcleo do run do agente, compartilhado por inbound_turn (F2-09) e followup_turn
 * (F3-03): ritual de abertura, loop de tools, fechamento com checkpoint e veto. Não
 * guarda NADA entre invocações — sessão fresca por job (todo estado no closure). O
 * que varia entre os dois tipos de turno vem em `input` (AgentTurnInput).
 */
/**
 * O aviso de que o agente atendeu SEM as capacidades configuradas.
 *
 * Vai para a Central de avisos (`agent_inbox_items`) porque é lá que o dono do
 * negócio olha — log de worker em VPS não é superfície de nada.
 *
 * Dedup por episódio ABERTO da organização (mesmo padrão do handoff): o defeito
 * é sistêmico, não por conversa, e uma retentativa em rajada viraria dezenas de
 * linhas idênticas — inbox inundado é inbox ignorado. Quem resolver o item e
 * vir o problema voltar recebe um item novo, que é o comportamento certo.
 *
 * Best-effort de propósito: se ATÉ o aviso falhar, o turno continua. Derrubar o
 * atendimento do cliente para reclamar de uma tool extra seria trocar um
 * problema pequeno por um grande.
 */
export async function avisarCapacidadesAusentes(
  db: pg.Pool,
  tenantId: string,
  conversationId: string,
  detalhe: string,
  log: Logger,
): Promise<void> {
  try {
    await db.query(
      `insert into agent_inbox_items (organization_id, kind, severity, title, body, ref_kind, ref_id)
       select $1, 'capabilities_missing', 'critical', $2, $3, 'conversation', $4
        where not exists (
          select 1 from agent_inbox_items
           where organization_id = $1 and kind = 'capabilities_missing' and status = 'open'
        )`,
      [
        tenantId,
        'O agente atendeu sem as capacidades que você ligou',
        'As ferramentas configuradas na tela do agente não puderam ser carregadas neste ' +
          'atendimento, e ele respondeu ao cliente sem elas. A conversa não foi interrompida. ' +
          `Motivo técnico: ${detalhe}`,
        conversationId,
      ],
    );
  } catch (err) {
    log.warn('aviso de capacidades ausentes não foi gravado', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
    });
  }
}

export async function runAgentTurn(
  deps: InboundTurnDeps,
  job: JobRow,
  pool: pg.Pool,
  ctx: { workerId: string },
  input: AgentTurnInput,
): Promise<void> {
  const tenantId = job.organization_id;
  const leadId = job.contact_id;
  if (leadId === null) {
    throw new Error('job de turno sem contact_id — o CHECK da fila deveria impedir');
  }
  const contextKnobs = { historyLimit: deps.knobs.historyLimit, maxTokens: deps.knobs.maxContextTokens };
  // Contexto do RUN em toda linha de log do turno (F2-16): job_id É o run id.
  const runLog = withFields(deps.log, { job_id: job.id, tenant_id: tenantId, lead_id: leadId });

  // F4-06 (acceptance 2): lead em handoff humano → NO-OP no INÍCIO do turno, antes de
  // qualquer chamada de modelo/CRM. O bot silenciou (bot_silenced_until='infinity', cache
  // do force_human do CRM) e só o humano/CRM libera — o agente nunca reassume (regra dura 2).
  if (await isLeadInHandoff(pool, tenantId, leadId)) {
    // Emergência relatada para a equipe: o assistente não responde (regra dura 2), mas
    // avisa a Central para alguém responder já. Ver emergencia-em-handoff.ts. Falha aqui
    // nunca muda o desfecho do turno, que continua pulado.
    // Job reagendado (`reschedule_of`, fora da janela) roda horas depois sobre a mesma
    // mensagem: não é emergência "agora", e o aviso diria "responder agora".
    if (job.kind === 'inbound_turn' && !('reschedule_of' in (job.payload ?? {}))) {
      try {
        const r = await alertarEmergenciaEmHandoff(pool, {
          tenantId,
          leadId,
          conversationId: input.conversationId,
        });
        if (r.emergency !== null) {
          runLog.warn('emergência relatada em conversa já com a equipe — aviso na Central', {
            emergency_kind: r.emergency,
            aviso_criado: r.criados,
          });
        }
      } catch (err) {
        runLog.error('emergência em handoff: não consegui abrir o aviso', {
          error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
        });
      }
    }
    runLog.info('turno pulado — lead em handoff humano (bot silenciado)', { kind: job.kind });
    return;
  }

  // Fase 3: stickiness do router — qual agente já atende esta conversa. Leituras
  // tolerantes a falha (ex.: clone self-host ainda sem a migration 0085 aplicada) —
  // um erro aqui degrada pro fluxo sem router, nunca derruba o turno (review T5).
  let sticky: { active_ai_agent_id: string | null; active_intent: string | null } = {
    active_ai_agent_id: null,
    active_intent: null,
  };
  // Regra 6 do resolver (nunca classifica em follow-up): só busca o sinal em turno
  // inbound de verdade — um follow-up de dias depois não pode reclassificar sobre a
  // mensagem antiga que originou a promessa (review T5, finding 1).
  let routingSignal: string | null = null;
  try {
    const { rows: convRows } = await pool.query<{ active_ai_agent_id: string | null; active_intent: string | null }>(
      'select active_ai_agent_id, active_intent from conversations where organization_id = $1 and id = $2',
      [tenantId, input.conversationId],
    );
    sticky = convRows[0] ?? sticky;
    if (job.kind === 'inbound_turn') {
      // O sinal de roteamento (última inbound) ainda não está disponível aqui —
      // getLeadContext só roda mais abaixo. Leitura direta e barata, só pra alimentar
      // o classificador. Mesma régua de "última inbound" do resto do turno
      // (get-lead-context.ts): sent_at (relógio do WhatsApp), não created_at (now() do
      // insert) — os dois relógios podem divergir (review T5, finding 3).
      const { rows: sigRows } = await pool.query<{ body: string | null }>(
        `select body from messages
         where organization_id = $1 and conversation_id = $2 and direction = 'inbound'
         order by sent_at desc, id desc limit 1`,
        [tenantId, input.conversationId],
      );
      routingSignal = sigRows[0]?.body ?? null;
    }
  } catch (err) {
    runLog.warn('leitura de sticky/sinal do router falhou — turno segue sem router', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
    });
  }

  // Fase 2B/3: config do agente por PONTEIRO PUBLICADO (tela ai/agents) — lida a
  // cada turno, zero cache; org/sessão da row do job (fonte confiável). Sem router
  // ativo pra sessão, o resolver devolve o mesmo fluxo de hoje (outcome 'no_router').
  // null = sem agente publicado p/ esta sessão → fallback (playbook + settings + env).
  const routed = await resolveTurnAgent(
    pool,
    deps.llmCfg,
    {
      tenantId,
      leadId,
      jobId: job.id,
      channelSessionId: input.channelSessionId,
      conversationId: input.conversationId,
      signal: routingSignal,
      stickyAgentId: sticky.active_ai_agent_id,
      stickyIntent: sticky.active_intent,
    },
    { log: runLog },
  );
  const agentConfig = routed.config;
  if (agentConfig !== null) {
    runLog.info('config do agente publicada em uso', {
      agent_id: agentConfig.agentId,
      agent_version_id: agentConfig.versionId,
      model: agentConfig.model,
      router_outcome: routed.outcome,
      intent: routed.intentName,
    });
  }
  // Fase 3: grava a decisão de roteamento e a aderência da conversa ao agente.
  // Fire-and-forget — falha de telemetria nunca derruba a resposta ao lead.
  if (routed.routerId !== null) {
    try {
      if (agentConfig !== null) {
        await pool.query(
          `update conversations
           set active_ai_agent_id = $3, active_intent = $4, active_agent_set_at = now()
           where organization_id = $1 and id = $2`,
          [tenantId, input.conversationId, agentConfig.agentId, routed.intentName],
        );
      }
      await pool.query(
        `insert into ai_router_decisions
           (organization_id, router_id, conversation_id, intent_name, confidence, agent_id, outcome, job_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [tenantId, routed.routerId, input.conversationId, routed.intentName, routed.confidence, agentConfig?.agentId ?? null, routed.outcome, job.id],
      );
    } catch (err) {
      runLog.warn('decisão do router não gravada', { error: (err instanceof Error ? err.message : String(err)).slice(0, 120) });
    }
  }
  // Knobs por-turno: a versão publicada vence o env; sem ela, env (main.ts).
  const maxSteps = agentConfig?.maxSteps ?? deps.knobs.maxSteps;
  // Fallback de modelo das chamadas AUXILIARES (classificadores/compaction/promessa):
  // knob de env → modelo do agente PUBLICADO na tela → organizations.settings.llm.
  // Sem isso, self-host que configurou tudo pela tela (que não preenche default_model)
  // morria no primeiro classificador: "modelo LLM não definido".
  // A regra de ONDE o classificador auxiliar tira modelo + provider + credencial
  // mora em `aux-model-args.ts`, fora daqui, para poder ser exercitada por unit:
  // esta função precisa de banco, job e registry para rodar. Ver o defeito que a
  // originou (PR #151) no cabeçalho de lá.
  const argsAux = (configuredModel: string | undefined): AuxModelArgs =>
    auxModelArgs(configuredModel, agentConfig);

  const turnContextKnobs =
    agentConfig !== null
      ? { historyLimit: agentConfig.historyMessageWindow, maxTokens: deps.knobs.maxContextTokens }
      : contextKnobs;

  // Ritual de abertura: playbook por ponteiro + checkpoint + contexto curado.
  // Com agente publicado, o system_prompt DELE é a camada tenant (platform de
  // compliance continua à frente, sempre).
  const playbook = await loadPlaybook(
    pool,
    tenantId,
    agentConfig !== null ? { agentLayer: agentConfig.systemPrompt } : undefined,
  );
  // Skills situacionais (F3-09): índice (name+description) SEMPRE residente — vai junto do
  // system do playbook, no prefixo estável org-wide (disclosure progressivo; cacheável F2-17).
  // O CORPO só carrega no match, no sufixo por-lead (mais abaixo). loadSkills resolve os
  // ponteiros a cada run: trocar/rollback de skill = mover o ponteiro, sem restart.
  const skills = await loadSkills(pool, tenantId);
  const skillIndex = renderSkillIndex(skills);
  // Fase 1 (harness): memória geral da org — prefixo estável, resolvida a cada
  // turno como o playbook (publicar ⇒ próximo turno vale). composeSystemPrompt já
  // encaixa playbook + memória + índice de skills no prefixo cacheável.
  const orgMemory = await loadOrgMemory(pool, tenantId);
  const systemWithMemory = composeSystemPrompt({
    playbookPrompt: playbook.prompt,
    orgMemoryBlock: renderOrgMemory(orgMemory),
    skillIndex,
  });
  // Spec 15 §5.2: bloco das tools de caso SEMPRE residente (não invalida o prefixo
  // cacheável — mesmo espírito do índice de skills) quando a tela habilita.
  const system =
    agentConfig !== null && agentConfig.casesEnabled
      ? `${systemWithMemory}\n\n${CASES_SYSTEM_BLOCK}`
      : systemWithMemory;
  const previous = await latestCheckpoint(pool, tenantId, leadId);
  const leadState = await getLeadState(pool, tenantId, leadId);
  const openingContext = await getLeadContext(
    pool,
    deps.crmCfg,
    { tenantId, leadId, conversationId: input.conversationId },
    turnContextKnobs,
  );
  if (!openingContext.ok) {
    // Sem contexto não há turno: transiente (CRM fora) OU permanente (lead
    // sumiu) — ambos re-tentam pela fila e morrem em 'dead' se persistirem.
    throw new Error(`abertura do turno falhou em get_lead_context (${openingContext.error.code})`);
  }

  const inboundSignal = latestInboundSignal(openingContext.context.messages);

  // Seam de canal (F2-25) + relógio + sinais do turno. Içados para cá (do bloco original
  // logo após os gates) porque o gate de EMERGÊNCIA abaixo precisa ENVIAR — e ele roda
  // antes de tudo. Nenhuma destas linhas faz I/O, então subir é inerte para o resto.
  const turnCrmCfg =
    agentConfig !== null ? { ...deps.crmCfg, agentActorId: agentConfig.agentId } : deps.crmCfg;
  const channel = (deps.channel ?? ((p: pg.Pool) => new WahaChannelAdapter(p, turnCrmCfg)))(pool);
  const clock = deps.clock ?? ((): Date => new Date());
  // STOP lido no turno (fonte: CRM via get_lead_context) — combinado com o cache
  // durável leads.is_opted_out no gate 1 da cadeia (F2-13).
  const optedOutThisTurn = openingContext.context.contact.is_blocked;
  // LGPD (F4-09): base legal/anonimização do CRM lidas na abertura do turno (fonte confiável,
  // regra dura nº 1) — o gate LGPD da cadeia veta anonimizado (sempre) e 1º toque de prospecção
  // sem base legal. Resposta a inbound (isProspecting=false) não dispara o veto de base legal.
  const lgpd = openingContext.lgpd;

  // Toda conversa atendida vira card no funil — a condição para a triagem do agente
  // (`set_lead_tags`) ter onde pousar, e para o humano receber o atendimento
  // organizado em vez de só uma conversa solta na fila.
  //
  // Roda ANTES dos gates determinísticos de propósito: quem pede atendente logo na
  // primeira mensagem é exatamente um caso de triagem, e sem o card ele chegaria ao
  // humano sem registro nenhum no funil.
  //
  // Não é feito pela regra de automação `create_or_move_lead` (que existe) por dois
  // motivos medidos: ela MOVE o card de volta ao estágio inicial quando o lead já
  // existe, e o dispatcher do event_log que a dispara não roda neste ambiente — os
  // eventos ficam `pending`. Detalhes em `lib/leads/ensure-active-lead.ts`.
  //
  // Falha NUNCA derruba o turno: sem card o atendimento segue, só não fica
  // organizado — e o log diz por quê.
  if (agentConfig !== null) {
    const garantia = await garanteNegocioDoContato(deps.crmCfg.supabase, {
      organizationId: tenantId,
      contactId: leadId,
      requestId: `turn:${job.id}`,
      agentId: agentConfig.agentId,
    });
    if (garantia.leadId === null) {
      runLog.warn('card do funil não garantido para o contato', {
        motivo: garantia.motivo,
        detalhe: garantia.detalhe,
      });
    }
  }

  // EMERGÊNCIA MÉDICA (spec da clínica §10.1) — PRIMEIRO gate do turno, antes do handoff
  // e do opt-out ambíguo, e a ordem é o ponto: "socorro, dor no peito, quero falar com
  // alguém" casaria com o handoff logo abaixo, que silencia o bot SEM ENVIAR NADA. Quem
  // descreve dor no peito precisa receber a orientação do SAMU, não silêncio.
  //
  // Por isso este gate é o inverso do handoff: RESPONDE e SÓ ENTÃO escala. A ordem
  // (envio → escalação) também é obrigatória por um motivo mecânico: `performHumanHandoff`
  // seta `contacts.force_human`, e o `stopGate` da cadeia lê exatamente
  // `(is_blocked or force_human)` — escalar antes faria o guardrail vetar a própria
  // mensagem do SAMU.
  //
  // Ligado por default (só `ai_agents.config.medical_emergency_gate.enabled = false`
  // desliga): instância única da clínica, decisão de 15/11/2026 — ver `emergencyGate` em
  // `agent-config.ts`. Prova no turno real: `tests/invariants/emergencia-no-turno.test.ts`.
  //
  // Só no turno de ENTRADA (revisão de 15/11): o follow-up lê a mesma última mensagem
  // recebida, que pode ser o relato antigo — depois de a equipe devolver a conversa, ele
  // mandaria o SAMU de novo e voltaria a transferir. Mesmo critério do `routingSignal`.
  const emergency =
    job.kind === 'inbound_turn' && agentConfig !== null && agentConfig.emergencyGate.enabled
      ? detectMedicalEmergency(inboundSignal)
      : null;
  if (emergency !== null && agentConfig !== null) {
    const override =
      emergency === 'self_harm'
        ? agentConfig.emergencyGate.selfHarmMessage
        : agentConfig.emergencyGate.clinicalMessage;
    const chain = await runBeforeSend({
      pool,
      log: runLog,
      tenantId,
      leadId,
      jobId: job.id,
      channelSessionId: input.channelSessionId,
      body: override ?? EMERGENCY_MESSAGES[emergency],
      optedOutThisTurn,
      crmDailyLimit: null,
      now: clock(),
      sleep: deps.sleep,
      lgpd,
      // Fura pacing/spinning (janela das 3h, cópia idêntica por construção); NÃO fura
      // stop nem lgpd — ver GateContext.emergencyOverride.
      emergencyOverride: true,
      // seq = 1: uma orientação por disparo; identidade (job_id, 1) no ledger dá
      // idempotência se a fila re-tentar.
      send: (finalBody) =>
        channel.send({
          tenantId,
          leadId,
          jobId: job.id,
          seq: 1,
          conversationId: input.conversationId,
          body: finalBody,
        }),
    });

    // Escala MESMO se a cadeia vetou (contato bloqueado/anonimizado): quem não pode
    // receber mensagem nossa continua tendo um humano avisado. Silêncio dos dois lados
    // seria o único desfecho inaceitável.
    await performHumanHandoff(
      pool,
      { tenantId, leadId, conversationId: input.conversationId },
      {
        reason: 'medical_emergency',
        inboxTitle: 'EMERGÊNCIA MÉDICA — paciente orientado a procurar urgência, assumir agora',
        conversationSummary: buildHandoffSummary(previous),
        log: runLog,
      },
    );
    runLog.warn('emergência médica detectada — orientação enviada e conversa escalada', {
      kind: job.kind,
      emergency_kind: emergency,
      // o corpo NUNCA entra em log (PII fora de log, regra 8) — só o veredito da cadeia.
      chain_status: chain.status,
    });
    return; // não retoma qualificação comercial (spec §10.1)
  }

  // F4-06 (acceptance 1): detecção DETERMINÍSTICA (regex PT-BR, sem LLM) de pedido explícito
  // de atendimento humano na última mensagem do lead. Handoff é cidadão de 1ª classe (exigência
  // Meta fiscalizada, blueprint 5.5) — dispara ANTES do modelo: o bot silencia sem gastar LLM,
  // sem enviar. A ação (CRM force_human + cache + cancela crons + inbox) é idempotente.
  //
  // PR-1b: antes, transferia SEM responder nada. Agora, no turno de entrada, o código manda o
  // aviso fixo ANTES (depois do handoff o gate `stop` barraria). Fora da janela o aviso é
  // vetado: a transferência acontece mesmo assim e o aviso fica agendado para a abertura.
  // Falha no aviso nunca impede a transferência — quem pediu gente tem de chegar à equipe.
  //
  // O fluxo (aviso fixo → transferência → aviso agendado se fora da janela) é compartilhado
  // com a pergunta de preço, logo abaixo do opt-out.
  const transferirComAvisoFixo = async (opts: {
    aviso: (quem: Awaited<ReturnType<typeof expectativaDeAtendimento>>['quem']) => string;
    reason: string;
    inboxTitle?: string;
  }): Promise<void> => {
    let reabreEm: Date | undefined;
    // "Quero falar com um atendente, para de me mandar mensagem": transfere, mas não manda
    // nada — na dúvida é STOP (F4-07).
    if (job.kind === 'inbound_turn' && !detectAmbiguousOptOut(inboundSignal)) {
      try {
        const { quem } = await expectativaDeAtendimento(pool, tenantId, clock());
        const aviso = await runBeforeSend({
          pool,
          log: runLog,
          tenantId,
          leadId,
          jobId: job.id,
          channelSessionId: input.channelSessionId,
          body: opts.aviso(quem),
          fallback: true,
          optedOutThisTurn,
          crmDailyLimit: null,
          now: clock(),
          sleep: deps.sleep,
          lgpd,
          send: (finalBody) =>
            channel.send({ tenantId, leadId, jobId: job.id, seq: 1, conversationId: input.conversationId, body: finalBody }),
        });
        if (aviso.status === 'vetoed' && aviso.code === 'outside_window') reabreEm = aviso.nextAllowedAt;
      } catch (err) {
        runLog.warn('aviso antes da transferência determinística falhou (transfere mesmo assim)', {
          reason: opts.reason,
          error: err instanceof Error ? err.name : 'unknown',
        });
      }
    }
    await performHumanHandoff(
      pool,
      { tenantId, leadId, conversationId: input.conversationId },
      {
        reason: opts.reason,
        conversationSummary: buildHandoffSummary(previous),
        ...(opts.inboxTitle !== undefined ? { inboxTitle: opts.inboxTitle } : {}),
        log: runLog,
      },
    );
    if (reabreEm !== undefined && !optedOutThisTurn) {
      await agendarAvisoNaAbertura(pool, runLog, {
        tenantId,
        leadId,
        conversationId: input.conversationId,
        jobId: job.id,
        at: reabreEm,
        desde: clock(),
        payload: job.payload,
      });
    }
  };

  if (
    detectHumanHandoffRequest(inboundSignal) ||
    (agentConfig !== null && matchesHandoffKeyword(inboundSignal, agentConfig.handoffKeywords))
  ) {
    await transferirComAvisoFixo({ aviso: mensagemDeFallbackDoVeto, reason: 'requested_human' });
    runLog.info('handoff humano acionado por pedido explícito do lead (detecção determinística)', {
      kind: job.kind,
    });
    return; // sem modelo neste turno
  }

  // F4-07: STOP AMBÍGUO ("para de me mandar isso", "não quero mais receber", "me tira da
  // lista", ou a palavra-chave STOP/PARAR/SAIR sozinha). Detecção CONSERVADORA — na dúvida
  // é STOP: o bot silencia JÁ (sem LLM, sem envio) via o MESMO mecanismo durável do handoff
  // (bot_silenced_until='infinity', que SOBREVIVE à leitura do CRM que sobrescreve o cache
  // is_opted_out) e escala à inbox para o humano confirmar o opt-out real (is_blocked) no
  // CRM. Cancela os follow-ups agendados de tabela. Nada disso reverte (regra dura nº 2).
  if (detectAmbiguousOptOut(latestInboundSignal(openingContext.context.messages))) {
    await performHumanHandoff(
      pool,
      { tenantId, leadId, conversationId: input.conversationId },
      {
        reason: 'suspected_optout',
        conversationSummary: buildHandoffSummary(previous),
        inboxTitle: 'Suspeita de opt-out — confirmar bloqueio do contato no CRM',
        log: runLog,
      },
    );
    runLog.info('possível opt-out detectado no inbound — bot silenciado e escalado ao humano', {
      kind: job.kind,
    });
    return; // bot silencia: sem modelo, sem envio neste turno
  }

  // PERGUNTA DE PREÇO (spec CEMED §4.3 e §11.1 item 4): a clínica nunca informa preço e
  // transfere SEMPRE quem pergunta. Determinístico e antes do modelo — ver
  // `guardrails/pergunta-de-preco.ts` para o caso de 28/11 que motivou. Só no turno de
  // ENTRADA (o follow-up relê a mesma mensagem antiga) e com agente publicado; desliga com
  // `ai_agents.config.price_question_gate.enabled = false`. Depois do opt-out: "quanto
  // custa? para de me mandar mensagem" é STOP, não transferência.
  if (
    job.kind === 'inbound_turn' &&
    agentConfig !== null &&
    agentConfig.priceQuestionGate.enabled &&
    detectarPerguntaDePreco(inboundSignal)
  ) {
    await transferirComAvisoFixo({
      aviso: () => AVISO_DE_TRANSFERENCIA_POR_PRECO,
      reason: MOTIVO_HANDOFF_PRECO,
      inboxTitle: 'Paciente perguntou preço — informar o valor e seguir o atendimento',
    });
    runLog.info('pergunta de preço detectada — aviso fixo e transferência (sem modelo)', { kind: job.kind });
    return; // sem modelo neste turno
  }

  // F3-07: compaction + flush pré-compaction. Quando o histórico cresce além do limiar,
  // o FLUSH grava as notas duráveis (lead_notes) e a compaction resume a conversa com o
  // modelo BARATO; o resumo compactado entra no lugar do rolling summary e o transcript
  // integral é trocado por uma cauda recente sob orçamento (regra de cache 15). O rolling
  // summary DURÁVEL segue vindo do checkpoint de fechamento; aqui ele só alimenta o prompt.
  let effectivePrevious = previous;
  let effectiveContext = openingContext.context;
  if (deps.knobs.compaction !== undefined) {
    const compacted = await maybeCompact(
      pool,
      deps.llmCfg,
      { tenantId, leadId, jobId: job.id },
      {
        context: openingContext.context,
        previousSummary: previous?.rolling_summary ?? '',
        // A compactação é o QUARTO call site da mesma regra, e o #151 só cobriu
        // três: ela também pedia o modelo do agente ao provider default da org.
        // Mesmo 404, mesma morte de turno — só que num caminho que roda quando a
        // conversa já é longa, ou seja, mais tarde e com menos gente olhando.
        knobs: { ...deps.knobs.compaction, ...argsAux(deps.knobs.compaction.model) },
        notesIndexMaxTokens: deps.knobs.notesIndexMaxTokens,
      },
      { registry: deps.registry, log: runLog },
    );
    if (compacted !== null) {
      // Só o rolling_summary é sobrescrito (o resumo compactado carrega compromissos/
      // objeções/estágio/dados pessoais planificados). O `previous` sintético do 1º
      // turno com histórico importado é local — nunca persistido; o fechamento grava o
      // checkpoint real.
      const base: LeadCheckpointRow =
        previous ??
        {
          id: '',
          seq: '0',
          organization_id: tenantId,
          contact_id: leadId,
          job_id: null,
          created_at: new Date(),
          commitments: [],
          objections: [],
          next_action: null,
          rolling_summary: '',
        };
      effectivePrevious = { ...base, rolling_summary: renderCompactedSummary(compacted) };
      effectiveContext = {
        ...openingContext.context,
        messages: trimTranscriptToBudget(openingContext.context.messages, deps.knobs.compaction.transcriptMaxTokens),
      };
    }
  }

  // Índice da memória durável do lead (F3-05) — headlines dentro do orçamento fixo,
  // injetado no SUFIXO da abertura (não invalida o prefixo cacheável F2-17). Montado
  // DEPOIS do flush (F3-07) para que as notas gravadas neste turno já entrem no índice.
  const notesIndexBlock = await buildNotesIndexBlock(pool, tenantId, leadId, deps.knobs.notesIndexMaxTokens);
  // Observabilidade da memória (Fase 2A): SÓ ids/contagens no log — headline/corpo
  // são PII e nunca saem do prompt. Prova auditável de que a memória durável do
  // lead entrou no contexto DESTE turno.
  {
    const { rows: noteIdRows } = await pool.query<{ id: string }>(
      'select id from lead_notes where organization_id = $1 and contact_id = $2 order by created_at',
      [tenantId, leadId],
    );
    runLog.info('memória do lead injetada no turno', {
      checkpoint_seq: effectivePrevious?.seq ?? null,
      notes_count: noteIdRows.length,
      note_ids: noteIdRows.map((r) => r.id),
    });
  }

  // (turnCrmCfg, channel, clock, optedOutThisTurn e lgpd foram içados para antes do gate
  // de emergência médica — ele precisa enviar, e roda como primeiro gate do turno.)

  // F4-07: STOP no CRM detectado no turno → cancela TODOS os follow-ups agendados do lead
  // (não só o job atual). O stopGate já veta ESTE turno; o cancel garante que nenhum cron
  // futuro dispare em vão (opt-out irrevogável, regra dura nº 2). Idempotente — reusa o
  // cancel compartilhado com o handoff (F4-06).
  if (optedOutThisTurn) {
    const canceled = await cancelPendingCronsForLead(pool, tenantId, leadId);
    if (canceled > 0) {
      runLog.info('opt-out detectado no turno — follow-ups agendados cancelados', { canceled });
    }
  }

  // Estado do RUN — vive só neste closure (isolamento por construção, acc 3).
  let seq = 0;
  // F3-11: estágio que o MODELO confirmou via update_lead_state neste turno (a máquina
  // F2-10 é a única porta). Comparado com a sugestão do classificador no fim → divergência.
  let confirmedStage: LeadStage | null = null;
  // F4-04: a tabela de promessa versionada do tenant (F4-01), carregada uma vez para
  // correlacionar tentativa de promessa fora de tabela com o sinal de jailbreak — a
  // detecção NÃO depende do gate estar na cadeia default (a ordem final é da F4-08).
  const promiseTable = (await loadPromiseTable(pool, tenantId))?.table ?? null;
  // Gate 5 da cadeia (F4-02/F4-08): closure do classificador semântico com tenant/lead/job da
  // ROW do job fechados dentro (regra dura nº 1) — resolvido pelo seam agnóstico. undefined =
  // camada off (gate no-op). CUSTO: uma chamada de modelo POR ENVIO quando ligada.
  const semanticClassifier =
    deps.knobs.promiseSemantic?.enabled === true
      ? (candidate: string) =>
          classifyPromise(
            pool,
            deps.llmCfg,
            { tenantId, leadId, jobId: job.id },
            {
              candidate,
              ...argsAux(deps.knobs.promiseSemantic?.model),
            },
            { ...(deps.registry !== undefined ? { registry: deps.registry } : {}), log: runLog },
          )
      : undefined;
  let outOfTablePromiseAttempted = false;
  // Aviso ao paciente antes de uma transferência (ver transferenciaPrecisaDeAviso, em
  // human-handoff.ts): a transferência bloqueia todo envio seguinte, então o aviso tem de
  // ser tentado ANTES — e a tool recusa uma vez quando não foi.
  // `pedido` guarda o payload da chamada recusada (o motivo) para o runtime concluir a
  // transferência com ele se o modelo não a refizer — ver transferenciaPendente.
  // `prometeu`: o turno ENTREGOU um texto que anuncia a transferência (prometeTransferencia)
  // — ela fica pendente e o runtime a conclui se o modelo não chamar a tool (bug 3).
  const avisoAoPaciente = {
    tentou: false,
    jaRecusou: false,
    prometeu: false,
    transferiu: false,
    pedido: undefined as unknown,
  };
  // Aviso fixo devido ao paciente: um envio foi vetado por QUALIDADE e nada foi entregue
  // depois. O 1º veto manda o modelo reescrever; se em vez disso ele transfere, a trava
  // "avise antes" não segura quando já houve OUTRO envio entregue no turno — e a conversa ia
  // para a equipe com o paciente sem saber (caso real de 14/11 11h27 BRT: a última mensagem
  // dele foi "Obrigada, Andrea!"). Com isto pendente, quem avisa antes de transferir é o
  // código. Zera quando outro envio TERMINA entregue depois do veto, ou quando o fallback já
  // foi tentado. Limites conhecidos: dois envios no mesmo passo terminam em ordem não
  // garantida (um entregue que termine depois zera a pendência do vetado); e só veto de
  // QUALIDADE cria pendência — janela, spinning, vocabulário interno e caso não. O spinning
  // tem caminho próprio: barrando um ANÚNCIO de transferência, o código manda o aviso fixo
  // na hora (ver o bloco do spinning no send_message).
  let avisoFixoPendente: (() => Promise<void>) | undefined;
  const enviarAvisoFixoPendente = async (): Promise<void> => {
    const enviar = avisoFixoPendente;
    avisoFixoPendente = undefined;
    await enviar?.();
  };
  // send_message em andamento: o handoff do MESMO passo espera por eles (ver
  // ESPERA_MAXIMA_DO_ENVIO_MS), senão grava force_human antes de o gate stop ler e o aviso
  // é barrado.
  const enviosEmAndamento = criarEnviosEmAndamento();
  // Spec 15 (Wave 4 lê este flag): true quando open_human_case abriu um caso NESTE
  // turno — aqui só declara e seta; o consumo (ex.: guardrail de promessa) é da Wave 4.
  let openedCaseThisTurn = false;
  // Wave 4 — contador do fail-safe do guardrail anti-alucinação (case_promise_without_case):
  // 1º veto no turno é erro-de-ensino (o modelo re-tenta); persistir uma 2ª vez aciona o
  // auto-abre-caso (ver send_message.execute). Por turno (closure), nunca cross-turno.
  let casePromiseVetoCount = 0;
  // Contador do fail-safe do gate de vazamento de vocabulário interno
  // (`internal_vocabulary_leak`): 1º veto no turno ensina o modelo a reescrever; persistir
  // solta o envio com registro. Por turno (closure), nunca cross-turno.
  let internalVocabularyVetoCount = 0;
  // Vetos de QUALIDADE (promise_semantic, promise_out_of_table) no turno: o 1º ensina o
  // modelo a reescrever UMA vez; o 2º aciona o fallback fixo enviado pelo código (uma vez só).
  let qualityVetoCount = 0;
  let qualityFallbackAttempted = false;
  const outcomes: ChannelSendResult[] = [];
  // Trilha do veto (sem PII): toda tentativa de envio das tools do turno passa por aqui.
  // Numera a tentativa (vai ao `detail` do trace) e conta os vetos por gate — o resumo do
  // turno e o aviso `turn_no_reply` leem essa contagem. Nunca guarda o texto.
  let sendAttempt = 0;
  const vetosPorGate: Record<string, number> = {};
  // Abertura da janela informada pelo último veto `outside_window` do turno (já com jitter).
  // No fecho, se nada foi entregue, o turno volta nessa hora (ver window-reschedule.ts).
  let janelaReabreEm: Date | undefined;
  // Os pontos de envio continuam chamando `runBeforeSend(` pelo nome: testes de fiação
  // conferem isso no texto do arquivo (nenhuma tool pode virar rota de fuga da cadeia).
  const proximaTentativa = (): number => {
    sendAttempt += 1;
    return sendAttempt;
  };
  const comTrilha = async (envio: Promise<BeforeSendResult>): Promise<BeforeSendResult> => {
    const res = await envio;
    if (res.status === 'vetoed') {
      vetosPorGate[res.gate] = (vetosPorGate[res.gate] ?? 0) + 1;
      if (res.code === 'outside_window' && res.nextAllowedAt !== undefined) janelaReabreEm = res.nextAllowedAt;
    }
    return res;
  };
  // PR-1b: a transferência nunca sai calada quando nada chegou ao paciente no turno. Com
  // aviso de qualidade pendente, é ele; senão, o aviso fixo de transferência. Se a janela o
  // barrar, `comTrilha` guarda a abertura e o fecho do turno agenda o aviso para ela.
  const entreguesAteAgora = (): number =>
    outcomes.filter((o) => o.kind === 'sent' || o.kind === 'already_sent' || o.kind === 'queued').length;
  // Transferiu com nada entregue porque a janela barrou → o aviso vai para a abertura. Chamado
  // LOGO depois da transferência (revisão do PR-1b): no fecho do turno ele se perdia se algo
  // lançasse no meio, e o retry pula o turno (o contato já está com a equipe).
  const agendarSeTransferiuCalado = async (): Promise<void> => {
    if (job.kind !== 'inbound_turn' || entreguesAteAgora() > 0) return;
    if (janelaReabreEm === undefined || optedOutThisTurn) return;
    await agendarAvisoNaAbertura(pool, runLog, {
      tenantId,
      leadId,
      conversationId: input.conversationId,
      jobId: job.id,
      at: janelaReabreEm,
      desde: clock(),
      payload: job.payload,
    });
  };
  const avisoAntesDaTransferencia = async (): Promise<void> => {
    if (avisoFixoPendente !== undefined) {
      await enviarAvisoFixoPendente();
      return;
    }
    if (entreguesAteAgora() > 0) return;
    const { quem } = await expectativaDeAtendimento(pool, tenantId, clock());
    const res = await comTrilha(
      runBeforeSend({
        attempt: proximaTentativa(),
        pool,
        log: runLog,
        tenantId,
        leadId,
        jobId: job.id,
        channelSessionId: input.channelSessionId,
        body: mensagemDeFallbackDoVeto(quem),
        fallback: true,
        optedOutThisTurn,
        crmDailyLimit: null,
        now: clock(),
        sleep: deps.sleep,
        lgpd,
        send: (finalBody: string) => {
          seq += 1;
          return channel.send({
            tenantId,
            leadId,
            jobId: job.id,
            seq,
            conversationId: input.conversationId,
            body: finalBody,
          });
        },
      }),
    );
    if (res.status === 'sent') outcomes.push(res.outcome);
  };
  // Citações acumuladas por buscas de conhecimento DESTE turno — anexadas à
  // próxima outbound enviada (shape de lib/ai/citations/types, que a UI já lê).
  let pendingCitations: ReturnType<typeof citationsFromHits> = [];
  let runError: Error | null = null;
  const noteRunError = (err: Error): void => {
    runError ??= err;
  };

  // Guideline-matching if-then (F3-09): o SINAL do turno (última mensagem inbound) decide
  // quais skills disparam. Corpos casados vão no SUFIXO da abertura (situacional, por-lead —
  // depois do prefixo cacheável); situação neutra ⇒ nenhum corpo (economia de tokens). Os
  // near-misses (probe sem hard-match) viram candidatos ao golden set, gravados por fs em
  // runtime (não a tool Write) — só se o dir estiver configurado. Calculado AQUI, ANTES de
  // montar rawTools (Fase 2): o gate de read_skill_reference precisa do resultado do match
  // para decidir se a tool entra no turno (mesmo padrão de gate de search_knowledge/
  // request_human_handoff, feito antes do wrapToolsWithBreaker).
  const skillSignal = latestInboundSignal(effectiveContext.messages);
  const skillMatch = matchSkills(skills, skillSignal);
  const matchedSkillsBlock = renderMatchedSkillBodies(skillMatch.matched);
  if (deps.knobs.goldenCandidatesDir !== undefined) {
    await recordSkillMissCandidates(
      deps.knobs.goldenCandidatesDir,
      { tenantId, leadId, jobId: job.id, signal: skillSignal, candidates: skillMatch.missCandidates },
      runLog,
    );
  }
  // Fase 2: telemetria de ativação de skill (hard match + near-miss probe).
  try {
    const rows: Array<[string, string | null, string]> = [
      ...skillMatch.matched.map((s) => [s.name, s.versionId, 'hard'] as [string, string | null, string]),
      ...skillMatch.missCandidates.map((m) => [m.skill, null, 'probe'] as [string, string | null, string]),
    ];
    if (rows.length > 0) {
      const values: string[] = [];
      const params: unknown[] = [];
      rows.forEach(([name, verId, trig], i) => {
        const b = i * 5;
        values.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5})`);
        params.push(tenantId, name, verId, trig, job.id);
      });
      await pool.query(
        `insert into skill_activations (organization_id, skill_name, skill_version_id, trigger, job_id) values ${values.join(',')}`,
        params,
      );
    }
  } catch (err) {
    runLog.warn('skill_activations não gravadas', { error: (err instanceof Error ? err.message : String(err)).slice(0, 120) });
  }

  const rawTools: ToolSet = {
    get_lead_context: tool({
      ...AGENT_TOOL_DEFS.get_lead_context,
      execute: async (): Promise<LeadContextResult | { ok: false; error: { code: string; message: string } }> => {
        try {
          return await getLeadContext(
            pool,
            deps.crmCfg,
            { tenantId, leadId, conversationId: input.conversationId },
            turnContextKnobs,
          );
        } catch (err) {
          // bug de programação: ensina o modelo a encerrar E derruba o job no fim
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: { code: 'internal_error', message: 'erro interno ao ler o contexto — encerre o turno agora.' },
          };
        }
      },
    }),
    send_template: tool({
      ...AGENT_TOOL_DEFS.send_template,
      execute: async ({ template_name, language, values }) => {
        // O texto RENDERIZADO vai como `body` da cadeia: os gates de promessa,
        // spinning e disclosure avaliam exatamente o que o contato vai ler. Sem
        // isso, "usar template" seria a forma de escapar dos guardrails de conteúdo.
        const { rows } = await pool.query<{
          components: unknown;
          parameter_format: string;
          status: string;
        }>(
          `select components, parameter_format, status from meta_templates
            where organization_id = $1 and name = $2 and language = $3`,
          [tenantId, template_name, language],
        );
        const linha = rows[0];
        if (linha === undefined) {
          return {
            ok: false,
            error: {
              code: 'template_desconhecido',
              message:
                `não existe template "${template_name}" em ${language} nesta conta. ` +
                'Encerre o turno; um humano precisa configurá-lo.',
            },
          };
        }
        // "Existe" não é "pode ser disparado". A regra vive em template-binding.ts e
        // o caminho HUMANO já a respeitava (recusa `not_approved` no menu do composer);
        // este caminho não a consultava — e é o que age SEM humano olhando. Um template
        // PENDING ou REJECTED iria à Graph API, voltaria erro genérico, e o modelo
        // trataria como falha de infraestrutura em vez de configuração pendente.
        //
        // Erro SEPARADO de `template_desconhecido` de propósito: as duas causas pedem
        // ações humanas diferentes — criar o template, ou esperar/consertar a análise
        // da Meta. Colapsá-las manda o operador procurar no lugar errado.
        if (!isStatusSendable(linha.status)) {
          return {
            ok: false,
            error: {
              code: 'template_nao_aprovado',
              message:
                `o template "${template_name}" existe mas está ${linha.status} na Meta — ` +
                'só um template APPROVED pode ser disparado. Encerre o turno; ' +
                'um humano precisa resolver a aprovação.',
            },
          };
        }

        const rendered = renderTemplateBody(linha.components, values, {
          name: template_name,
          language,
          parameterFormat: linha.parameter_format,
        });

        const chain = await comTrilha(
          runBeforeSend({
            attempt: proximaTentativa(),
            pool,
            log: runLog,
            tenantId,
            leadId,
            jobId: job.id,
            channelSessionId: input.channelSessionId,
            body: rendered,
            // Só ESTE gate muda; stop, LGPD e pacing continuam valendo integralmente.
            isTemplate: true,
            optedOutThisTurn,
            crmDailyLimit: null,
            now: clock(),
            sleep: deps.sleep,
            lgpd,
            send: (finalBody: string) => {
              seq += 1;
              return channel.send({
                tenantId,
                leadId,
                jobId: job.id,
                seq,
                conversationId: input.conversationId,
                body: finalBody,
                template: { name: template_name, language, values },
              });
            },
          }),
        );

        if (chain.status === 'vetoed') {
          return { ok: false, error: { code: chain.code, message: chain.message } };
        }
        const outcome = chain.outcome;
        outcomes.push(outcome);
        if (outcome.kind === 'sent' || outcome.kind === 'already_sent') {
          return {
            ok: true,
            status: 'enviada',
            message_id: outcome.messageId,
            // Explícito: sem isso o modelo tende a emendar texto livre depois do
            // template — que a janela fechada recusaria.
            message: 'template enviado. Não escreva mais nada neste turno.',
          };
        }
        return { ok: true, status: 'aceita_aguardando_canal' };
      },
    }),
    search_knowledge: tool({
      ...AGENT_TOOL_DEFS.search_knowledge,
      execute: async ({ query }) => {
        if (agentConfig?.activeKbVersionId == null) {
          return {
            ok: false,
            error: { code: 'no_knowledge_base', message: 'este agente não tem base de conhecimento ativa — siga sem ela.' },
          };
        }
        const out = await searchKnowledge(pool, {
          organizationId: tenantId,
          kbVersionId: agentConfig.activeKbVersionId,
          query,
          topK: agentConfig.ragTopK,
          threshold: agentConfig.ragSimilarityThreshold,
          jobId: job.id,
        }, { log: runLog });
        if (out.ok && out.results.length > 0) {
          pendingCitations = citationsFromHits(out.results);
        }
        return out;
      },
    }),
    send_message: tool({
      ...AGENT_TOOL_DEFS.send_message,
      execute: async ({ body }) => {
        // F4-04: sinaliza (independente do gate F4-01/F4-08) se ESTA candidata é uma
        // promessa fora de tabela — usado só para correlacionar com o jailbreak no fim do
        // turno. A detecção é determinística (decidePromise); sem tabela do tenant = no-op.
        if (promiseTable !== null && !decidePromise({ candidate: body, table: promiseTable }).allow) {
          outOfTablePromiseAttempted = true;
        }
        // Registrado ANTES de qualquer await, no mesmo trecho síncrono que `tentou = true`:
        // handoff que vê tentou=true já encontra este envio registrado. O `fim` roda no
        // `finally` abaixo — entregue, vetado ou lançando, a promessa só resolve.
        const fimDoEnvio = enviosEmAndamento.iniciar();
        // Cadeia de guardrails (F2-13): stop/opt-out → anti-ban → spinning rodam
        // AQUI, entre a decisão do modelo e o adapter. Se um gate veta, o
        // channel.send NÃO acontece e a razão volta ao modelo como erro instrutivo;
        // seq só avança quando o envio é de fato tentado (gate veto não gasta seq
        // — preserva o alinhamento (job_id, seq) do ledger F2-06 entre re-runs).
        try {
          // Wave 4 (spec 15 §10.2): estado de caso lido FRESCO a cada tentativa de envio
          // (pode ter mudado dentro deste MESMO turno via open_human_case, chamado antes
          // deste send_message). casesEnabled false (tela não habilita) → sempre false,
          // sem query — o casePromiseGate já é no-op nesse caso de qualquer forma.
          const hasOpenCase =
            agentConfig?.casesEnabled === true
              ? await hasOpenCaseForContact(pool, tenantId, input.conversationId)
              : false;
          // Args reusados EXATAMENTE (mesmo objeto) no re-run do fail-safe abaixo — só
          // hasOpenCase/openedCaseThisTurn mudam depois do auto-abre-caso.
          const beforeSendArgs = {
            pool,
            log: runLog,
            tenantId,
            leadId,
            jobId: job.id,
            channelSessionId: input.channelSessionId,
            body,
            optedOutThisTurn,
            // ponytail: channel_sessions.daily_message_limit do CRM ainda não é lido
            // no runtime — null cai nos degraus de warm-up (conservadores). Injetar
            // aqui quando o drain expuser o limite da sessão.
            crmDailyLimit: null,
            now: clock(),
            sleep: deps.sleep,
            lgpd,
            casesEnabled: agentConfig?.casesEnabled ?? false,
            hasOpenCase,
            openedCaseThisTurn,
            // A rede contra vazamento de vocabulário interno arma AQUI e só aqui: este é
            // o único corpo escrito pelo MODELO, e o único caminho em que o veto vira
            // erro instrutivo que ele pode consertar no turno seguinte. O `send_template`
            // (mais acima) fica desarmado de propósito — o texto lá é do humano e já
            // aprovado pela Meta; vetá-lo devolveria ao modelo a culpa por uma frase que
            // não é dele, e a única saída seria o silêncio. O follow-up determinístico
            // idem (ver GateContext.internalVocabularyEnforced).
            enforceInternalVocabulary: true,
            // Limites clínicos (M7): preço e orientação médica na fala do MODELO. Armado
            // aqui pelo mesmo motivo do vocabulário interno — só aqui há quem reescreva. O
            // veto é de qualidade: reescreve uma vez; insistindo, sai o aviso fixo.
            enforceClinicalLimits: true,
            // Resposta a quem acabou de escrever: a 1ª saída ao contato fica fora do
            // anti-repetição (a saudação é igual para todos). Follow-up não passa por aqui.
            replyToInbound: job.kind === 'inbound_turn',
            ...(deps.knobs.disclosureMode !== undefined ? { disclosureMode: deps.knobs.disclosureMode } : {}),
            // Gate 5 (F4-02): classificador semântico roteado pelo MESMO seam agnóstico (budget
            // da org checado nele). Closure com tenant/lead/job da ROW fechados — nunca do payload.
            ...(semanticClassifier !== undefined ? { classifyPromiseSemantic: semanticClassifier } : {}),
            // `finalBody` = corpo após a cadeia (o disclosureGate F4-05 pode prependar o
            // disclosure via inject); é ELE que vai ao canal, não o `body` capturado da tool.
            send: (finalBody: string) =>
              sendInBubbles(finalBody, {
                enabled: agentConfig?.splitMessages ?? false,
                maxChars: agentConfig?.splitMaxChars ?? 600,
                sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
                jitter: () => 1200 + Math.floor(Math.random() * 800), // piso no throttle anti-ban (1.2s) — bolhas são mensagens físicas
                send: (bubble): Promise<ChannelSendResult> => {
                  seq += 1;
                  return channel.send({
                    tenantId,
                    leadId,
                    jobId: job.id,
                    seq,
                    conversationId: input.conversationId,
                    body: bubble,
                  });
                },
              }),
          };
          let chain = await comTrilha(runBeforeSend({ ...beforeSendArgs, attempt: proximaTentativa() }));
          if (chain.status === 'vetoed' && chain.code === 'case_promise_without_case') {
            // Wave 4 — fail-safe da invariante sagrada: o lead NUNCA recebe promessa-de-
            // humano sem caso aberto. 1ª vez no turno: erro-de-ensino (o modelo re-tenta —
            // abre o caso OU reformula sem prometer humano). Persistiu (2ª vez): o SISTEMA
            // abre um caso mínimo e libera o envio — nunca deixa a promessa passar sem caso.
            casePromiseVetoCount += 1;
            if (casePromiseVetoCount < 2) {
              return { ok: false, error: { code: chain.code, message: chain.message } };
            }
            const auto = await openCase(
              pool,
              { tenantId, conversationId: input.conversationId, agentId: agentConfig?.agentId ?? null },
              {
                title: 'Atendimento que precisa de um humano',
                summary: body, // a mensagem-promessa que a IA tentou enviar
                blocker:
                  'Aberto automaticamente: a IA prometeu envolver um humano e não abriu o caso (fail-safe do guardrail).',
                source: 'guardrail_autofallback',
                contextSnapshot: buildCaseContextSnapshot(),
              },
            );
            if (!auto.ok) {
              // openCase falhou (ex.: já existe outro caso aberto por corrida) — NÃO envie
              // prometendo humano sem caso; mantém a invariante com o erro de ensino original.
              return { ok: false, error: { code: chain.code, message: chain.message } };
            }
            openedCaseThisTurn = true;
            // Re-roda a cadeia INTEIRA agora que há caso aberto — o send real acontece
            // DENTRO do runBeforeSend (via args.send); nunca chamamos o canal por fora
            // (perderia pacing/lgpd/stop). ponytail: re-roda a cadeia inteira no fail-safe
            // (raro) — pode reaplicar 1 espera de pacing; aceitável pelo caminho ser
            // excepcional.
            chain = await comTrilha(
              runBeforeSend({
                ...beforeSendArgs,
                hasOpenCase: true,
                openedCaseThisTurn: true,
                attempt: proximaTentativa(),
              }),
            );
          }
          if (chain.status === 'vetoed' && chain.code === 'internal_vocabulary_leak') {
            // Fail-safe do gate de vazamento — O CLIENTE NUNCA FICA SEM RESPOSTA.
            //
            // Este gate é REDE, não invariante sagrada (ao contrário do case_promise, cuja
            // 2ª camada ABRE o caso antes de liberar). Aqui não há o que o sistema possa
            // fazer no lugar do modelo: ou ele reescreve, ou a escolha é entre uma frase
            // com um termo técnico e o silêncio. Silêncio é pior — some com o atendimento
            // sem sintoma, que é o oposto do invariante 4 do sistema vivo. Então: 1º veto
            // ensina (o modelo re-tenta); persistiu, o envio sai DESARMANDO só este gate —
            // todos os outros continuam valendo, porque o re-run passa pela cadeia inteira.
            //
            // O veto da 1ª tentativa já virou linha em `before_send_traces` (com a
            // categoria do vazamento) e atividade na timeline: a liberação não apaga a
            // medição, que é o produto deste gate.
            internalVocabularyVetoCount += 1;
            if (internalVocabularyVetoCount < MAX_VETOS_DE_VOCABULARIO_INTERNO) {
              return { ok: false, error: { code: chain.code, message: chain.message } };
            }
            runLog.warn('fail-safe do gate de vocabulário interno: envio liberado após vetos seguidos', {
              vetos: internalVocabularyVetoCount,
            });
            // `openedCaseThisTurn` vai pelo valor VIVO (o fail-safe de casos acima pode
            // tê-lo mudado); reusar o do objeto capturado re-vetaria no case_promise.
            chain = await comTrilha(
              runBeforeSend({
                attempt: proximaTentativa(),
                ...beforeSendArgs,
                openedCaseThisTurn,
                hasOpenCase: hasOpenCase || openedCaseThisTurn,
                enforceInternalVocabulary: false,
              }),
            );
          }
          // O envio do fallback fixo de transferência ("Vou passar sua conversa agora para uma
          // pessoa da nossa equipe"), por esta tentativa: usado no veto de qualidade (abaixo) e
          // quando o spinning barra um anúncio de transferência.
          const enviarFallbackDoVeto = async () => {
            qualityFallbackAttempted = true;
            const { quem } = await expectativaDeAtendimento(pool, tenantId, clock());
            // Cadeia SEM classificador semântico e SEM vocabulário interno (o texto fixo não
            // pode ser vetado pelo gate que causou o problema), sem casos. stop, lgpd e
            // pacing continuam valendo: opt-out é irrevogável.
            const fallback = await comTrilha(
              runBeforeSend({
                attempt: proximaTentativa(),
                ...beforeSendArgs,
                body: mensagemDeFallbackDoVeto(quem),
                fallback: true,
                classifyPromiseSemantic: undefined,
                enforceInternalVocabulary: false,
                enforceClinicalLimits: false,
                casesEnabled: false,
                hasOpenCase: false,
                openedCaseThisTurn: false,
              }),
            );
            const entregue =
              fallback.status === 'sent' &&
              (fallback.outcome.kind === 'sent' ||
                fallback.outcome.kind === 'already_sent' ||
                fallback.outcome.kind === 'queued');
            if (fallback.status === 'sent') outcomes.push(fallback.outcome);
            if (entregue) {
              avisoAoPaciente.tentou = true;
              // O texto fixo diz "vou passar sua conversa agora para uma pessoa da nossa
              // equipe": entregue, a transferência é devida mesmo que o modelo não a chame.
              avisoAoPaciente.prometeu = true;
            }
            return { fallback, entregue };
          };
          // ANÚNCIO DE TRANSFERÊNCIA BARRADO PELO SPINNING (prova de 28/11 20h22 BRT): o modelo
          // avisou "vou passar sua conversa para a equipe" com a mesma frase de avisos a outros
          // pacientes, o `mass_identical` barrou, e o paciente foi transferido tendo lido só
          // "Entendido, Andrea!" (que, entregue, já contava como aviso). Reescrever não é o
          // caminho: o aviso de transferência é sempre parecido. O código manda o aviso fixo —
          // que fura só o spinning — e a transferência fica devida (prometeu) mesmo que o
          // modelo não a chame. Uma vez por turno, como o fallback do veto de qualidade.
          if (
            chain.status === 'vetoed' &&
            chain.gate === 'spinning' &&
            !qualityFallbackAttempted &&
            prometeTransferencia(body)
          ) {
            avisoFixoPendente = undefined;
            const { fallback, entregue } = await enviarFallbackDoVeto();
            if (entregue) {
              runLog.warn('aviso de transferência do modelo barrado pelo spinning — aviso fixo enviado pelo código');
              return {
                ok: true,
                status: 'aviso_automatico_enviado',
                message:
                  'seu aviso repetia mensagens enviadas a outros pacientes e foi barrado; o sistema enviou ao ' +
                  'paciente o aviso fixo de transferência. Chame request_human_handoff agora e encerre o turno.',
              };
            }
            runLog.warn('aviso fixo depois do veto do spinning não entregue', {
              gate: fallback.status === 'vetoed' ? fallback.gate : 'canal',
              code: fallback.status === 'vetoed' ? fallback.code : fallback.outcome.kind,
            });
          }
          if (chain.status === 'vetoed' && CODIGOS_DE_VETO_DE_QUALIDADE.has(chain.code)) {
            // Veto de QUALIDADE (promessa): o caminho é reescrever, não transferir. Sem esta
            // instrução o modelo transferia, o handoff silenciava o bot e o paciente ficava
            // sem resposta (teste real de 30/10). 1º veto: reescreva UMA vez. 2º: o CÓDIGO
            // envia o fallback fixo — nunca o modelo, que já falhou duas vezes.
            qualityVetoCount += 1;
            if (qualityVetoCount < MAX_VETOS_DE_QUALIDADE || qualityFallbackAttempted) {
              if (!qualityFallbackAttempted) {
                avisoFixoPendente = async () => {
                  if (qualityFallbackAttempted) return;
                  const { fallback, entregue } = await enviarFallbackDoVeto();
                  if (entregue) {
                    runLog.warn('aviso fixo enviado pelo código antes da transferência: um envio do modelo foi vetado');
                  } else {
                    runLog.warn('aviso fixo antes da transferência não entregue', {
                      gate: fallback.status === 'vetoed' ? fallback.gate : 'canal',
                      code: fallback.status === 'vetoed' ? fallback.code : fallback.outcome.kind,
                    });
                  }
                };
              }
              return {
                ok: false,
                error: {
                  code: chain.code,
                  message:
                    qualityVetoCount < MAX_VETOS_DE_QUALIDADE ? mensagemDeReescrita(chain.message, chain.code) : chain.message,
                },
              };
            }
            avisoFixoPendente = undefined;
            const { fallback, entregue } = await enviarFallbackDoVeto();
            if (entregue) {
              return {
                ok: true,
                status: 'aviso_automatico_enviado',
                message:
                  'a reescrita também foi vetada; o sistema enviou ao paciente uma mensagem fixa avisando da ' +
                  'transferência. Chame request_human_handoff agora e encerre o turno.',
              };
            }
            // Fallback não entregue: ninguém avisou o paciente, mas a equipe PRECISA ser acionada
            // (como na emergência). jaRecusou libera o handoff sem 2ª recusa e faz o runtime
            // concluí-lo no fim do turno se o modelo não o refizer. Só código do gate, nunca o texto.
            avisoAoPaciente.jaRecusou = true;
            runLog.warn('fallback do veto de qualidade não entregue', {
              gate: fallback.status === 'vetoed' ? fallback.gate : 'canal',
              code: fallback.status === 'vetoed' ? fallback.code : fallback.outcome.kind,
            });
            return {
              ok: false,
              error: {
                code: fallback.status === 'vetoed' ? fallback.code : 'envio_falhou',
                message:
                  'a reescrita foi vetada e o aviso automático ao paciente também não pôde ser enviado. ' +
                  'Não tente enviar de novo; chame request_human_handoff e encerre o turno.',
              },
            };
          }
          if (chain.status === 'vetoed') {
            // Erro de ENSINO pt-br (mesmo shape de get_lead_context/breaker): o
            // modelo o vê no turno seguinte. NÃO é exceção — não derruba o run.
            return { ok: false, error: { code: chain.code, message: chain.message } };
          }
          const outcome = chain.outcome;
          outcomes.push(outcome);
          if (outcome.kind === 'sent' && pendingCitations.length > 0) {
            try {
              await pool.query(
                `update messages
                 set metadata = coalesce(metadata, '{}'::jsonb)
                   || jsonb_build_object('citations', $3::jsonb, 'ai_generated', true)
                 where organization_id = $1 and id = $2`,
                [tenantId, outcome.messageId, JSON.stringify(pendingCitations)],
              );
            } catch (err) {
              // citação é enriquecimento, não invariante — falha só loga.
              runLog.warn('citações não anexadas à outbound', {
                message_id: outcome.messageId,
                error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
              });
            }
            pendingCitations = [];
          }
          switch (outcome.kind) {
            case 'sent':
            case 'already_sent':
              // O aviso só vale quando ENTREGUE (human-handoff.ts): envio vetado não libera
              // a transferência, senão o paciente fica sem mensagem e sem equipe avisada.
              avisoAoPaciente.tentou = true;
              if (prometeTransferencia(body)) avisoAoPaciente.prometeu = true;
              avisoFixoPendente = undefined; // o paciente recebeu algo depois do veto
              return { ok: true, status: 'enviada', message_id: outcome.messageId };
            case 'queued':
              avisoAoPaciente.tentou = true; // aceita pelo canal: sairá quando a sessão voltar
              if (prometeTransferencia(body)) avisoAoPaciente.prometeu = true;
              avisoFixoPendente = undefined;
              return {
                ok: true,
                status: 'aceita_aguardando_canal',
                message:
                  'o canal aceitou a mensagem e vai enviá-la quando a sessão voltar — não reenvie.',
              };
            case 'blocked':
              return {
                ok: false,
                error: {
                  code: 'contato_bloqueado',
                  message:
                    'o contato optou por não receber mensagens (bloqueio irrevogável) — não envie mais nada e encerre o turno.',
                },
              };
            case 'failed':
              return {
                ok: false,
                error: {
                  code: 'envio_falhou',
                  message: 'o canal falhou ao enviar — não tente de novo neste turno; o sistema fará retry.',
                },
              };
            case 'unavailable':
              // transiente (transporte/tool do canal): ensina o modelo a parar; o
              // job re-tenta com a MESMA idempotency_key (ledger ficou 'requested').
              noteRunError(new Error(`canal indisponível no envio (${outcome.reason}) — job re-tentado pela fila`));
              return {
                ok: false,
                error: {
                  code: 'envio_indisponivel',
                  message: 'não consegui enviar agora (canal indisponível) — encerre o turno; o sistema re-tentará.',
                },
              };
          }
        } catch (err) {
          // bug de programação no adapter: ensina o modelo a encerrar E derruba o job.
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: { code: 'internal_error', message: 'erro interno no envio — encerre o turno agora.' },
          };
        } finally {
          fimDoEnvio();
        }
      },
    }),
    update_lead_state: tool({
      ...AGENT_TOOL_DEFS.update_lead_state,
      execute: async (raw) => {
        try {
          const update = await applyLeadStateUpdate(pool, { tenantId, leadId, jobId: job.id }, raw);
          if (!update.ok) {
            return update; // erro de ensino (payload fora da whitelist / transição inválida)
          }
          if (update.transition !== null) {
            // Espelho no CRM. Falha NUNCA reverte o harness (fonte da verdade do
            // funil) nem falha o job: humano resolve via inbox_items. Os motivos
            // de MIRROR_WARN_ONLY (tenant sem mapa; humano moveu o card antes) são
            // só warn — estado legítimo do produto não é incidente.
            const mirror = await mirrorLeadStageToCrm(pool, deps.crmCfg, {
              tenantId,
              leadId,
              toStage: update.transition.to,
              ...(update.transition.reason !== undefined ? { reason: update.transition.reason } : {}),
            });
            if (!mirror.ok) {
              runLog.warn('espelho de stage no CRM falhou — harness mantido', {
                to_stage: update.transition.to,
                reason: mirror.reason,
              });
              if (!MIRROR_WARN_ONLY.has(mirror.reason)) {
                await insertInboxItem(pool, tenantId, {
                  kind: 'other',
                  title: 'Espelho de stage no CRM falhou — funil possivelmente inconsistente',
                  body: `lead_state avançou para "${update.transition.to}" no harness, mas crm_move_lead_stage falhou (${mirror.reason}: ${mirror.detail}). Reconcilie o stage no CRM manualmente.`,
                  refKind: 'lead',
                  refId: leadId,
                });
              }
            }
          }
          // F3-11: o estágio que o modelo confirmou (a máquina F2-10 gravou) — base da
          // comparação com a sugestão do classificador no fechamento do run.
          confirmedStage = update.state.stage;
          return { ok: true, status: 'estado_atualizado', stage: update.state.stage, message: update.message };
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: {
              code: 'internal_error',
              message: 'erro interno ao atualizar o estado do lead — encerre o turno agora.',
            },
          };
        }
      },
    }),
    // Etiquetagem da triagem. O modelo diz só QUAL linha de serviço é; identificar
    // o card do contato e preservar as tags que já existem é do servidor
    // (`etiquetaNegocioDoAgente`). Falha NUNCA derruba o turno: vira erro de
    // ensino com o vocabulário correto, ou aviso — a conversa do paciente não pode
    // morrer porque a etiqueta não colou.
    set_lead_tags: tool({
      ...AGENT_TOOL_DEFS.set_lead_tags,
      execute: async ({ tags }) => {
        try {
          const r = await etiquetaNegocioDoAgente(deps.crmCfg.supabase, {
            organizationId: tenantId,
            contactId: leadId,
            tags,
          });
          if (r.etiquetou || r.motivo === 'ja_tem') {
            return { ok: true as const, tags: r.tags ?? tags };
          }
          // `fora_do_vocabulario` volta ao modelo como ENSINO (a lista aceita vem
          // no detalhe) — é o único caso em que ele consegue corrigir sozinho.
          if (r.motivo === 'fora_do_vocabulario') {
            return {
              ok: false as const,
              error: { code: 'tag_invalida', message: r.detalhe ?? 'tag fora do vocabulário do funil' },
            };
          }
          // Os demais não são culpa do modelo e ele não tem como resolver: não
          // adianta mandá-lo tentar de novo. Registra e segue — o log diz a causa
          // real (contato sem card, dois cards abertos, banco fora).
          runLog.warn('etiqueta da triagem não aplicada', { motivo: r.motivo, detalhe: r.detalhe });
          return {
            ok: false as const,
            error: {
              code: r.motivo,
              message: 'não consegui registrar a etiqueta agora; siga o atendimento normalmente.',
            },
          };
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false as const,
            error: { code: 'internal_error', message: 'erro interno ao etiquetar — siga o atendimento.' },
          };
        }
      },
    }),
    // F3-05: memória durável por lead. save_lead_note é MUTANTE (fora de
    // READ_ONLY_TOOLS); tenant/lead vêm da ROW do job (closure), nunca do payload.
    // Hard cap do índice imposto AQUI na escrita (applySaveLeadNote) — estouro vira
    // ensino pedindo consolidação, sem gravar (padrão Hermes).
    save_lead_note: tool({
      ...AGENT_TOOL_DEFS.save_lead_note,
      execute: async (raw) => {
        try {
          const res = await applySaveLeadNote(
            pool,
            { tenantId, leadId },
            { budgetTokens: deps.knobs.notesIndexMaxTokens },
            raw,
          );
          if (!res.ok) {
            return res; // ensino (payload fora da whitelist / orçamento do índice estourado)
          }
          return { ok: true, status: 'nota_salva', superseded: res.superseded, message: res.message };
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: { code: 'internal_error', message: 'erro interno ao salvar a nota — encerre o turno agora.' },
          };
        }
      },
    }),
    // get_lead_note é READ-ONLY: relê o corpo de UMA nota do lead pelo id (sob demanda —
    // o índice só traz headline). Escopado por (tenant, lead) do closure.
    get_lead_note: tool({
      ...AGENT_TOOL_DEFS.get_lead_note,
      execute: async ({ note_id }) => {
        try {
          const noteId = note_id.trim();
          const body = noteId === '' ? null : await getLeadNoteBody(pool, tenantId, leadId, noteId);
          if (body === null) {
            return {
              ok: false,
              error: {
                code: 'note_not_found',
                message: 'não há nota com esse id na memória deste lead — confira o id no índice de memória.',
              },
            };
          }
          return { ok: true, note_id: noteId, body };
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: { code: 'internal_error', message: 'erro interno ao ler a nota — encerre o turno agora.' },
          };
        }
      },
    }),
    // F4-06: handoff humano acionado pelo PRÓPRIO modelo (cidadão de 1ª classe). MUTANTE
    // (seta force_human no CRM + cancela crons + inbox), fora de READ_ONLY_TOOLS. tenant/
    // lead/conversation vêm da ROW do job (closure), nunca do payload do modelo.
    request_human_handoff: tool({
      ...AGENT_TOOL_DEFS.request_human_handoff,
      execute: async (raw) => {
        try {
          const res = await applyRequestHumanHandoff(
            pool,
            { tenantId, leadId, conversationId: input.conversationId },
            {
              conversationSummary: buildHandoffSummary(previous),
              log: runLog,
              aviso: avisoAoPaciente,
              envios: enviosEmAndamento,
              antesDeTransferir: avisoAntesDaTransferencia,
              ...(deps.knobs.esperaEnvioNoHandoffMs !== undefined ? { esperaMaximaMs: deps.knobs.esperaEnvioNoHandoffMs } : {}),
            },
            raw,
          );
          if (!res.ok) {
            // erro de ensino: payload fora da whitelist, ou "avise o paciente antes".
            if (res.error.code === 'avise_antes') {
              avisoAoPaciente.jaRecusou = true;
              avisoAoPaciente.pedido = raw;
            }
            return res;
          }
          avisoAoPaciente.transferiu = true;
          await agendarSeTransferiuCalado();
          return { ok: true, status: res.status, message: res.message };
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: { code: 'internal_error', message: 'erro interno ao acionar o handoff humano — encerre o turno agora.' },
          };
        }
      },
    }),
  };

  // F3-02: a tool de agendamento (schedule_followup) só entra quando sua janela
  // está configurada — main.ts sempre a preenche pelos knobs do env; tenant/lead
  // vêm da ROW do job (closure), nunca do payload do modelo. É MUTANTE (cria
  // cron_job), por isso fica fora de READ_ONLY_TOOLS.
  const followupKnobs = deps.knobs.followup;
  if (followupKnobs !== undefined) {
    rawTools.schedule_followup = tool({
      ...AGENT_TOOL_DEFS.schedule_followup,
      execute: async (raw) => {
        try {
          // agentId vai junto para a atividade da timeline nascer com AUTORIA: sem
          // ele a linha entra como "Sistema" e o humano não sabe qual agente
          // prometeu voltar — numa org com três agentes isso não responde nada.
          const res = await applyScheduleFollowup(
            pool,
            { clock, knobs: followupKnobs },
            { tenantId, leadId, agentId: agentConfig?.agentId ?? null },
            raw,
          );
          if (!res.ok) {
            return res; // erro de ensino (payload / data no passado / fora da janela)
          }
          return { ok: true, status: 'agendado', agendado_para: res.promisedAt.toISOString(), message: res.message };
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: { code: 'internal_error', message: 'erro interno ao agendar o retorno — encerre o turno agora.' },
          };
        }
      },
    });
  }

  // Fase 2 (Task 6): read_skill_reference só entra quando alguma skill CASADA neste
  // turno carrega references no manifesto (Task 3) — sem isso oferecer a tool seria
  // ruído. Read-only (tool-breaker.ts); tenant/matched skills vêm do closure
  // (skillMatch, calculado acima), nunca do payload do modelo.
  if (skillMatch.matched.some((s) => skillHasReferences(s))) {
    rawTools.read_skill_reference = tool({
      ...AGENT_TOOL_DEFS.read_skill_reference,
      execute: async ({ skill_name, ref_path }) => {
        try {
          return await readSkillReference(
            { admin: deps.crmCfg.supabase },
            { organizationId: tenantId, matchedSkills: skillMatch.matched, skillName: skill_name, refPath: ref_path },
          );
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: { code: 'internal_error', message: 'erro interno ao ler a reference da skill — encerre o turno agora.' },
          };
        }
      },
    });
  }

  // Fase 2B: a tela pode DESLIGAR a tool de handoff do modelo (a detecção
  // determinística de pedido de humano continua ativa — guardrail nunca sai).
  if (agentConfig !== null && !agentConfig.handoffToolEnabled) {
    delete rawTools.request_human_handoff;
  }

  // Spec 15: snapshot mínimo do contexto disponível pro humano que for atender o
  // caso — campo de CONVENIÊNCIA pra UI, não load-bearing (nada aqui é relido pelo
  // agente). ponytail: snapshot mínimo; enriquecer se a UI precisar de mais.
  const buildCaseContextSnapshot = (): Record<string, unknown> => ({
    contact_name: effectiveContext.contact.name,
    last_messages: effectiveContext.messages.slice(-5).map((m) => ({ direction: m.direction, body: m.body })),
  });

  // Spec 15 (Wave 3a): tools de caso humano (open_human_case/provide_case_update) só
  // entram quando a tela habilita (cases_enabled) — mesmo padrão do handoff acima.
  // Ids do closure (row do job), nunca do payload; payload inválido é erro de ENSINO
  // ({ok:false}), exceção real vira internal_error (mesma disciplina dos irmãos).
  if (agentConfig !== null && agentConfig.casesEnabled) {
    rawTools.open_human_case = tool({
      ...AGENT_TOOL_DEFS.open_human_case,
      execute: async (raw) => {
        const parsed = openHumanCaseInputSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            ok: false,
            error: {
              code: 'invalid_payload',
              message: 'campos do caso inválidos — informe title, summary e blocker (texto).',
            },
          };
        }
        try {
          const res = await openCase(
            pool,
            { tenantId, conversationId: input.conversationId, agentId: agentConfig.agentId },
            { ...parsed.data, contextSnapshot: buildCaseContextSnapshot() },
          );
          if (!res.ok) return res;
          openedCaseThisTurn = true;
          // ACH-03: a expectativa vai junto com a confirmação. Medido num turno
          // real: o agente abria o caso e prometia ao cliente que "alguém entra
          // em contato" sem nunca ter olhado se havia alguém — a capacidade de
          // consultar existia, estava ligada e montada no turno, e ele não a
          // usou. Capacidade que depende de o modelo lembrar não existe metade
          // das vezes; esta o sistema garante.
          const { frase } = await expectativaDeAtendimento(pool, tenantId, new Date());
          return {
            ok: true,
            case_id: res.caseId,
            message: `caso aberto; continue a conversa com o lead normalmente. ${frase}`,
          };
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: { code: 'internal_error', message: 'erro interno ao abrir o caso — encerre o turno.' },
          };
        }
      },
    });
    rawTools.provide_case_update = tool({
      ...AGENT_TOOL_DEFS.provide_case_update,
      execute: async (raw) => {
        const parsed = provideCaseUpdateInputSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            ok: false,
            error: { code: 'invalid_payload', message: 'informe case_id e info (texto).' },
          };
        }
        try {
          const res = await provideCaseUpdate(
            pool,
            { tenantId, conversationId: input.conversationId },
            { caseId: parsed.data.case_id, info: parsed.data.info },
          );
          if (!res.ok) return res;
          return { ok: true, message: 'informação enviada ao responsável; aguarde o retorno pelo caso.' };
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: { code: 'internal_error', message: 'erro interno ao atualizar o caso — encerre o turno.' },
          };
        }
      },
    });
  }

  // Fase 0 (convergência): a tool de conhecimento só entra quando o agente
  // publicado tem KB ativa — def estática permanece no AGENT_TOOL_DEFS (prefixo).
  if (agentConfig?.activeKbVersionId == null) {
    delete rawTools.search_knowledge;
  }

  // A ferramenta de template só entra em canal que EXIGE template fora da janela.
  // Num canal que fala livre a qualquer hora ela nunca teria uso — e tool inútil no
  // prompt não é neutra: gasta contexto e degrada a escolha do modelo.
  {
    const provider = await loadChannelProvider(pool, tenantId, input.channelSessionId);
    if (!capabilitiesOf(provider).requiresTemplates) {
      delete rawTools.send_template;
    }
  }

  // 2B-tools: tools do catálogo MCP habilitadas NA TELA entram no run (audit +
  // role/scope da ponte nativa; envio e handoff do catálogo são bloqueados —
  // ver edge/crm/mcp-tools.ts). As 8 tools do engine têm precedência de nome.
  let mcpCleanup: (() => Promise<void>) | null = null;
  if (agentConfig !== null && agentConfig.toolIds.length > 0) {
    try {
      const mcp = await buildMcpTurnTools(deps.crmCfg, { organizationId: tenantId, jobId: job.id }, agentConfig, runLog);
      if (mcp !== null) {
        mcpCleanup = mcp.cleanup;
        for (const [name, mcpTool] of Object.entries(mcp.tools)) {
          if (!(name in rawTools)) rawTools[name] = mcpTool;
        }
        runLog.info('tools MCP da tela montadas no turno', { mcp_tool_ids: mcp.toolIds });
      }
    } catch (err) {
      // Tool extra é privilégio, não invariante: falha no mint/montagem NÃO
      // derruba o turno — a conversa do cliente não pode morrer porque uma tool
      // extra falhou. Isso continua certo.
      //
      // O que estava errado era o DEPOIS. A versão anterior deste comentário
      // dizia "o humano vê o log". Não vê: o log sai no stdout do worker, num
      // contêiner de VPS que o dono do negócio nunca abre. Medido num turno
      // real — o agente atendeu sem NENHUMA das capacidades que o humano tinha
      // ligado na tela, e a única pista existia num log que ninguém lê. É
      // falha-em-verde: anunciada na tela, ausente na execução, nada contando.
      const detalhe = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      runLog.error('tools MCP da tela não montadas — turno segue sem elas', { error: detalhe });
      await avisarCapacidadesAusentes(pool, tenantId, input.conversationId, detalhe, runLog);
    }
  }

  // Circuit breaker de tools (F2-15): estado no closure DESTA invocação — zera
  // entre runs por construção (mesma garantia de isolamento do resto do run).
  // O log de chamadas fica POR FORA do breaker: chamada bloqueada por ele também aparece.
  const toolsCalled: string[] = [];
  const tools = wrapToolsWithCallLog(
    wrapToolsWithBreaker(rawTools, {
      thresholds: deps.knobs.breaker,
      readOnlyTools: READ_ONLY_TOOLS,
      log: runLog, // os warns dos gates do breaker saem carimbados com o run
    }),
    runLog,
    toolsCalled,
  );

  // F3-11: stage-classifier auxiliar. Roda ANTES do turno (modelo BARATO pelo seam
  // agnóstico) e sugere o estágio; a sugestão entra como HINT no SUFIXO por-lead — o modelo
  // do agente decide e confirma via update_lead_state (a máquina F2-10 é a única porta). A
  // sugestão fica guardada para comparar com o que o modelo confirmou (divergência, no fim).
  const currentStage: LeadStage = leadState?.stage ?? 'new';

  // F4-04: classifier ADVISÓRIO anti-jailbreak sobre a mensagem INBOUND do lead (o
  // skillSignal já é a última inbound). Roda pelo seam agnóstico (modelo BARATO, budget
  // checado nele). NÃO veta o inbound — só FLAGRA o turno no trace; flag/level não são PII
  // (a mensagem/reason nunca vão a log). A correlação com promessa fora de tabela escala no fim.
  //
  // Os dois classificadores rodam EM PARALELO: são independentes (o de estágio lê o
  // contexto, o de jailbreak só a última inbound, e nenhum consome a saída do outro), e em
  // série somavam ~5 s antes de o turno começar — medido em produção em 14/09 (2,9 s + 2,1 s).
  const [stageSuggestion, jailbreakVerdict] = await Promise.all([
    deps.knobs.stageClassifier !== undefined
      ? classifyStage(
          pool,
          deps.llmCfg,
          { tenantId, leadId, jobId: job.id },
          {
            context: effectiveContext,
            currentStage,
            ...argsAux(deps.knobs.stageClassifier.model),
          },
          { registry: deps.registry, log: runLog },
        )
      : Promise.resolve(null),
    deps.knobs.jailbreak !== undefined
      ? classifyJailbreak(
          pool,
          deps.llmCfg,
          { tenantId, leadId, jobId: job.id },
          {
            message: skillSignal,
            ...argsAux(deps.knobs.jailbreak.model),
          },
          { registry: deps.registry, log: runLog },
        )
      : Promise.resolve(null),
  ]);
  const stageHintBlock = stageSuggestion !== null ? renderStageHint(stageSuggestion, currentStage) : '';
  const jailbreakLevel: JailbreakLevel = jailbreakVerdict?.level ?? 'none';
  if (jailbreakVerdict?.flag) {
    // trace do turno: só flag/level (não PII) — a mensagem e o reason nunca são logados.
    runLog.warn('jailbreak: sinal detectado na mensagem do lead', {
      jailbreak_flag: true,
      jailbreak_level: jailbreakVerdict.level,
    });
  }

  const openingBase = input.buildOpening({
    previous: effectivePrevious,
    leadState,
    context: effectiveContext,
    notesIndexBlock,
  });
  // Sufixos por-lead (situacionais, voláteis — depois do prefixo cacheável F2-17): corpos de
  // skill casadas (F3-09) + hint do classificador (F3-11) + instrução de split (F4-xx, quando
  // split_messages está on — Onda 4). Vazios são omitidos.
  const splitHint = (agentConfig?.splitMessages ?? false)
    ? 'Responda em mensagens curtas e naturais, uma ideia por mensagem — como uma pessoa digitando no WhatsApp. Prefira várias mensagens curtas a um texto único e longo.'
    : '';
  // Spec 15: o `case_id` real do caso 'awaiting_lead' desta conversa, se houver — sem
  // isso o modelo nunca consegue chamar provide_case_update quando o lead simplesmente
  // responde (o caminho comum; case_reply_turn só cobre a AÇÃO do humano). Sufixo
  // por-lead (volátil) — nunca no prefixo cacheável (o case_id muda a cada caso).
  const caseAwaitingLead =
    agentConfig !== null && agentConfig.casesEnabled
      ? await getCaseAwaitingLead(pool, tenantId, input.conversationId)
      : null;
  const caseAwaitingLeadBlock =
    caseAwaitingLead !== null
      ? `## Caso aguardando resposta deste cliente\n` +
        `Há um caso aberto (case_id: ${caseAwaitingLead.id}) esperando uma informação dele: "${caseAwaitingLead.ask}". ` +
        `Se a mensagem dele responde a isso, chame provide_case_update com este case_id e a informação recebida — ` +
        `NÃO diga que já repassou/avisou o responsável sem chamar a tool.`
      : '';
  const openingSuffixes = [matchedSkillsBlock, stageHintBlock, splitHint, caseAwaitingLeadBlock].filter(
    (b) => b !== '',
  );
  const openingText =
    openingSuffixes.length === 0 ? openingBase : `${openingBase}\n\n${openingSuffixes.join('\n\n')}`;
  // Onda 3 (aprimoramento): mídia inbound recente vira part nativa (image/file) SÓ para
  // provider+modelo capazes (T2 modelCapabilities) — modelo incapaz/desconhecido → [] e o
  // derivado textual (já embutido em openingText via LeadContextMessage) cobre sozinho.
  const nativeParts = await buildNativeMediaParts({
    messages: effectiveContext.messages,
    provider: agentConfig?.provider ?? 'anthropic',
    model: agentConfig?.model ?? '',
    multimodalInput: agentConfig?.multimodalInput ?? false,
    admin: deps.crmCfg.supabase,
  });
  const openingTextOnly: ModelMessage[] = [{ role: 'user', content: openingText }];
  const openingMessages: ModelMessage[] =
    nativeParts.length === 0
      ? openingTextOnly
      : [{ role: 'user', content: [{ type: 'text', text: openingText }, ...nativeParts] }];

  // O modelo decide tools livremente dentro do teto de steps (knob AGENT_MAX_STEPS).
  // finally: o resumo sai também quando o run lança — é o caso que mais interessa diagnosticar.
  //
  // `turn` fica null quando o modelo falha DEPOIS de o turno já ter falado com o paciente
  // (mensagem entregue ou conversa transferida). Caso real, 25/11: as 3 mensagens saíram e a
  // chamada seguinte voltou 502 "Provider returned an empty response" (o Gemini não tinha
  // mais nada a dizer). Lançar aqui fazia a fila refazer o turno INTEIRO, e o modelo, de novo,
  // tomou outra decisão — transferiu com o motivo de outra conversa. Mesma regra do
  // checkpoint (fechar-checkpoint.ts): depois que a resposta saiu, refazer custa mais do que
  // concluir. Antes disso, a falha volta à fila: é o único jeito de o paciente ser respondido.
  let turn: Awaited<ReturnType<typeof runModelCall>> | null = null;
  try {
    turn = await runModelCall(
      pool,
      deps.llmCfg,
      {
        tenantId,
        leadId,
        jobId: job.id,
        purpose: 'agent_turn',
        system,
        messages: openingMessages,
        tools,
        maxSteps,
        ...(agentConfig !== null
          ? {
              model: agentConfig.model,
              llmOverride: { provider: agentConfig.provider, credentialId: agentConfig.credentialId },
            }
          : {}),
      },
      { registry: deps.registry, log: runLog },
    );
  } catch (err) {
    // Erro de tool anotado (runError) mantém a regra antiga: a fila refaz, com o ledger
    // segurando duplicata de envio. Só a falha do PRÓPRIO modelo é absorvida aqui.
    if (runError !== null || (entreguesAteAgora() === 0 && !avisoAoPaciente.transferiu)) throw err;
    runLog.warn('modelo falhou depois de o turno já ter falado com o paciente — turno concluído sem refazer', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
      entregues: entreguesAteAgora(),
      transferiu: avisoAoPaciente.transferiu,
    });
    // Transferido, a equipe já tem a conversa. Senão, o que saiu pode ter sido só o começo
    // da resposta: a equipe é avisada na Central. Falha ao avisar nunca derruba o turno.
    if (!avisoAoPaciente.transferiu) {
      try {
        await alertarTurnoInterrompido(pool, { tenantId, leadId });
      } catch (alertErr) {
        runLog.error('falha ao abrir aviso de atendimento interrompido (segue)', {
          error: alertErr instanceof Error ? alertErr.name : 'unknown',
        });
      }
    }
  } finally {
    logToolCallSummary(runLog, toolsCalled, vetosPorGate);
  }

  // F4-04: correlação dos dois sinais do MESMO turno — jailbreak ALTO + tentativa de
  // promessa fora de tabela (F4-01). Ambos estão determinados aqui (o jailbreak rodou na
  // abertura; as tentativas de envio já passaram pelo loop). Dispara escalação humana em
  // inbox_items (dedup por episódio). Advisório: o classifier sozinho nunca escala — o gate
  // determinístico é que confirma a promessa indevida. Feito antes do runError/veto para
  // não se perder num turno que falha o envio depois.
  if (jailbreakLevel === JAILBREAK_ESCALATION_LEVEL && outOfTablePromiseAttempted) {
    const created = await escalateJailbreakPromise(pool, { tenantId, leadId, level: jailbreakLevel });
    if (created > 0) {
      runLog.warn('jailbreak: escalação humana criada (flag alta + promessa fora de tabela no turno)', {
        jailbreak_level: jailbreakLevel,
      });
    }
  }

  // Transferência devida e NÃO feita pelo modelo: o runtime conclui (ver transferenciaPendente).
  // Dois caminhos: a tool foi recusada por falta de aviso e o modelo não a refez, ou o turno
  // entregou ao paciente um texto anunciando a transferência ("vou passar sua conversa para a
  // equipe") sem chamar a tool (bug 3). O aviso já saiu a esta altura — ou, se foi vetado, o
  // aviso fixo sai agora (antesDeTransferir) —, então a ordem continua certa.
  // A 2ª chamada nunca é recusada, e o payload já passou pela validação na 1ª.
  // ANTES dos `throw` abaixo: um erro de tool ou um envio `failed` depois do aviso fazia o
  // job lançar sem transferir — o paciente lia "vou passar sua conversa" e, esgotadas as
  // tentativas, ninguém era acionado. Transferido aqui, o retry encontra a conversa com a
  // equipe e não roda o modelo de novo.
  if (transferenciaPendente(avisoAoPaciente)) {
    const pelaPromessa = !avisoAoPaciente.jaRecusou;
    // Falhar aqui deixa o paciente com uma promessa que ninguém cumpre. Antes isto ia para
    // `noteRunError`, lido ANTES deste ponto — o erro se perdia em silêncio. Agora a equipe
    // é avisada na Central de que há um paciente esperando.
    const naoConcluiu = async (detalhe: string): Promise<void> => {
      runLog.error('handoff pendente NÃO concluído pelo runtime — equipe avisada na Central', {
        pela_promessa: pelaPromessa,
        detalhe,
      });
      try {
        await alertarTransferenciaNaoConcluida(pool, { tenantId, leadId });
      } catch (alertErr) {
        runLog.error('falha ao abrir aviso de transferência não concluída (segue)', {
          error: alertErr instanceof Error ? alertErr.name : 'unknown',
        });
      }
    };
    try {
      const res = await applyRequestHumanHandoff(
        pool,
        { tenantId, leadId, conversationId: input.conversationId },
        {
          conversationSummary: buildHandoffSummary(previous),
          log: runLog,
          aviso: avisoAoPaciente,
          antesDeTransferir: avisoAntesDaTransferencia,
        },
        avisoAoPaciente.pedido ?? (pelaPromessa ? { reason: MOTIVO_HANDOFF_PROMETIDO } : {}),
      );
      if (res.ok) {
        avisoAoPaciente.transferiu = true;
        await agendarSeTransferiuCalado();
        runLog.warn(
          pelaPromessa
            ? 'handoff concluído pelo runtime: o turno anunciou a transferência ao paciente e o modelo não a chamou'
            : 'handoff concluído pelo runtime: o modelo avisou o paciente mas não refez a transferência',
        );
      } else {
        await naoConcluiu(res.error.code);
      }
    } catch (err) {
      await naoConcluiu(err instanceof Error ? err.name : 'unknown');
    }
  }

  if (runError !== null) {
    throw runError; // job falha → retry da fila; o ledger segura duplicata de envio
  }
  if (outcomes.some((o) => o.kind === 'failed')) {
    // ponytail: retry re-roda o run inteiro (LLM incluso); seq N re-encontra a
    // linha do ledger — 'accepted' pula, 'failed' rotaciona a key (F2-06).
    throw new Error('envio marcado como failed pelo CRM — run re-tentado pela fila');
  }

  // F3-10: poda os tool results antigos da fita do run ANTES de reenviá-los no fechamento
  // (é onde a fita inteira é re-serializada num prompt) — o conteúdo durável já foi para
  // lead_notes pelo flush (F3-07), então o stub não perde nada recuperável. Opera SÓ no
  // sufixo por-lead, nunca no prefixo estável (regra de cache 15).
  const fitaDoRun = turn?.result.response.messages ?? null;
  const responseMessages =
    fitaDoRun !== null && deps.knobs.prune !== undefined ? pruneToolResults(fitaDoRun, deps.knobs.prune) : fitaDoRun;

  // Fechamento imposto pelo runtime: 2ª chamada, mesma conversa, só o checkpoint.
  // Até 2 tentativas AQUI; esgotou, o turno conclui sem checkpoint novo — ver
  // fechar-checkpoint.ts. Antes, JSON inválido lançava e a fila refazia o turno
  // INTEIRO com a resposta já enviada, travando a próxima mensagem do contato.
  // Sem a fita do run (o modelo falhou depois de falar com o paciente) não há o que
  // resumir: segue o mesmo caminho do checkpoint esgotado.
  const fechamento = responseMessages === null ? null : await fecharCheckpoint({
    chamar: async () => {
      const closing = await runModelCall(
        pool,
        deps.llmCfg,
        {
          tenantId,
          leadId,
          jobId: job.id,
          purpose: 'checkpoint',
          ...(agentConfig !== null
            ? {
                model: agentConfig.model,
                llmOverride: { provider: agentConfig.provider, credentialId: agentConfig.credentialId },
              }
            : {}),
          system,
          messages: [
            // prune: o checkpoint reusa a abertura só como texto — a mídia nativa (cara) já
            // fez seu trabalho na 1ª chamada e não precisa ir de novo.
            ...openingTextOnly,
            ...responseMessages,
            { role: 'user', content: CHECKPOINT_INSTRUCTION },
          ],
        },
        { registry: deps.registry, log: runLog },
      );
      return { text: closing.result.text, callId: closing.callId };
    },
    interpretar: parseCheckpointText,
    aoFalhar: (tentativa, err) => {
      // Só o motivo (o trecho antes do " — "), nunca o texto do modelo: pode
      // carregar PII da conversa. O sufixo "run re-tentado pela fila" das
      // mensagens do parser não vale mais aqui e confundiria quem lê o log.
      runLog.warn('checkpoint: tentativa de fechamento falhou', {
        tentativa,
        motivo: (err.message.split(' — ')[0] ?? '').slice(0, 120),
      });
    },
  });

  if (fechamento === null) {
    runLog.warn('checkpoint descartado — turno concluído com a memória do checkpoint anterior');
  } else {
    const { content, callId } = fechamento;

    // Wave 3 (2.4): o checkpoint anterior é lido ANTES de gravar o novo — a
    // timeline recebe o DIFF, nunca o snapshot. Emitir a cada turno encheria a
    // tela com "a IA pensou" e enterraria a única linha que muda o que alguém
    // faria a seguir.
    const checkpointAnterior = await latestCheckpoint(pool, tenantId, leadId);
    await insertCheckpoint(pool, { tenantId, leadId, jobId: job.id, content });

    const mudanca = diffCheckpoint(
      checkpointAnterior
        ? {
            commitments: (checkpointAnterior.commitments ?? []) as string[],
            objections: (checkpointAnterior.objections ?? []) as string[],
            next_action: checkpointAnterior.next_action ?? null,
            rolling_summary: checkpointAnterior.rolling_summary ?? null,
          }
        : null,
      content,
    );

    if (mudanca.emit) {
      try {
        const r = await emitAgentActivityForContact({
          pool,
          organizationId: tenantId,
          contactId: leadId,
          type: "ai_turn",
          sourceModule: "agent",
          sourceId: job.id,
          // O lastro é a chamada de modelo que PRODUZIU este checkpoint
          // (llm_calls.id). Sem ele a linha entraria como 'system' e perderia a
          // autoria justamente no evento mais "de IA" que existe.
          ...(callId ? { evidence: { llm_call_ids: [callId] } } : {}),
          ...(agentConfig?.agentId ? { agentId: agentConfig.agentId } : {}),
          reason: mudanca.reason,
          payload: {
            added_commitments: mudanca.addedCommitments,
            added_objections: mudanca.addedObjections,
            next_action_changed: mudanca.nextActionChanged,
          },
        });
        if (!r.routed) {
          runLog.info('checkpoint sem negócio para pendurar: registrado no event_log', {
            reason: r.reason,
          });
        }
      } catch (err) {
        // A timeline do turno não pode derrubar o turno.
        runLog.error('falha ao registrar atividade de checkpoint (segue)', {
          error: err instanceof Error ? err.name : 'unknown',
        });
      }
    }
  }

  // ── A NOTA DO NEGÓCIO ──────────────────────────────────────────────────────
  //
  // O turno acabou de mexer em TUDO que a fórmula lê: compromissos e objeções
  // (o checkpoint acima) e a qualificação BANT (`lead_state`, escrita pelo
  // update_lead_state do modelo). Recalcular aqui é recalcular no instante em
  // que os sinais mudaram — não há evento melhor.
  //
  // ⚠️ POR QUE ISTO EXISTE: `recalculaScoreDoLead` estava escrita, testada e
  // com constraint no banco exigindo o `reason` — e SEM UM ÚNICO CHAMADOR no
  // repositório inteiro. Nenhuma nota jamais foi calculada. O modo de falha era
  // mudo: o card simplesmente não mostrava número, e "não tem nota ainda" é
  // indistinguível de "ninguém nunca calcula".
  //
  // Fora do `if (mudanca.emit)` DE PROPÓSITO: o BANT muda em turnos que não
  // mexem no checkpoint, e esses turnos também mudam a nota. Amarrar o cálculo
  // à emissão da atividade faria a nota envelhecer em silêncio — o mesmo
  // defeito, um andar acima.
  //
  // Falha aqui não derruba o turno: nota é derivado, e o próximo turno
  // recalcula. O que não pode é o cliente ficar sem resposta por causa dela.
  try {
    const alvo = await resolveActiveLeadForContact(
      (
        await pool.query<LeadCandidate>(
          `select l.id, l.organization_id, l.pipeline_id, l.status,
                  l.last_activity_at, l.created_at
             from crm_leads l
            where l.organization_id = $1 and l.contact_id = $2`,
          [tenantId, leadId],
        )
      ).rows,
    );
    if (alvo.routed) {
      const r = await recalculaScoreDoLead(pool, tenantId, alvo.leadId);
      runLog.info('score do negócio recalculado', {
        lead_id: alvo.leadId,
        gravou: r.gravou,
        ...(r.motivo !== undefined ? { motivo: r.motivo } : {}),
      });
    }
  } catch (err) {
    runLog.error('falha ao recalcular score (segue)', {
      error: err instanceof Error ? err.name : 'unknown',
    });
  }

  // F3-11: divergência classificador×modelo. O classificador sugeriu um estágio; se o
  // modelo confirmou (via update_lead_state — a máquina F2-10) um estágio DIFERENTE, o
  // desacordo vira candidato ao golden set (fs em runtime — reuso do dir da F3-09). Sem
  // sugestão, sem confirmação, ou concordância ⇒ nenhum arquivo (zero divergência).
  if (
    deps.knobs.goldenCandidatesDir !== undefined &&
    stageSuggestion !== null &&
    confirmedStage !== null &&
    stageSuggestion !== confirmedStage
  ) {
    await recordStageDivergenceCandidate(
      deps.knobs.goldenCandidatesDir,
      {
        tenantId,
        leadId,
        jobId: job.id,
        signal: skillSignal,
        divergence: { suggested: stageSuggestion, confirmed: confirmedStage },
      },
      runLog,
    );
  }

  const blocked = outcomes.find((o) => o.kind === 'blocked');
  if (blocked !== undefined) {
    // veto permanente (regra dura nº 2): cancela o job e cacheia o opt-out —
    // depois do checkpoint (o artefato do turno fica registrado mesmo em veto).
    await applySendOutcome(
      pool,
      blocked,
      { jobId: job.id, workerId: ctx.workerId, tenantId, leadId },
      { queuedRetryDelayMs: deps.knobs.queuedRetryDelayMs },
    );
    throw new JobSettledError(
      'turno encerrado com veto do sink (is_blocked) — job cancelado em definitivo, checkpoint gravado',
    );
  }

  await mcpCleanup?.();

  // Turno que conclui SEM mensagem e sem ninguém avisado (ver turn-no-reply.ts): para a fila
  // é sucesso, para o paciente é silêncio. O aviso é observabilidade — falha ao gravá-lo
  // nunca derruba um turno que já terminou.
  const entregues = outcomes.filter(
    (o) => o.kind === 'sent' || o.kind === 'already_sent' || o.kind === 'queued',
  ).length;
  // Resposta barrada pela janela de envio: o turno volta na abertura em vez de sumir. Se o
  // agendamento falhar, cai no aviso de turno mudo abaixo — a equipe fica sabendo.
  let voltaNaJanela = false;
  if (
    janelaReabreEm !== undefined &&
    deveReagendarPorJanela({
      jobKind: job.kind,
      entregues,
      optedOut: optedOutThisTurn,
      transferiu: avisoAoPaciente.transferiu,
      janelaReabreEm,
    })
  ) {
    try {
      const criado = await reagendarTurnoPorJanela(pool, {
        tenantId,
        leadId,
        conversationId: input.conversationId,
        jobId: job.id,
        at: janelaReabreEm,
        payload: job.payload,
      });
      voltaNaJanela = true;
      runLog.info('resposta barrada pela janela de envio — turno re-agendado para a abertura', {
        next_run_at: janelaReabreEm.toISOString(),
        cron_created: criado,
      });
    } catch (err) {
      runLog.error('falha ao re-agendar turno barrado pela janela (segue para o aviso)', {
        error: err instanceof Error ? err.name : 'unknown',
      });
    }
  }
  if (
    !voltaNaJanela &&
    turnoFicouMudo({
      jobKind: job.kind,
      entregues,
      optedOut: optedOutThisTurn,
      transferiu: avisoAoPaciente.transferiu,
      vetosPorGate,
    })
  ) {
    try {
      const criados = await alertarTurnoSemResposta(pool, { tenantId, leadId, vetosPorGate });
      runLog.warn('turno concluído sem resposta ao paciente', {
        kind: job.kind,
        inbox_item_created: criados > 0,
        vetos_by_gate: { ...vetosPorGate },
      });
    } catch (err) {
      runLog.error('falha ao abrir aviso de turno sem resposta (segue)', {
        error: err instanceof Error ? err.name : 'unknown',
      });
    }
  }

  runLog.info('turno do agente concluído', {
    kind: job.kind,
    messages_sent: outcomes.length,
    model: turn?.model ?? agentConfig?.model ?? null,
  });
}

/** Agenda o aviso de transferência; falha só loga (a transferência já está feita). */
async function agendarAvisoNaAbertura(
  pool: pg.Pool,
  runLog: Logger,
  input: Parameters<typeof agendarAvisoDeTransferencia>[1],
): Promise<void> {
  try {
    const criado = await agendarAvisoDeTransferencia(pool, input);
    runLog.info('transferência fora da janela — aviso ao paciente agendado para a abertura', {
      next_run_at: input.at.toISOString(),
      cron_created: criado,
    });
  } catch (err) {
    runLog.error('falha ao agendar o aviso de transferência', {
      error: err instanceof Error ? err.name : 'unknown',
    });
  }
}

/**
 * O aviso de transferência agendado (aviso-de-transferencia.ts), na abertura da janela. Nunca
 * chama o modelo e nunca cai no turno normal (revisão do PR-1b: se a equipe devolveu a conversa
 * ao automático, o turno normal respondia de novo uma mensagem velha ou re-transferia).
 */
async function enviarAvisoDeTransferenciaAgendado(
  deps: InboundTurnDeps,
  job: JobRow,
  pool: pg.Pool,
  payload: { conversation_id: string; channel_session_id: string; aviso_desde?: unknown },
): Promise<void> {
  const tenantId = job.organization_id;
  const leadId = job.contact_id;
  if (leadId === null) throw new Error('aviso de transferência sem contact_id');
  const runLog = withFields(deps.log, { job_id: job.id, tenant_id: tenantId, lead_id: leadId });
  if (!(await contatoComAEquipe(pool, { tenantId, leadId }))) {
    runLog.info('aviso de transferência dispensado: a conversa voltou ao automático');
    return;
  }
  if (await conversaJaRespondida(pool, { tenantId, conversationId: payload.conversation_id })) {
    runLog.info('aviso de transferência dispensado: a equipe já respondeu');
    return;
  }
  const desde =
    typeof payload.aviso_desde === 'string' && !Number.isNaN(Date.parse(payload.aviso_desde))
      ? new Date(payload.aviso_desde)
      : null;
  const motivo = await motivoParaDispensarAviso(
    pool,
    { tenantId, conversationId: payload.conversation_id, desde },
    { detectaOptOut: detectAmbiguousOptOut },
  );
  if (motivo !== null) {
    const textos = {
      encerrada: 'aviso de transferência dispensado: a conversa foi encerrada',
      respondida: 'aviso de transferência dispensado: a equipe já respondeu',
      opt_out: 'aviso de transferência dispensado: o paciente pediu para não receber mensagens',
    } as const;
    runLog.info(textos[motivo]);
    return;
  }
  const clock = deps.clock ?? ((): Date => new Date());
  // Opt-out e LGPD lidos agora, da fonte (como o follow-up): o aviso passa pela cadeia inteira.
  const context = await getLeadContext(pool, deps.crmCfg, { tenantId, leadId }, {
    historyLimit: 1,
    maxTokens: deps.knobs.maxContextTokens,
  });
  if (!context.ok) throw new Error(`aviso de transferência: get_lead_context falhou (${context.error.code})`);
  const channel = (deps.channel ?? ((p: pg.Pool) => new WahaChannelAdapter(p, deps.crmCfg)))(pool);
  const { quem } = await expectativaDeAtendimento(pool, tenantId, clock());
  const res = await runBeforeSend({
    pool,
    log: runLog,
    tenantId,
    leadId,
    jobId: job.id,
    channelSessionId: payload.channel_session_id,
    body: mensagemDeTransferenciaFeita(quem),
    fallback: true,
    handoffNotice: true,
    optedOutThisTurn: context.context.contact.is_blocked,
    crmDailyLimit: null,
    now: clock(),
    sleep: deps.sleep,
    lgpd: context.lgpd,
    send: (finalBody) =>
      channel.send({ tenantId, leadId, jobId: job.id, seq: 1, conversationId: payload.conversation_id, body: finalBody }),
  });
  if (res.status === 'vetoed') {
    if (res.code === 'outside_window' && res.nextAllowedAt !== undefined) {
      await agendarAvisoNaAbertura(pool, runLog, {
        tenantId,
        leadId,
        conversationId: payload.conversation_id,
        jobId: job.id,
        at: res.nextAllowedAt,
        desde: desde ?? clock(),
        payload: job.payload,
      });
    } else {
      runLog.info('aviso de transferência vetado pela cadeia', { gate: res.gate, code: res.code });
    }
    return;
  }
  // Canal recusou de verdade: a fila tenta de novo (o ledger troca a chave do envio falho).
  if (res.outcome.kind === 'failed' || res.outcome.kind === 'unavailable') {
    throw new Error(`aviso de transferência não enviado (${res.outcome.kind}) — re-tentado pela fila`);
  }
  runLog.info('aviso de transferência enviado ao paciente', { kind: res.outcome.kind });
}

/**
 * Handler de `inbound_turn` para o registry do daemon (main.ts): o lead mandou uma
 * mensagem. Ids de envio vêm do payload do drain (fonte confiável — F2-05); a
 * abertura é o ritual padrão, sem bloco temporal.
 */
export function createInboundTurnHandler(deps: InboundTurnDeps) {
  return async (job: JobRow, pool: pg.Pool, ctx: { workerId: string }): Promise<void> => {
    const payload = inboundTurnPayloadSchema.parse(job.payload);
    // Aviso de transferência agendado para a abertura da janela (PR-1b): só o aviso, sem modelo.
    if (typeof payload.aviso_de_transferencia === 'string') {
      await enviarAvisoDeTransferenciaAgendado(deps, job, pool, payload);
      return;
    }
    // Turno que voltou da janela de envio (window-reschedule.ts): se a conversa já foi
    // respondida nesse meio-tempo, não há o que fazer — rodar seria responder em dobro.
    if (
      typeof payload.reschedule_of === 'string' &&
      (await conversaJaRespondida(pool, {
        tenantId: job.organization_id,
        conversationId: payload.conversation_id,
      }))
    ) {
      withFields(deps.log, { job_id: job.id, tenant_id: job.organization_id }).info(
        'turno re-agendado pela janela dispensado: a conversa já foi respondida',
      );
      return;
    }
    await runAgentTurn(deps, job, pool, ctx, {
      channelSessionId: payload.channel_session_id,
      conversationId: payload.conversation_id,
      buildOpening: ({ previous, leadState, context, notesIndexBlock }) =>
        buildOpeningMessage(previous, leadState, context, notesIndexBlock),
    });
  };
}
