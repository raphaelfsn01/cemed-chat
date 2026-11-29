/**
 * Leitor do `.txt` de "Exportar conversa" do WhatsApp (sem mídia).
 *
 * Formatos, conforme o aparelho e o relógio de 24h ou 12h:
 *   Android: `28/11/2026 19:56 - Nome: texto`      `28/11/26 7:56 PM - Nome: texto`
 *   iPhone:  `[28/11/2026, 19:56:36] Nome: texto`  `[28/11/26, 7:56:36 PM] Nome: texto`
 * Linha sem cabeçalho continua a mensagem anterior (mensagem com quebra de linha). Linha
 * com cabeçalho e sem "Nome:" é aviso do sistema (criptografia, "X entrou") e é pulada.
 *
 * Puro e sem I/O: quem lê o arquivo é o script `scripts/conversas-anonimizar.ts`.
 */

export interface MensagemExportada {
  /** `AAAA-MM-DDTHH:MM`, sem fuso (o WhatsApp exporta no horário do aparelho). */
  quando: string;
  autor: string;
  /** `[MIDIA]` quando `midia` — o nome do arquivo (que pode trazer nome de pessoa) não fica. */
  texto: string;
  /** Foto, áudio, documento, contato, figurinha ou mensagem apagada: sem texto aproveitável. */
  midia: boolean;
}

const HORA = '(\\d{1,2}):(\\d{2})(?::\\d{2})?(?:\\s?([AaPp])\\.?\\s?[Mm]\\.?)?';
const ANDROID = new RegExp(`^(\\d{1,2})\\/(\\d{1,2})\\/(\\d{2,4}),? ${HORA} - (.*)$`);
const IPHONE = new RegExp(`^\\[(\\d{1,2})\\/(\\d{1,2})\\/(\\d{2,4}),? ${HORA}\\] (.*)$`);

/** Marcas que a exportação põe no lugar do conteúdo (pt-BR e inglês). */
const MIDIA =
  /^(?:<m[ií]dia oculta>|<arquivo de m[ií]dia oculto>|<media omitted>|<anexado: .*>|.*\(arquivo anexado\)|.*documento omitido|imagem ocultada|[aá]udio ocultado|figurinha omitida|v[ií]deo omitido|cart[aã]o de contato omitido|gif omitido|mensagem apagada|esta mensagem foi apagada|voc[eê] apagou esta mensagem|this message was deleted)$/i;

/** "<Esta mensagem foi editada>" no fim do texto. */
const EDITADA = /\s*<(?:esta |a )?mensagem (?:foi )?editada>\s*$/i;

/** Avisos do sistema que têm ": " no meio e passariam por autor. */
const AVISO_DO_SISTEMA = /criptografia|mensagens tempor[aá]rias|c[oó]digo de seguran[cç]a|alterou|adicionou|removeu|saiu|entrou|criou o grupo/i;

/** BOM, marcas de direção (U+200E/F, U+202A-E) e o espaço fino do iPhone antes de AM/PM. */
function limpar(linha: string): string {
  return linha
    .replace(/^﻿/, '')
    .replace(/[‎‏‪-‮]/g, '')
    .replace(/[  ]/g, ' ')
    .replace(/\r$/, '');
}

function iso(d: string, m: string, a: string, h: string, min: string, ampm: string | undefined): string {
  const ano = a.length === 2 ? `20${a}` : a;
  let hora = Number(h);
  if (ampm !== undefined) {
    const pm = ampm.toLowerCase() === 'p';
    if (hora === 12) hora = pm ? 12 : 0;
    else if (pm) hora += 12;
  }
  return `${ano}-${m.padStart(2, '0')}-${d.padStart(2, '0')}T${String(hora).padStart(2, '0')}:${min}`;
}

export function lerExportacaoWhatsApp(conteudo: string): MensagemExportada[] {
  const mensagens: MensagemExportada[] = [];
  let atual: MensagemExportada | null = null;

  const fechar = (): void => {
    if (atual === null) return;
    atual.texto = atual.texto.replace(EDITADA, '').trim();
    atual.midia = MIDIA.test(atual.texto);
    if (atual.midia) atual.texto = '[MIDIA]';
    atual = null;
  };

  for (const bruta of conteudo.split('\n')) {
    const linha = limpar(bruta);
    const cab = ANDROID.exec(linha) ?? IPHONE.exec(linha);
    if (cab === null) {
      // Continuação de mensagem com quebra de linha (ou lixo antes da 1ª mensagem).
      if (atual !== null && linha.trim() !== '') {
        const msg: MensagemExportada = atual;
        msg.texto = msg.texto === '' ? linha : `${msg.texto}\n${linha}`;
      }
      continue;
    }
    fechar();
    const [, d, m, a, h, min, ampm, resto] = cab;
    // "Nome: texto" ou "Nome:" no fim da linha (o texto vem na linha de baixo).
    const fimDoNome = resto!.endsWith(':') ? resto!.length - 1 : resto!.indexOf(': ');
    const autor = fimDoNome > 0 ? resto!.slice(0, fimDoNome).trim() : '';
    if (autor === '' || autor.length > 60 || AVISO_DO_SISTEMA.test(autor)) continue; // aviso do sistema
    const novo: MensagemExportada = {
      quando: iso(d!, m!, a!, h!, min!, ampm),
      autor,
      texto: resto!.slice(fimDoNome + 1).replace(/^ /, ''),
      midia: false,
    };
    mensagens.push(novo);
    atual = novo;
  }
  fechar();
  return mensagens;
}
