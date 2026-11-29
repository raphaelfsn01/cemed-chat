import type { MensagemExportada } from './exportacao-whatsapp';

/**
 * Anonimização das conversas exportadas, ANTES de qualquer uso (LGPD: conversa de clínica
 * tem dado de saúde, que é dado sensível; o texto pode depois ir a um modelo de terceiro).
 *
 * O que sai:
 *   - nomes: dos participantes e os extras de `--nome` (sem depender de acento), e os ditos
 *     na conversa — depois de "meu nome é", "sou a", "aqui é", "meu filho", "mãe da",
 *     "falei com a", saudação ("Olá Maria"), tratamento ("Dona Conceição"), assinatura
 *     ("att, Carla") e "Pedro aqui";
 *   - CPF, CNPJ, telefone (fixo e celular, com ou sem DDD/+55), e-mail, CEP, link (inclui
 *     localização), endereço "Rua X 123", data com ano (barra, hífen, ponto ou por extenso)
 *     e todo número longo (RG, carteirinha, cartão do SUS, protocolo);
 *   - o horário exato: fica só o dia da semana e a hora cheia (dentro/fora do expediente).
 *
 * O que FICA: o assunto — inclusive sintoma, que é o que os casos de teste precisam. Por
 * isso a saída continua sendo dado sensível: fica na máquina da clínica e passa por revisão
 * humana antes de virar caso de teste.
 *
 * Heurística, não garantia: um nome solto no meio da frase, sem gatilho ("a Rita disse"),
 * passa. O script lista as palavras com inicial maiúscula que sobraram para a revisão.
 * Casos de vazamento achados na revisão de 29/11 estão em tests/unit/conversas-exportacao.test.ts.
 */

export type Papel = 'clinica' | 'paciente';

export interface MensagemAnonima {
  papel: Papel;
  /** 0 = domingo … 6 = sábado (dia do aparelho que exportou). */
  diaDaSemana: number;
  hora: number;
  texto: string;
  midia: boolean;
}

const MESES = '(?:janeiro|fevereiro|mar[cç]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)';

/** Quantos dígitos há no trecho. */
function digitos(s: string): number {
  return s.replace(/\D/g, '').length;
}

const SUBSTITUICOES: ReadonlyArray<readonly [RegExp, string | ((m: string) => string)]> = [
  [/\bhttps?:\/\/\S+|\bwww\.\S+/gi, '[LINK]'],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[EMAIL]'],
  [new RegExp(`\\b\\d{1,2}\\s+de\\s+${MESES}\\s+de\\s+\\d{4}\\b`, 'gi'), '[DATA]'],
  [/(?<!\d)\d{1,2}[/.-]\d{1,2}[/.-](?:19|20)?\d{2}(?!\d)/g, '[DATA]'],
  [/(?<!\d)\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}(?!\d)/g, '[CNPJ]'],
  [/(?<!\d)\d{3}[.\s]?\d{3}[.\s]?\d{3}[-.\s]?\d{2}(?!\d)/g, '[CPF]'],
  // Telefone: +55, DDD com ou sem parênteses, o 9 do celular solto ou junto, 4+4 dígitos.
  // As bordas impedem casar um pedaço de um número maior (cartão do SUS).
  [/(?<!\d[ .-]?)(?:\+?55[\s.]*)?(?:\(?\d{2}\)?[\s.]*)?(?:9[\s.]?)?\d{4}[\s.-]?\d{4}(?![ .-]?\d)/g, '[TELEFONE]'],
  [/(?<!\d)\d{5}-\d{3}(?!\d)/g, '[CEP]'],
  // Número longo, junto ou em grupos (RG 12.345.678-9, CEP 28.890-000, SUS 898 0012 …).
  [/(?<!\d)\d+(?:[ ./-]\d+)*(?!\d)/g, (m) => (digitos(m) >= 7 ? '[NUMERO]' : m)],
  // Endereço do paciente. O da clínica (Rua Mayer) é público e fica.
  [
    /\b(?:Rua|R\.|Avenida|Av\.?|Travessa|Tv\.|Estrada|Rodovia|Alameda|Pra[cç]a)\s+(?!Mayer\b)[^\n,]{2,40}?,?\s+(?:n[º°o.]\s*)?\d{1,5}\b/g,
    '[ENDERECO]',
  ],
];

// ── Nomes ───────────────────────────────────────────────────────────────────

/** Uma palavra com inicial maiúscula. */
const MAIUSCULA = "[A-ZÀ-Ý][a-zà-ÿ'’]+";
/** Nome completo: palavras com maiúscula, ligadas ou não por da/de/do/das/dos. */
const NOME = `${MAIUSCULA}(?:\\s+(?:(?:da|de|do|das|dos)\\s+)?${MAIUSCULA})*`;
/** O mesmo, mas a 1ª palavra pode vir minúscula ("me chamo joão"). */
const NOME_SOLTO = `(?:${MAIUSCULA}|[a-zà-ÿ]{2,})(?:\\s+(?:(?:da|de|do|das|dos)\\s+)?${MAIUSCULA})*`;

/** Palavras com maiúscula que NÃO são nome — depois de saudação ou no começo de frase. */
const NAO_SAO_NOMES = new Set(
  [
    'que', 'tudo', 'bom', 'boa', 'eu', 'você', 'voce', 'vocês', 'voces', 'sim', 'não', 'nao', 'estou', 'queria',
    'quero', 'gostaria', 'preciso', 'tenho', 'doutor', 'doutora', 'dr', 'dra', 'cemed', 'equipe', 'pessoal',
    'gente', 'obrigado', 'obrigada', 'por', 'favor', 'tudo', 'como', 'qual', 'quanto', 'quando', 'onde', 'pode',
    'poderia', 'seria', 'aqui', 'ok', 'certo', 'perfeito', 'claro', 'consulta', 'exame', 'atendemos',
    'neurologia', 'cardiologia', 'psiquiatria', 'psicologia', 'urologia', 'geriatria', 'nutrição', 'nutricao',
  ].map((p) => p.normalize('NFD').replace(/[̀-ͯ]/g, '')),
);

function semAcento(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function ehNome(trecho: string): boolean {
  const primeira = trecho.trim().split(/\s+/)[0] ?? '';
  return !NAO_SAO_NOMES.has(semAcento(primeira).replace(/[^a-z]/g, ''));
}

/** [gatilho, aceita 1ª palavra minúscula?] — o gatilho fica, o nome vira [NOME]. */
const GATILHOS: ReadonlyArray<readonly [string, boolean]> = [
  ['\\b(?:meu nome [ée]|me chamo|nome completo[:é]?)\\s+', true],
  ['\\b(?:aqui [ée](?:\\s+(?:o|a))?|sou (?:o|a)|falei com (?:o|a)?|com (?:o|a) (?:atendente|recepcionista))\\s+', false],
  [
    '\\b(?:(?:meu|minha)\\s+(?:filho|filha|marido|esposa|esposo|m[ãa]e|pai|neto|neta|irm[ãa]o?|sobrinh[oa]|av[óô]))\\s+',
    false,
  ],
  ['\\b(?:pai|m[ãa]e|respons[áa]vel|filh[oa])\\s+d[oa]\\s+', false],
  ['\\bnome d[oa] (?:paciente|colaborador[a]?|funcion[áa]ri[oa]|crian[cç]a)\\s*[:é]?\\s*', true],
  ['(?:^|(?<=[,.!?]\\s))(?:ol[áa]|oi|bom dia|boa tarde|boa noite|obrigad[oa]|prezad[oa]|querid[oa])\\s*,?\\s+', false],
  ['\\b(?:att|atenciosamente|abs|abra[cç]os)[,.]?\\s+', false],
];

/** Tratamento + nome: o tratamento sai junto ("Dona Conceição" → [NOME]). */
const TRATAMENTO = new RegExp(`\\b(?:Dona|D\\.|Sr\\.?|Sra\\.?|Srta\\.?|Seu)\\s+${NOME}`, 'g');
/** "Pedro aqui" no começo da mensagem ou da frase. */
const NOME_AQUI = new RegExp(`(^|[.!?]\\s+)(${MAIUSCULA})(?=\\s+aqui\\b)`, 'g');

function trocarNomesDitos(texto: string): string {
  let saida = texto.replace(TRATAMENTO, '[NOME]');
  for (const [gatilho, solto] of GATILHOS) {
    const re = new RegExp(`(${gatilho})(${solto ? NOME_SOLTO : NOME})`, 'gi');
    saida = saida.replace(re, (todo: string, g: string, nome: string) => {
      // 'i' deixa NOME casar minúscula: sem a opção "solto", só nome com maiúscula conta.
      if (!solto && !/^[A-ZÀ-Ý]/.test(nome)) return todo;
      if (!ehNome(nome)) return todo;
      // Nome com maiúscula só continua em palavra com maiúscula; corta o que veio minúsculo.
      const partes = nome.split(/(\s+)/);
      let fim = partes.length;
      for (let i = 2; i < partes.length; i += 2) {
        const p = partes[i]!;
        if (!/^[A-ZÀ-Ý]/.test(p) && !/^(?:da|de|do|das|dos)$/.test(p)) {
          fim = i - 1;
          break;
        }
      }
      return `${g}[NOME]${partes.slice(fim).join('')}`;
    });
  }
  return saida.replace(NOME_AQUI, (todo: string, antes: string, nome: string) => (ehNome(nome) ? `${antes}[NOME]` : todo));
}

/** Regex de uma palavra que casa com ou sem acento ("João" casa "Joao" e "JOÃO"). */
function padraoSemAcento(palavra: string): string {
  const grupos: Record<string, string> = {
    a: '[aáàâãä]', e: '[eéèêë]', i: '[iíìîï]', o: '[oóòôõö]', u: '[uúùûü]', c: '[cç]', n: '[nñ]',
  };
  return [...semAcento(palavra)].map((ch) => grupos[ch] ?? ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
}

/** Partes alfabéticas de nome com 3 letras ou mais. Autor que é telefone não rende nome. */
function partesDosNomes(nomes: readonly string[]): string[] {
  const partes = nomes
    .flatMap((n) => n.split(/[^A-Za-zÀ-ÿ'’]+/))
    .filter((p) => p.length >= 3 && !NAO_SAO_NOMES.has(semAcento(p)));
  return [...new Set(partes)];
}

export function anonimizarTexto(
  texto: string,
  nomesDosParticipantes: readonly string[],
  nomesExtras: readonly string[] = [],
): string {
  let saida = trocarNomesDitos(texto);
  for (const [re, troca] of SUBSTITUICOES) {
    saida = typeof troca === 'string' ? saida.replace(re, troca) : saida.replace(re, troca);
  }
  for (const parte of partesDosNomes([...nomesDosParticipantes, ...nomesExtras])) {
    saida = saida.replace(new RegExp(`(?<![\\wÀ-ÿ])${padraoSemAcento(parte)}(?![\\wÀ-ÿ])`, 'gi'), '[NOME]');
  }
  // Nome e sobrenome trocados um a um viram um só.
  return saida.replace(/\[NOME\](?:\s+(?:(?:da|de|do|das|dos)\s+)?\[NOME\])+/g, '[NOME]');
}

export function anonimizarConversa(
  mensagens: readonly MensagemExportada[],
  opts: { clinica: readonly string[]; nomesExtras?: readonly string[] },
): MensagemAnonima[] {
  const daClinica = new Set(opts.clinica.map((n) => n.trim().toLowerCase()));
  const pacientes = [...new Set(mensagens.map((m) => m.autor).filter((a) => !daClinica.has(a.toLowerCase())))];
  if (pacientes.length > 1) {
    throw new Error(`conversa de grupo ou com mais de um contato (${pacientes.length} participantes fora da clínica) — fica de fora`);
  }
  return mensagens.map((m) => {
    const data = new Date(`${m.quando}:00`);
    return {
      papel: daClinica.has(m.autor.toLowerCase()) ? 'clinica' : 'paciente',
      diaDaSemana: data.getDay(),
      hora: data.getHours(),
      texto: m.midia ? '[MIDIA]' : anonimizarTexto(m.texto, pacientes, opts.nomesExtras ?? []),
      midia: m.midia,
    };
  });
}

/**
 * Palavras com inicial maiúscula que sobraram no MEIO da frase (não depois de ponto) e não
 * são marcas nem palavras conhecidas — candidatas a nome que a heurística deixou passar.
 * Para a revisão humana; contém texto da conversa e fica só na máquina de quem revisa.
 */
export function candidatasANome(textos: readonly string[]): Map<string, number> {
  const contagem = new Map<string, number>();
  for (const t of textos) {
    for (const m of t.matchAll(new RegExp(`(?<![.!?]\\s|^)(?<=\\s)(${MAIUSCULA})`, 'gm'))) {
      const palavra = m[1]!;
      if (NAO_SAO_NOMES.has(semAcento(palavra))) continue;
      contagem.set(palavra, (contagem.get(palavra) ?? 0) + 1);
    }
  }
  return contagem;
}
