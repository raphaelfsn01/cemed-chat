/**
 * Config do agente por PONTEIRO PUBLICADO (Fase 2B da fusão) — a tela
 * app/app/ai/agents/[id] é a fonte de verdade da config do agente.
 *
 * Contrato:
 *   - resolvida no início de CADA turno (zero cache de processo): publicar na
 *     tela ⇒ o PRÓXIMO turno já usa a versão nova;
 *   - a versão publicada é imutável no banco (trigger da 0051) — mesma garantia
 *     versões-imutáveis+ponteiro do harness (0050);
 *   - seleção espelha o dispatcher do CRM: org + não-arquivado + published_version_id
 *     preenchido + binding da channel_session do job, ordenado por priority desc;
 *   - org e channel_session vêm de fonte confiável (row do job), nunca de payload;
 *   - sem agente publicado para a sessão ⇒ null (o turno cai no comportamento
 *     de fallback: playbook por ponteiro + settings.llm da org + knobs de env).
 */
import type pg from 'pg';

export interface PublishedAgentConfig {
  agentId: string;
  versionId: string;
  agentName: string;
  systemPrompt: string;
  provider: string;
  model: string;
  credentialId: string | null;
  maxSteps: number;
  historyMessageWindow: number;
  historyTokenWindow: number;
  handoffKeywords: string[];
  handoffToolEnabled: boolean;
  splitMessages: boolean;
  splitMaxChars: number;
  /** input multimodal (imagem/áudio/pdf) habilitado no turno (Onda 3). */
  multimodalInput: boolean;
  /** tools open_human_case/provide_case_update habilitadas no turno (spec 15). */
  casesEnabled: boolean;
  /** tool_ids do catálogo MCP habilitadas na tela (2B-tools). */
  toolIds: string[];
  /** KB ativa do agente (ai_agents.active_kb_version_id) — null = sem RAG. */
  activeKbVersionId: string | null;
  /** knobs de RAG do ai_agents.config (defaults do guardrails-schema: 5 / 0.72). */
  ragTopK: number;
  ragSimilarityThreshold: number;
  /**
   * Gate determinístico de emergência médica (`ai_agents.config.medical_emergency_gate`).
   * LIGADO por default desde 15/11/2026 (M7 da auditoria, decisão do Raphael): esta é a
   * instância única da CEMED, uma clínica, e a spec (§10.1) manda a triagem de urgência
   * rodar "antes de tudo". Antes vinha desarmado por ser produto genérico, e o detector
   * ficou desligado em produção. Desliga só com `enabled: false` explícito. O custo do
   * falso positivo (`force_human`) é aceito: o filtro de passado/terceiro em
   * `medical-emergency.ts` segura o caso mais comum ("meu pai teve um AVC").
   * As mensagens vivem em código (`medical-emergency.ts`); aqui só o override de redação.
   */
  emergencyGate: {
    enabled: boolean;
    clinicalMessage: string | null;
    selfHarmMessage: string | null;
  };
  /**
   * Transferência determinística na pergunta de preço (`ai_agents.config.price_question_gate`),
   * spec CEMED §4.3/§11.1. LIGADA por default (decisão do Raphael, 28/11/2026); desliga só com
   * `enabled: false` explícito. Detector e texto em `guardrails/pergunta-de-preco.ts`.
   */
  priceQuestionGate: { enabled: boolean };
  /** criadores (p/ mint do token efêmero de audit — padrão do runtime nativo). */
  versionCreatedBy: string | null;
  agentCreatedBy: string | null;
}

interface Row {
  agent_id: string;
  version_id: string;
  agent_name: string;
  system_prompt: string;
  provider: string;
  model: string;
  credential_id: string | null;
  max_steps: number;
  history_message_window: number;
  history_token_window: number;
  handoff_keywords: string[] | null;
  handoff_tool_enabled: boolean;
  split_messages: boolean;
  split_max_chars: number;
  multimodal_input: boolean;
  cases_enabled: boolean;
  tool_ids: string[] | null;
  active_kb_version_id: string | null;
  config: Record<string, unknown> | null;
  version_created_by: string | null;
  agent_created_by: string | null;
}

const SELECT_AGENT_CONFIG_COLUMNS = `a.id as agent_id,
            v.id as version_id,
            a.name as agent_name,
            v.system_prompt,
            v.provider,
            v.model,
            v.credential_id,
            v.max_steps,
            v.history_message_window,
            v.history_token_window,
            v.handoff_keywords,
            v.handoff_tool_enabled,
            v.split_messages,
            v.split_max_chars,
            v.multimodal_input,
            v.cases_enabled,
            v.tool_ids,
            a.active_kb_version_id,
            a.config,
            v.created_by as version_created_by,
            a.created_by as agent_created_by`;

/** Mapeamento Row (snake_case do banco) → PublishedAgentConfig, compartilhado
 * pelas duas variantes de loader (por channel_session e por agent id). */
function mapAgentConfigRow(r: Row): PublishedAgentConfig {
  const cfg = (r.config ?? {}) as {
    rag_top_k?: unknown;
    rag_similarity_threshold?: unknown;
    medical_emergency_gate?: unknown;
    price_question_gate?: unknown;
  };
  const ragTopK =
    typeof cfg.rag_top_k === 'number' && Number.isInteger(cfg.rag_top_k) && cfg.rag_top_k >= 1 && cfg.rag_top_k <= 20
      ? cfg.rag_top_k
      : 5;
  const ragSimilarityThreshold =
    typeof cfg.rag_similarity_threshold === 'number' && cfg.rag_similarity_threshold >= 0 && cfg.rag_similarity_threshold <= 1
      ? cfg.rag_similarity_threshold
      : 0.72;

  // jsonb do banco não é confiável por construção: valida shape em vez de castar.
  // String vazia/branca conta como ausente — texto em branco viraria uma orientação
  // de emergência muda, que é pior que o default.
  const emg = (typeof cfg.medical_emergency_gate === 'object' && cfg.medical_emergency_gate !== null
    ? cfg.medical_emergency_gate
    : {}) as { enabled?: unknown; clinical_message?: unknown; self_harm_message?: unknown };
  const textoOuNull = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() !== '' ? v.trim() : null;

  return {
    agentId: r.agent_id,
    versionId: r.version_id,
    agentName: r.agent_name,
    systemPrompt: r.system_prompt,
    provider: r.provider,
    model: r.model,
    credentialId: r.credential_id,
    maxSteps: r.max_steps,
    historyMessageWindow: r.history_message_window,
    historyTokenWindow: r.history_token_window,
    handoffKeywords: (r.handoff_keywords ?? []).map((k) => k.toLowerCase().trim()).filter((k) => k !== ''),
    handoffToolEnabled: r.handoff_tool_enabled,
    splitMessages: r.split_messages,
    splitMaxChars: r.split_max_chars,
    multimodalInput: r.multimodal_input,
    casesEnabled: r.cases_enabled,
    toolIds: r.tool_ids ?? [],
    activeKbVersionId: r.active_kb_version_id,
    ragTopK,
    ragSimilarityThreshold,
    emergencyGate: {
      enabled: emg.enabled !== false,
      clinicalMessage: textoOuNull(emg.clinical_message),
      selfHarmMessage: textoOuNull(emg.self_harm_message),
    },
    priceQuestionGate: {
      enabled: !(
        typeof cfg.price_question_gate === 'object' &&
        cfg.price_question_gate !== null &&
        (cfg.price_question_gate as { enabled?: unknown }).enabled === false
      ),
    },
    versionCreatedBy: r.version_created_by,
    agentCreatedBy: r.agent_created_by,
  };
}

export async function loadPublishedAgentConfig(
  db: pg.Pool,
  organizationId: string,
  channelSessionId: string,
): Promise<PublishedAgentConfig | null> {
  const { rows } = await db.query<Row>(
    `select ${SELECT_AGENT_CONFIG_COLUMNS}
     from ai_agents a
     join ai_agent_versions v on v.id = a.published_version_id
     where a.organization_id = $1
       and a.archived_at is null
       -- is_active é semântica do rag_bot legado; para mcp_agent "ativo" =
       -- published_version_id preenchido + não arquivado (mesmo critério do
       -- dispatcher nativo do CRM — pausar = despublicar).
       and v.status = 'published'
       and v.channel_session_id = $2
     order by a.priority desc, a.created_at asc
     limit 1`,
    [organizationId, channelSessionId],
  );
  const r = rows[0];
  if (r === undefined) return null;
  return mapAgentConfigRow(r);
}

/**
 * Variante por agent_id — usada pelo Intent Router (Fase 3): membros de
 * router (`ai_router_members.agent_id`) apontam pro agente diretamente, sem
 * vínculo com a channel_session do turno (quem tem o vínculo é o ROUTER, não
 * o agente-membro). `id` é único, então sem order/limit.
 */
export async function loadPublishedAgentConfigById(
  db: pg.Pool,
  organizationId: string,
  agentId: string,
): Promise<PublishedAgentConfig | null> {
  const { rows } = await db.query<Row>(
    `select ${SELECT_AGENT_CONFIG_COLUMNS}
     from ai_agents a
     join ai_agent_versions v on v.id = a.published_version_id
     where a.organization_id = $1
       and a.archived_at is null
       and v.status = 'published'
       and a.id = $2`,
    [organizationId, agentId],
  );
  const r = rows[0];
  if (r === undefined) return null;
  return mapAgentConfigRow(r);
}

/**
 * Detecção de handoff por keywords CONFIGURADAS na tela (soma-se à detecção
 * determinística regex do engine — nunca a substitui). Case-insensitive,
 * substring simples: a semântica do EPIC-13 (sentinel de handoff_keywords).
 */
export function matchesHandoffKeyword(signal: string, keywords: readonly string[]): boolean {
  if (keywords.length === 0) return false;
  const lower = signal.toLowerCase();
  return keywords.some((k) => lower.includes(k));
}
