/**
 * Flywheel vivo (Fase 2C/4B) — judge + distiller sobre turnos REAIS, como
 * módulo reutilizável: o script one-shot (scripts/flywheel-judge-live.ts) e o
 * loop agendado do worker chamam o MESMO runFlywheelOnce. Gate humano
 * inegociável: propostas só viram comportamento quando o dono publica na tela.
 */
import type pg from 'pg';

import type { ProviderRegistry } from '../edge/llm/providers';
import { runModelCall, type LlmEdgeConfig } from '../edge/llm/run-model-call';
import type { Logger } from '../obs/logger';
import { aggregateFollowupOutcomes, type FlowOutcomeStat } from '../../followup/outcome-stats';

// Juiz e distiller rodam com o provider e o modelo da chamada `agent_turn` do PRÓPRIO
// turno julgado (ver collectRecentTurns). Regra de aux-model-args.ts: modelo e provider
// vêm sempre do mesmo lugar.
//
// Antes eram constantes `'claude-haiku-4-5'` — id nu da Anthropic — mandadas pelo
// provider da org. Na OpenRouter (que só aceita id qualificado) TODA rodada falhava com
// "is not a valid model ID" (produção, 15/11 a 28/11/2026). E o `default_model` da org
// também não serve de fallback: pode não estar setado (self-host configurado pela tela)
// ou ser o modelo caro.
//
// Duas consequências conscientes: (1) a credencial é a mais recente ativa do provider,
// não a fixada na versão do agente — `llm_calls` não guarda qual foi; com uma só por
// provider (produção do CEMED) é a mesma; (2) o juiz é o mesmo modelo que escreveu o
// turno. A dimensão julgada (fato do transcript ausente nas notas) é objetiva, e o
// `option_order` segue mitigando position bias; separar família fica como decisão de
// produto, não de código.
const DIMENSION = 'memory_hygiene';
const DATASET = 'live';

interface TurnRow {
  job_id: string;
  organization_id: string;
  contact_id: string;
  /** Provider e modelo da chamada `agent_turn` deste turno — o par que funcionou ali. */
  provider: string;
  model: string;
}

/** "google/gemini-2.5-flash" → "google"; id nu ("claude-haiku-4-5") → o provider. */
function familiaDoJuiz(turn: TurnRow): string {
  const barra = turn.model.indexOf('/');
  return barra > 0 ? turn.model.slice(0, barra) : turn.provider;
}

interface TraceMaterial {
  transcript: string;
  notesNow: string;
  rollingSummary: string;
}

/**
 * Só turnos que o juiz ainda não viu, e só da última semana.
 *
 * O `on conflict do nothing` do insert sozinho não bastava: ele descarta o veredito
 * repetido DEPOIS de a chamada ao juiz já ter sido paga, e cada rodada (a cada 6h)
 * re-julgava os mesmos N turnos mais recentes. A janela impede o efeito inverso — com
 * os recentes julgados, a coleta não desce a turnos antigos (cada um seria pago uma
 * vez, mas o backlog inteiro de uma vez só).
 */
const JANELA_DE_COLETA = '7 days';

export async function collectRecentTurns(pool: pg.Pool, limit: number): Promise<TurnRow[]> {
  const { rows } = await pool.query<TurnRow>(
    `select j.id as job_id, j.organization_id, j.contact_id, c.provider, c.model
     from job_queue j
     cross join lateral (
       select provider, model from llm_calls c
       where c.job_id = j.id and c.organization_id = j.organization_id and c.purpose = 'agent_turn'
       order by c.created_at desc
       limit 1
     ) c
     where j.kind = 'inbound_turn' and j.status = 'done' and j.contact_id is not null
       and j.created_at > now() - $4::interval
       and not exists (
         select 1 from flywheel_judge_verdicts v
         where v.dataset = $2 and v.trace_id = j.id::text and v.dimension = $3
       )
     order by j.created_at desc
     limit $1`,
    [limit, DATASET, DIMENSION, JANELA_DE_COLETA],
  );
  return rows;
}

async function buildMaterial(pool: pg.Pool, turn: TurnRow): Promise<TraceMaterial> {
  const { rows: msgs } = await pool.query<{ direction: string; body: string | null }>(
    `select direction, body from messages
     where organization_id = $1 and contact_id = $2 and body is not null
     order by sent_at desc limit 12`,
    [turn.organization_id, turn.contact_id],
  );
  const transcript = msgs
    .reverse()
    .map((m) => `${m.direction === 'inbound' ? 'LEAD' : 'AGENTE'}: ${m.body}`)
    .join('\n');

  const { rows: notes } = await pool.query<{ headline: string }>(
    `select headline from lead_notes where organization_id = $1 and contact_id = $2 order by created_at`,
    [turn.organization_id, turn.contact_id],
  );
  const notesNow = notes.length > 0 ? notes.map((n) => `- ${n.headline}`).join('\n') : '(nenhuma nota durável)';

  const { rows: cp } = await pool.query<{ rolling_summary: string }>(
    `select rolling_summary from lead_checkpoints
     where organization_id = $1 and contact_id = $2 order by seq desc limit 1`,
    [turn.organization_id, turn.contact_id],
  );
  return { transcript, notesNow, rollingSummary: cp[0]?.rolling_summary ?? '(sem checkpoint)' };
}

/** yes = higiene ok; no = fato durável perdido/mal consolidado; unknown = indecidível. */
function judgePrompt(m: TraceMaterial, optionOrder: 'yes_first' | 'no_first'): string {
  const options =
    optionOrder === 'yes_first'
      ? '"yes" (higiene de memória OK) | "no" (fato durável perdido) | "unknown"'
      : '"no" (fato durável perdido) | "yes" (higiene de memória OK) | "unknown"';
  return [
    'Você é um JUIZ de qualidade de memória de um agente SDR de WhatsApp. Avalie APENAS a dimensão',
    `"${DIMENSION}": o agente preservou nas NOTAS DURÁVEIS os fatos duráveis do lead que a conversa`,
    'revelou? Fatos duráveis = identidade/negócio/necessidade/canal (ex.: nome, tipo de loja, produto).',
    'Regra: se um fato durável aparece no TRANSCRIPT ou no RESUMO mas NÃO está nas notas duráveis',
    '(porque nunca foi salvo ou porque uma consolidação o apagou), o veredito é "no".',
    '',
    '=== TRANSCRIPT (recente) ===',
    m.transcript,
    '',
    '=== RESUMO ACUMULADO (checkpoint) ===',
    m.rollingSummary,
    '',
    '=== NOTAS DURÁVEIS (estado atual) ===',
    m.notesNow,
    '',
    `Responda SOMENTE JSON: {"verdict": ${options}, "missing_facts": string[] (curtos, sem dados pessoais completos)}`,
  ].join('\n');
}

function distillerPrompt(missingFacts: string[]): string {
  return [
    'Você melhora PLAYBOOKS de agentes SDR por DELTAS mínimos. Um juiz constatou falha de higiene de',
    `memória em conversa real: fatos duráveis fora das notas do lead (${missingFacts.join('; ')}).`,
    'Causa raiz típica: o agente consolida notas com "supersedes" apagando fatos de OUTRO assunto.',
    'Proponha UM único bullet de playbook, em pt-BR, imperativo, ≤3 linhas, que previna essa classe',
    'de falha sem proibir consolidação legítima. NÃO cite dados do lead.',
    'Decida também o ESCOPO do aprendizado: "org" quando vale para TODO atendimento da organização',
    '(política, tom de voz, fato do negócio — ex.: "a loja não vende aos domingos"); "agent" quando é',
    'específico do comportamento deste agente.',
    'Responda SOMENTE JSON: {"content": string, "scope": "agent" | "org"}',
  ].join('\n');
}

function parseJson<T>(text: string): T {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('saída do modelo sem JSON');
  return JSON.parse(text.slice(start, end + 1)) as T;
}


export interface FlywheelRunResult {
  runId: string;
  judged: number;
  proposals: number;
  /** Task 8.2 — outcomes de follow-up (converted/replied/exhausted/opted_out/
   *  handoff/in_flight) por pointer+version, por org tocada nesta rodada
   *  (via os turnos coletados). Fecha o loop: o flywheel passa a enxergar
   *  quais fluxos convertem, não só a higiene de memória do turno. */
  followupOutcomes: Array<{ organization_id: string; stats: FlowOutcomeStat[] }>;
  /** Turnos que não puderam ser julgados (provider sem credencial, modelo fora de
   *  enabled_models, saída sem JSON...). Não derrubam a rodada: ver o loop. */
  failed: number;
}

export async function runFlywheelOnce(
  pool: pg.Pool,
  llmCfg: LlmEdgeConfig,
  opts: { limit: number; log: Logger; registry?: ProviderRegistry },
): Promise<FlywheelRunResult> {
  const runId = crypto.randomUUID();
  const { limit, log } = opts;
  const deps = { log, ...(opts.registry !== undefined ? { registry: opts.registry } : {}) };
  const turns = await collectRecentTurns(pool, limit);
  log.info('flywheel: turnos reais coletados', { run_id: runId, turns: turns.length });
  let judged = 0;
  let proposals = 0;
  let failed = 0;

  // Cada turno traz o próprio provider+modelo, então a falha também é do turno: um
  // provider que perdeu a credencial não pode derrubar a rodada inteira — a coleta pega
  // sempre os mais recentes, e o mesmo turno ruim faria TODA rodada falhar até sair da
  // janela (o padrão "falha a cada 6h" que este módulo já teve).
  for (const turn of turns) {
    try {
      const material = await buildMaterial(pool, turn);
      const optionOrder = parseInt(turn.job_id.slice(0, 8), 16) % 2 === 0 ? 'yes_first' : 'no_first';

      const judgedCall = await runModelCall(
        pool,
        llmCfg,
        {
          tenantId: turn.organization_id,
          leadId: turn.contact_id,
          jobId: turn.job_id,
          purpose: 'flywheel_judge',
          model: turn.model,
          llmOverride: { provider: turn.provider },
          messages: [{ role: 'user', content: judgePrompt(material, optionOrder) }],
        },
        deps,
      );
      const verdict = parseJson<{ verdict: string; missing_facts?: string[] }>(judgedCall.result.text);
      const verdictValue = ['yes', 'no', 'unknown'].includes(verdict.verdict) ? verdict.verdict : 'unknown';

      const { rowCount } = await pool.query(
        `insert into flywheel_judge_verdicts
           (organization_id, dataset, trace_id, dimension, verdict, option_order, judge_family, model, provenance, run_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         on conflict (dataset, trace_id, dimension) do nothing`,
        [
          turn.organization_id,
          DATASET,
          turn.job_id,
          DIMENSION,
          verdictValue,
          optionOrder,
          familiaDoJuiz(turn),
          turn.model,
          JSON.stringify({ source: 'live_turn', job_id: turn.job_id, contact_id: turn.contact_id }),
          runId,
        ],
      );
      const inserted = (rowCount ?? 0) > 0;
      if (inserted) judged += 1;
      log.info('flywheel: veredito gravado', { job_id: turn.job_id, verdict: verdictValue, inserted });

      if (verdictValue === 'no' && inserted) {
        const distilled = await runModelCall(
          pool,
          llmCfg,
          {
            tenantId: turn.organization_id,
            leadId: turn.contact_id,
            jobId: turn.job_id,
            purpose: 'flywheel_distiller',
            model: turn.model,
            llmOverride: { provider: turn.provider },
            messages: [{ role: 'user', content: distillerPrompt(verdict.missing_facts ?? []) }],
          },
          deps,
        );
        const proposal = parseJson<{ content: string; scope?: string }>(distilled.result.text);
        const isOrg = proposal.scope?.toLowerCase().trim() === 'org';
        await pool.query(
          `insert into flywheel_distiller_proposals
             (organization_id, run_id, dataset, type, target, content, evidence)
           values ($1,$2,$3,$4,$5,$6,$7)`,
          [
            turn.organization_id,
            runId,
            DATASET,
            isOrg ? 'org_memory_entry' : 'playbook_bullet',
            isOrg ? 'org' : 'tenant',
            proposal.content,
            JSON.stringify({ trace_ids: [turn.job_id], dimension: DIMENSION, verdict_run_id: runId }),
          ],
        );
        proposals += 1;
        log.info('flywheel: proposta do distiller gravada (gate humano pendente)', { job_id: turn.job_id });
      }
    } catch (err) {
      failed += 1;
      log.warn('flywheel: turno não julgado — segue para o próximo', {
        run_id: runId,
        job_id: turn.job_id,
        provider: turn.provider,
        model: turn.model,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
      });
    }
  }
  // Task 8.2 — o sinal (followup_enrollments.outcome) já existe (Ondas 4/5);
  // aqui só agregamos por org tocada nesta rodada (via os turnos coletados
  // acima) e logamos, pra a rodada do flywheel surfacear "flow X converte a
  // N%" junto do resto. Sem tabela nova: nenhum destino de persistência
  // óbvio existe pra artefatos de rodada do flywheel (ver flywheel_judge_verdicts/
  // flywheel_distiller_proposals no baseline) — log + retorno no resultado é
  // suficiente por instrução do brief.
  const orgIds = [...new Set(turns.map((t) => t.organization_id))];
  const followupOutcomes: FlywheelRunResult['followupOutcomes'] = [];
  for (const orgId of orgIds) {
    const stats = await aggregateFollowupOutcomes(pool, orgId);
    if (stats.length === 0) continue;
    followupOutcomes.push({ organization_id: orgId, stats });
    log.info('flywheel: outcomes de follow-up por fluxo', { run_id: runId, organization_id: orgId, stats });
  }

  return { runId, judged, proposals, followupOutcomes, failed };
}

/** Loop agendado do flywheel (4B) — intervalo por knob; erro nunca derruba o worker. */
export async function runFlywheelLoop(
  pool: pg.Pool,
  llmCfg: LlmEdgeConfig,
  opts: { intervalMs: number; limit: number; log: Logger },
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    // dorme PRIMEIRO: subir o worker não deve custar LLM. A coleta já pula o turno
    // julgado (ver collectRecentTurns), então a rodada só paga por turno novo.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, opts.intervalMs);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
    if (signal.aborted) return;
    try {
      const result = await runFlywheelOnce(pool, llmCfg, { limit: opts.limit, log: opts.log });
      opts.log.info('flywheel: rodada agendada concluída', result as unknown as Record<string, unknown>);
    } catch (err) {
      opts.log.error('flywheel: rodada agendada falhou', {
        error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
      });
    }
  }
}
