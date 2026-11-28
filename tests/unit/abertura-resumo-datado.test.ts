import { describe, expect, it } from "vitest";

import {
  AVISO_RESUMO_E_HISTORICO,
  CHECKPOINT_INSTRUCTION,
  ritualBlocks,
  type LeadCheckpointRow,
} from "@/lib/agent-engine/agent/inbound-turn";

/**
 * O resumo antigo chega ao modelo DATADO e marcado como histórico.
 *
 * Caso real (28/11/2026): o paciente de teste perguntou o preço e o agente transferiu com o
 * motivo "também houve sinal de urgência médica anterior" — a dor no peito era a prova de
 * emergência de 15/11. O resumo é por contato, acumula todos os atendimentos e entrava no
 * prompt sem data nem aviso, como se fosse a situação de hoje. "Devolver ao automático"
 * grava um checkpoint novo com o resumo acumulado, então a data do checkpoint sozinha não
 * bastaria: o aviso vale para todo resumo. Decisão do Raphael: rotular, não descartar.
 */
const anterior = (createdAt: string): LeadCheckpointRow => ({
  id: "cp",
  seq: "3",
  organization_id: "org",
  contact_id: "contato",
  job_id: null,
  created_at: new Date(createdAt),
  commitments: [],
  objections: [],
  next_action: null,
  rolling_summary: "15/11: paciente relatou dor no peito; orientado a ligar 192.",
});

const contexto = { contato: {}, mensagens: [] } as never;

describe("ritualBlocks — resumo datado e marcado como histórico", () => {
  it("leva a data (fuso de Brasília) do último registro e o aviso", () => {
    // 01:30 UTC de 16/11 = 22:30 de 15/11 em Brasília: a data é a de lá.
    const texto = ritualBlocks(anterior("2026-11-16T01:30:00Z"), null, contexto, "—").join("\n");
    expect(texto).toContain("## Resumo acumulado do contato (histórico, último registro em 15/11)");
    expect(texto).toContain(AVISO_RESUMO_E_HISTORICO);
    expect(texto).toContain("15/11: paciente relatou dor no peito");
    expect(texto).toContain("## Checkpoint anterior (de 15/11)");
  });

  it("sem checkpoint: primeiro turno, sem aviso", () => {
    const texto = ritualBlocks(null, null, contexto, "—").join("\n");
    expect(texto).toContain("primeiro turno — sem checkpoint anterior");
    expect(texto).not.toContain(AVISO_RESUMO_E_HISTORICO);
  });

  it("o aviso diz que sintoma e urgência só valem se estiverem nas mensagens recentes", () => {
    expect(AVISO_RESUMO_E_HISTORICO).toMatch(/urg[eê]ncia/i);
    expect(AVISO_RESUMO_E_HISTORICO).toMatch(/mensagens/i);
  });

  it("o fechamento NÃO pede para datar os fatos do resumo — o modelo inventaria a data", () => {
    // Regressão do #67, medida em produção em 28/11: com "ponha a data DD/MM ao lado de
    // sintoma, urgência e pedido", o fechamento carimbou com o dia de HOJE os fatos antigos
    // que vieram do resumo sem data — "dor no peito e falta de ar (28/11)", que era de 15/11.
    // A data confiável é a do sistema, no cabeçalho do bloco (ritualBlocks).
    expect(CHECKPOINT_INSTRUCTION).not.toContain("DD/MM");
    expect(CHECKPOINT_INSTRUCTION).not.toMatch(/ponha a data/i);
    expect(CHECKPOINT_INSTRUCTION).toContain("não descreva como atual");
  });
});
