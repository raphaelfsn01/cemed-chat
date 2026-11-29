import { describe, expect, it } from "vitest";

import { lerExportacaoWhatsApp } from "@/lib/conversas/exportacao-whatsapp";
import { anonimizarConversa, anonimizarTexto } from "@/lib/conversas/anonimizar";
import { extrairPerguntas, montarCasosDeTeste } from "@/lib/conversas/perguntas";

/**
 * Conversas exportadas do WhatsApp ("Exportar conversa", sem mídia) viram material de
 * ajuste do agente: perguntas reais e casos de teste. Antes de qualquer uso, os dados
 * pessoais saem — na máquina da clínica, antes de o texto ir a qualquer modelo (LGPD:
 * conversa de clínica tem dado de saúde, que é dado sensível).
 *
 * Os textos abaixo são inventados, nos dois formatos que o WhatsApp exporta.
 */

const ANDROID = [
  "28/11/2026 19:56 - As mensagens e as chamadas são protegidas com a criptografia de ponta a ponta.",
  "28/11/2026 19:56 - Maria Souza: Boa tarde! Quanto custa a consulta com cardiologista?",
  "28/11/2026 19:57 - CEMED Saúde: Olá! Os valores variam conforme o procedimento.",
  "Vou passar para a equipe.",
  "28/11/2026 19:58 - Maria Souza: <Mídia oculta>",
  "28/11/2026 19:59 - Maria Souza: Meu nome é Maria Aparecida Souza, CPF 123.456.789-09, tel (22) 99876-5432",
].join("\n");

const IPHONE = [
  "[28/11/2026, 19:56:36] João Pereira: Vocês atendem Unimed?",
  "[28/11/2026, 19:57:02] CEMED Saúde: Não atendemos o convênio Unimed.",
  "[28/11/2026, 19:58:10] João Pereira: ‎<anexado: 00000012-PHOTO-2026-11-28.jpg>",
  "[28/11/2026, 19:59:00] João Pereira: meu email é joao.p@gmail.com e moro no CEP 28890-000",
].join("\n");

describe("lerExportacaoWhatsApp", () => {
  it("Android: junta linha de continuação, pula aviso do sistema e marca mídia", () => {
    const msgs = lerExportacaoWhatsApp(ANDROID);
    expect(msgs.map((m) => m.autor)).toEqual(["Maria Souza", "CEMED Saúde", "Maria Souza", "Maria Souza"]);
    expect(msgs[1]!.texto).toBe("Olá! Os valores variam conforme o procedimento.\nVou passar para a equipe.");
    expect(msgs[2]!.midia).toBe(true);
    expect(msgs[0]!.quando).toBe("2026-11-28T19:56");
  });

  it("iPhone: colchetes, segundos e anexo", () => {
    const msgs = lerExportacaoWhatsApp(IPHONE);
    expect(msgs).toHaveLength(4);
    expect(msgs[0]!.autor).toBe("João Pereira");
    expect(msgs[2]!.midia).toBe(true);
    expect(msgs[0]!.quando).toBe("2026-11-28T19:56");
  });

  it("arquivo vazio ou sem mensagens não quebra", () => {
    expect(lerExportacaoWhatsApp("")).toEqual([]);
    expect(lerExportacaoWhatsApp("texto solto sem cabeçalho")).toEqual([]);
  });
});

describe("anonimizarTexto", () => {
  it.each([
    ["CPF 123.456.789-09", "CPF [CPF]"],
    ["cpf 12345678909", "cpf [CPF]"],
    ["tel (22) 99876-5432", "tel [TELEFONE]"],
    ["+55 22 99876-5432", "[TELEFONE]"],
    ["joao.p@gmail.com", "[EMAIL]"],
    ["CEP 28890-000", "CEP [CEP]"],
    ["CNPJ 12.345.678/0001-90", "CNPJ [CNPJ]"],
    ["nasci em 12/03/1985", "nasci em [DATA]"],
    ["carteirinha 0012345678901", "carteirinha [NUMERO]"],
  ])("%s → %s", (entrada, saida) => {
    expect(anonimizarTexto(entrada, [])).toBe(saida);
  });

  it("troca nomes ditos na conversa e os nomes dos participantes", () => {
    expect(anonimizarTexto("Meu nome é Maria Aparecida Souza", [])).toBe("Meu nome é [NOME]");
    expect(anonimizarTexto("me chamo joão", [])).toBe("me chamo [NOME]");
    expect(anonimizarTexto("Oi Maria, tudo bem?", ["Maria Souza"])).toBe("Oi [NOME], tudo bem?");
  });

  it("não mexe em horário, dia/mês sem ano nem no texto da clínica", () => {
    expect(anonimizarTexto("Atendemos das 8h às 17h, dia 28/11", [])).toBe("Atendemos das 8h às 17h, dia 28/11");
    expect(anonimizarTexto("Rua Mayer, 152 — Centro", [])).toBe("Rua Mayer, 152 — Centro");
  });
});

describe("anonimizarTexto — casos da revisão de 29/11 (vazavam na 1ª versão)", () => {
  it.each([
    ["cpf 123 456 789 09", "cpf [CPF]"],
    ["123.456.789 09", "[CPF]"],
    ["RG 12.345.678-9", "RG [NUMERO]"],
    ["CEP 28.890-000", "CEP [NUMERO]"],
    ["cartão do SUS 898 0012 3456 7890", "cartão do SUS [NUMERO]"],
    ["22 99876 5432", "[TELEFONE]"],
    ["(22)998765432", "[TELEFONE]"],
    ["+55 (22) 9 9876-5432", "[TELEFONE]"],
    ["99876.5432", "[TELEFONE]"],
    ["fixo 2764-1234", "fixo [TELEFONE]"],
    ["nasci em 12 de março de 1985", "nasci em [DATA]"],
    ["nascido em 12-03-1985", "nascido em [DATA]"],
    ["12.03.1985", "[DATA]"],
    ["localização: https://maps.google.com/?q=-22.5266,-41.9447", "localização: [LINK]"],
    ["moro na Rua das Flores 123, Centro", "moro na [ENDERECO], Centro"],
  ])("%s → %s", (entrada, saida) => {
    expect(anonimizarTexto(entrada, [])).toBe(saida);
  });

  it.each([
    ["Bom dia, sou a Fernanda", "Bom dia, sou a [NOME]"],
    ["aqui é Pedro", "aqui é [NOME]"],
    ["Pedro aqui, tudo bem?", "[NOME] aqui, tudo bem?"],
    ["sou o pai do Lucas", "sou o pai do [NOME]"],
    ["sou a mãe da Júlia", "sou a mãe da [NOME]"],
    ["meu filho Lucas está com febre", "meu filho [NOME] está com febre"],
    ["falei com a Rita ontem", "falei com a [NOME] ontem"],
    ["meu nome é Maria da Conceição", "meu nome é [NOME]"],
    ["meu nome é Ana Maria Fernandes Lima Costa", "meu nome é [NOME]"],
    ["Olá Maria, sou da CEMED", "Olá [NOME], sou da CEMED"],
    ["Bom dia, Dona Conceição!", "Bom dia, [NOME]!"],
    ["att, Carla Mendes", "att, [NOME]"],
    ["me chamo joão e queria marcar", "me chamo [NOME] e queria marcar"],
  ])("%s → %s", (entrada, saida) => {
    expect(anonimizarTexto(entrada, [])).toBe(saida);
  });

  it("nome do participante casa sem acento e com acento trocado", () => {
    expect(anonimizarTexto("Joao, pode vir amanhã", ["João Pereira"])).toBe("[NOME], pode vir amanhã");
    expect(anonimizarTexto("obrigada Fernandá", ["Fernanda"])).toBe("obrigada [NOME]");
  });

  it("nomes extras (--nome: atendentes da clínica) também saem", () => {
    expect(anonimizarTexto("A Bianca vai te ajudar", [], ["Bianca"])).toBe("A [NOME] vai te ajudar");
  });

  it("não estraga o texto da clínica", () => {
    expect(anonimizarTexto("Atendemos de segunda a sexta, das 8h às 17h.", [])).toBe(
      "Atendemos de segunda a sexta, das 8h às 17h.",
    );
    expect(anonimizarTexto("Consulta com Neurologia ou Cardiologia?", [])).toBe("Consulta com Neurologia ou Cardiologia?");
    expect(anonimizarTexto("Valor: R$ 150,00", [])).toBe("Valor: R$ 150,00");
  });
});

describe("lerExportacaoWhatsApp — casos da revisão", () => {
  it("BOM no começo não some com a 1ª mensagem", () => {
    expect(lerExportacaoWhatsApp("\ufeff[28/11/2026, 19:56:36] Maria: oi")).toHaveLength(1);
  });

  it("formato de 12 horas (AM/PM), com e sem o espaço especial", () => {
    const msgs = lerExportacaoWhatsApp(
      ["28/11/26 7:56 PM - Maria: oi", "28/11/26 8:01\u202fAM - Maria: bom dia", "[28/11/26, 12:10:36 AM] Maria: madrugada"].join("\n"),
    );
    expect(msgs.map((m) => m.quando)).toEqual(["2026-11-28T19:56", "2026-11-28T08:01", "2026-11-28T00:10"]);
  });

  it("marcas de mídia, apagada e editada não viram texto do paciente", () => {
    const msgs = lerExportacaoWhatsApp(
      [
        "28/11/2026 10:00 - Maria: <Arquivo de mídia oculto>",
        "28/11/2026 10:01 - Maria: \u200eExame Maria Silva.pdf • \u200e2 páginas \u200edocumento omitido",
        "28/11/2026 10:02 - Maria: Cartão de contato omitido",
        "28/11/2026 10:03 - Maria: Mensagem apagada",
        "28/11/2026 10:04 - Maria: quero marcar <Esta mensagem foi editada>",
      ].join("\n"),
    );
    expect(msgs.slice(0, 4).map((m) => m.midia)).toEqual([true, true, true, true]);
    expect(msgs[1]!.texto).not.toContain("Maria Silva");
    expect(msgs[4]!.texto).toBe("quero marcar");
  });

  it("cabeçalho terminando em 'Nome:' sem espaço guarda a continuação", () => {
    const msgs = lerExportacaoWhatsApp(["28/11/2026 10:00 - Maria:", "texto na linha de baixo"].join("\n"));
    expect(msgs).toEqual([{ quando: "2026-11-28T10:00", autor: "Maria", texto: "texto na linha de baixo", midia: false }]);
  });
});

describe("anonimizarConversa", () => {
  it("vira papéis clínica/paciente e não sobra nenhum dado pessoal", () => {
    const conversa = anonimizarConversa(lerExportacaoWhatsApp(ANDROID), { clinica: ["CEMED Saúde"] });
    expect(conversa.map((m) => m.papel)).toEqual(["paciente", "clinica", "paciente", "paciente"]);
    const tudo = JSON.stringify(conversa);
    for (const dado of ["Maria", "Souza", "Aparecida", "123.456", "99876", "19:59"]) {
      expect(tudo).not.toContain(dado);
    }
  });

  it("conversa de grupo (mais de um participante fora da clínica) é recusada", () => {
    const grupo = [
      "28/11/2026 10:00 - Ana: oi",
      "28/11/2026 10:01 - Bruno: oi",
      "28/11/2026 10:02 - CEMED Saúde: Olá",
    ].join("\n");
    expect(() => anonimizarConversa(lerExportacaoWhatsApp(grupo), { clinica: ["CEMED Saúde"] })).toThrow(/grupo/);
  });
});

describe("perguntas e casos de teste", () => {
  const conversas = [
    anonimizarConversa(lerExportacaoWhatsApp(ANDROID), { clinica: ["CEMED Saúde"] }),
    anonimizarConversa(lerExportacaoWhatsApp(IPHONE), { clinica: ["CEMED Saúde"] }),
  ];

  it("conta as perguntas do paciente e marca o tema pelos detectores do agente", () => {
    const perguntas = extrairPerguntas(conversas);
    const preco = perguntas.find((p) => p.texto.includes("cardiologista"));
    expect(preco?.temas).toContain("preco");
    const unimed = perguntas.find((p) => p.texto.includes("Unimed"));
    expect(unimed?.temas).toContain("unimed");
    expect(perguntas.every((p) => p.vezes >= 1)).toBe(true);
  });

  it("casos de teste no formato do bench, com a 1ª mensagem do paciente e as marcas esperadas", () => {
    const casos = montarCasosDeTeste(conversas);
    expect(casos).toHaveLength(2);
    expect(casos[0]).toMatchObject({ id: "real-001", transferir: true, revisar: true });
    expect(casos[1]).toMatchObject({ id: "real-002", unimed: true });
  });
});
