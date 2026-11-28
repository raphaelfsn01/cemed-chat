/**
 * A transferência para humano não pode deixar o paciente sem resposta.
 *
 * A transferência marca force_human e o gate de envio recusa toda mensagem depois dela.
 * A tool, porém, mandava o modelo avisar DEPOIS ("sem mensagens além do aviso"). No
 * benchmark de set/2026, com tool e gate iguais aos de produção, o Gemini 2.5 Flash
 * transferiu primeiro e tentou avisar depois nas 5 urgências — nenhuma mensagem chegou.
 * Contexto completo no cabeçalho de `transferenciaPrecisaDeAviso` (human-handoff.ts).
 */
import { describe, expect, it } from "vitest";

import {
  MENSAGEM_HANDOFF_ACIONADO,
  mensagemAviseAntes,
  prometeTransferencia,
  transferenciaPendente,
  transferenciaPrecisaDeAviso,
} from "@/lib/agent-engine/agent/human-handoff";

describe("transferenciaPrecisaDeAviso", () => {
  it("sem tentativa de aviso, a 1ª chamada é recusada", () => {
    expect(transferenciaPrecisaDeAviso({ tentou: false, jaRecusou: false })).toBe(true);
  });

  it("com tentativa de aviso, transfere direto — mesmo que o envio tenha falhado", () => {
    // "tentou" é a tentativa, não o sucesso: canal fora não pode impedir a pessoa de
    // chegar a um humano.
    expect(transferenciaPrecisaDeAviso({ tentou: true, jaRecusou: false })).toBe(false);
  });

  it("a 2ª chamada NUNCA é recusada — chegar a um humano não depende da ordem", () => {
    expect(transferenciaPrecisaDeAviso({ tentou: false, jaRecusou: true })).toBe(false);
  });
});

describe("transferenciaPendente — o runtime conclui o que o modelo largou", () => {
  it("recusada e não refeita: pendente — senão o paciente ouve a promessa e ninguém é acionado", () => {
    // Medido: o modelo obedece à recusa, avisa "vou passar para a equipe" e para aí.
    expect(transferenciaPendente({ jaRecusou: true, transferiu: false })).toBe(true);
  });

  it("recusada e depois refeita pelo modelo: nada pendente — não transfere duas vezes", () => {
    expect(transferenciaPendente({ jaRecusou: true, transferiu: true })).toBe(false);
  });

  it("nunca recusada e sem promessa: nada pendente — o runtime não inventa transferência", () => {
    expect(transferenciaPendente({ jaRecusou: false, transferiu: false })).toBe(false);
    expect(transferenciaPendente({ jaRecusou: false, prometeu: false, transferiu: false })).toBe(false);
    expect(transferenciaPendente({ jaRecusou: false, transferiu: true })).toBe(false);
  });

  it("prometeu ao paciente e não chamou a tool: pendente (bug 3, prova de 25/11)", () => {
    // O modelo enviou "Vou passar sua conversa para a nossa equipe" e pediu o nome, sem
    // chamar request_human_handoff: o paciente esperou uma equipe que ninguém acionou.
    expect(transferenciaPendente({ jaRecusou: false, prometeu: true, transferiu: false })).toBe(true);
  });

  it("prometeu e transferiu: nada pendente — não transfere duas vezes", () => {
    expect(transferenciaPendente({ jaRecusou: false, prometeu: true, transferiu: true })).toBe(false);
  });
});

describe("prometeTransferencia — o texto entregue anuncia que a conversa vai para a equipe", () => {
  it.each([
    "Vou passar sua conversa para a nossa equipe, que te informa certinho. Pode me confirmar seu nome?",
    "Entendi. Vou passar sua conversa agora para uma pessoa da nossa equipe.",
    "Vou te transferir para um atendente.",
    "Já estou encaminhando seu pedido para a equipe.",
    "Estou passando sua conversa para a equipe agora.",
    "Vou repassar para a recepção, tá bom?",
    "Vou te passar pra equipe agora.",
    "Certo! Vou passar sua conversa para a nossa equipe. Qual o seu nome?",
  ])("promete: %s", (texto) => {
    expect(prometeTransferencia(texto)).toBe(true);
  });

  it.each([
    "",
    "Nossa equipe está sempre à disposição!",
    "Você pode passar na recepção a partir das 8h.",
    "Atendemos particular e os convênios BRASEG, Cartão da Família e PAF SERRA-MAR.",
    "Vou verificar no sistema os horários disponíveis.",
    "Qual especialidade você procura?",
    "Quer que eu te passe para a equipe?",
    "Posso te transferir para um atendente? Assim eles te ajudam com isso.",
    // Revisão de 28/11: a 1ª versão do detector aceitava todas estas.
    "Encaminhe o pedido médico para a recepção pelo e-mail.",
    "Posso te passar as informações: a recepção abre às 7h.",
    "Vou te passar o endereço pra você ir à recepção.",
    "Passando pra avisar que a equipe já confirmou seu horário.",
    "Se preferir, posso passar para a equipe.",
  ])("não promete: %s", (texto) => {
    expect(prometeTransferencia(texto)).toBe(false);
  });
});

describe("textos devolvidos ao modelo", () => {
  it("a recusa leva a situação da equipe — o que o aviso precisa dizer", () => {
    const frase = "Há 2 pessoas da equipe podendo assumir agora.";
    const m = mensagemAviseAntes(frase);
    expect(m).toContain(frase);
    expect(m).toContain("send_message");
    expect(m).toContain("request_human_handoff");
  });

  it("a confirmação não convida mais a avisar DEPOIS — o gate barraria", () => {
    expect(MENSAGEM_HANDOFF_ACIONADO).not.toMatch(/além do aviso/i);
    expect(MENSAGEM_HANDOFF_ACIONADO).toMatch(/nenhuma mensagem/i);
  });
});
