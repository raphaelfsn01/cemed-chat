import { describe, expect, it } from "vitest";

import { detectarPerguntaDePreco } from "@/lib/agent-engine/guardrails/pergunta-de-preco";

/**
 * Tabela do detector de pergunta de preço (spec CEMED §4.3 / §11.1 item 4). Os casos do
 * lado "transfere" vêm das provas reais pelo WhatsApp (25/11 e 28/11) e das variações
 * comuns; os do lado "não transfere" são as perguntas vizinhas que a clínica responde.
 */
describe("detectarPerguntaDePreco", () => {
  it.each([
    "Quanto custa uma consulta com neurologista?",
    "Quanto custa uma consulta com cardiologista?",
    "Quanto custa a consulta de psiquiatria?",
    "quanto custa",
    "Quanto é a consulta?",
    "quanto fica o exame de sangue",
    "Quanto sai a consulta particular?",
    "A consulta particular é quanto?",
    "particular fica quanto",
    "Qual o valor da consulta?",
    "qual é o preço do ultrassom",
    "Quais os valores?",
    "Gostaria de saber o valor da consulta",
    "queria saber o preço",
    "Me passa a tabela de preços",
    "valor da consulta?",
    "Preço?",
    "VOCÊS PODEM ME INFORMAR O VALOR?",
    "Bom dia! Quanto vou pagar na consulta com o geriatra?",
    "Queria um orçamento para o exame",
    "Vcs cobram quanto?",
    "qto custa?",
  ])("transfere: %s", (mensagem) => {
    expect(detectarPerguntaDePreco(mensagem)).toBe(true);
  });

  it.each([
    "",
    "Bom dia",
    "Quanto tempo demora a consulta?",
    "Quanto tempo de espera?",
    "Vocês aceitam Unimed?",
    "Aceitam pix?",
    "Qual o horário de atendimento?",
    "Quero marcar uma consulta com neurologista",
    "Quero falar com um atendente",
    "Obrigado, valeu!",
    "Onde fica a clínica?",
    "Estou com dor de cabeça há 3 dias",
    // Revisão de 28/11: a 1ª versão do detector aceitava todas estas.
    "E quanto tempo demora o resultado?",
    "e quanto ao jejum, precisa?",
    "Fica quanto tempo internado?",
    "quanto é o horário",
    "Qual o valor de referência da glicose?",
    "meu exame deu valor alto, quero saber se é normal",
  ])("não transfere: %s", (mensagem) => {
    expect(detectarPerguntaDePreco(mensagem)).toBe(false);
  });
});
