/**
 * Detector DETERMINÍSTICO de pergunta de preço na mensagem do PACIENTE (spec CEMED §4.3 e
 * §11.1 item 4: a clínica nunca informa preço e transfere SEMPRE quem pergunta).
 *
 * Por que antes do modelo, e não no prompt: em 28/11/2026 a pergunta "Quanto custa uma
 * consulta com neurologista?" passou pelo modelo, teve dois envios barrados (o
 * `mass_identical` pegou a resposta-modelo da spec, idêntica para todo paciente) e a
 * transferência saiu com um motivo inventado a partir de contexto de dias antes. Com o
 * detector, o código manda o aviso fixo e transfere — sem modelo, sem veto, sem motivo
 * livre. Decisão do Raphael (28/11).
 *
 * Calibrado para o lado da transferência: o custo de transferir a mais é baixo (spec §11.1,
 * "na dúvida, transfere"); o de deixar a pergunta de preço com o modelo é o caso acima.
 * O que NÃO é pergunta de preço (horário, convênio, forma de pagamento, "quanto tempo")
 * fica de fora — tabela em tests/unit/pergunta-de-preco.test.ts.
 */

/** Minúsculas, sem acento, espaços colapsados. */
function normalizar(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Os substantivos de preço. `\b` impede "valoriza", "custódia". */
const TERMO_DE_PRECO = '(?:valor|valores|preco|precos|custo|custos|orcamento|orcamentos)';

/** "quanto custa", "quanto fica a consulta", "quanto é o exame". */
const QUANTO_CUSTA = new RegExp(
  '\\bquanto\\s+(?:custa|custam|custaria|custariam|sai|sairia|saem|fica|ficaria|ficam|e|eh|seria|' +
    'cobra|cobram|cobraria|esta|ta|vou pagar|vai custar|vai sair|vai ficar|pago|devo pagar)\\b',
);

/** "a consulta é quanto?", "particular fica quanto?". */
const E_QUANTO = /\b(?:e|eh|fica|ficaria|sai|sairia|custa|seria|esta|ta)\s+quanto\b/;

/** Um termo de preço só conta numa pergunta: "?" ou um verbo de pedir a informação. */
const TERMO = new RegExp(`\\b${TERMO_DE_PRECO}\\b`);
const CONTEXTO_DE_PERGUNTA =
  /\?|\b(?:qual|quais|quanto|saber|informar|informa|informe|passar|passa|passe|gostaria|queria|quero|me diz|diga|tabela|consultar|ver)\b/;

export function detectarPerguntaDePreco(mensagem: string): boolean {
  const texto = normalizar(mensagem);
  if (texto === '') return false;
  if (QUANTO_CUSTA.test(texto) || E_QUANTO.test(texto)) return true;
  return TERMO.test(texto) && CONTEXTO_DE_PERGUNTA.test(texto);
}

/**
 * Aviso fixo ao paciente antes da transferência por preço — a fala da spec §4.3, sem o
 * pedido de nome (depois da transferência quem continua é a equipe).
 */
export const AVISO_DE_TRANSFERENCIA_POR_PRECO =
  'Os valores variam conforme o procedimento e a forma de atendimento. Vou passar sua conversa ' +
  'para a nossa equipe, que te informa certinho.';

/** Motivo gravado na transferência (vocabulário aberto de `last_handoff_reason`). */
export const MOTIVO_HANDOFF_PRECO = 'price_question';
