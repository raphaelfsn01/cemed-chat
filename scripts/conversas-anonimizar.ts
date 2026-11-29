/**
 * Conversas exportadas do WhatsApp → material anonimizado para ajustar o agente.
 *
 * Rodar (na máquina da clínica, nunca com a saída dentro do repositório):
 *   pnpm exec tsx scripts/conversas-anonimizar.ts \
 *     --entrada ~/conversas-exportadas --clinica "CEMED Saúde" [--clinica "Recepção CEMED"] \
 *     [--nome "Bianca"] [--saida ~/conversas-anonimizadas]
 *
 * Entrada: os `.txt` de "Exportar conversa" > "Sem mídia" (um arquivo por conversa), ou uma
 * pasta com eles. `--clinica` é o nome com que a CLÍNICA aparece na exportação; sem ele, o
 * script lista os autores encontrados e para. `--nome` (repetível) acrescenta nomes que também
 * devem sair, como os das atendentes, que aparecem no texto mas não como autor.
 *
 * Saída:
 *   conversas/conversa-NNN.json  conversa anonimizada (papel, dia da semana, hora cheia, texto)
 *   perguntas.csv                perguntas dos pacientes, mais comuns primeiro, com o tema
 *   casos-de-teste.json          1ª mensagem de cada conversa no formato do bench, a revisar
 *   relatorio.txt                o que entrou, o que ficou de fora e por quê
 *   revisar-nomes.txt            palavras com maiúscula que sobraram no meio da frase — possíveis
 *                                nomes que a heurística deixou passar. TEM texto da conversa:
 *                                use para revisar (e rodar de novo com --nome) e apague depois.
 *
 * A saída continua sendo dado sensível (sintomas ficam no texto) — ver lib/conversas/anonimizar.ts.
 * Nada aqui chama modelo nem rede.
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { lerExportacaoWhatsApp, type MensagemExportada } from '@/lib/conversas/exportacao-whatsapp';
import { anonimizarConversa, candidatasANome, type MensagemAnonima } from '@/lib/conversas/anonimizar';
import { extrairPerguntas, montarCasosDeTeste } from '@/lib/conversas/perguntas';

function argumentos(nome: string): string[] {
  const valores: string[] = [];
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === `--${nome}` && process.argv[i + 1] !== undefined) valores.push(process.argv[i + 1]!);
  }
  return valores;
}

function expandir(p: string): string {
  return path.resolve(p.startsWith('~') ? path.join(homedir(), p.slice(1)) : p);
}

function arquivosTxt(entradas: string[]): string[] {
  return entradas.flatMap((e) => {
    const p = expandir(e);
    if (statSync(p).isDirectory()) {
      return readdirSync(p)
        .filter((f) => f.toLowerCase().endsWith('.txt'))
        .sort()
        .map((f) => path.join(p, f));
    }
    return [p];
  });
}

/** O repositório é público: a saída nunca pode cair dentro dele (nem por engano no commit). */
function dentroDoRepositorio(p: string): boolean {
  const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const rel = path.relative(repo, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function csv(campo: string): string {
  return `"${campo.replace(/"/g, '""').replace(/\n/g, ' ')}"`;
}

function main(): void {
  const entradas = argumentos('entrada');
  const clinica = argumentos('clinica');
  const nomesExtras = argumentos('nome');
  const saida = expandir(argumentos('saida')[0] ?? '~/conversas-anonimizadas');
  if (entradas.length === 0) {
    throw new Error('faltou --entrada (arquivo .txt exportado ou pasta com eles)');
  }
  if (dentroDoRepositorio(saida)) {
    throw new Error(`a saída (${saida}) está dentro do repositório; use uma pasta fora dele`);
  }

  const lidas: Array<{ arquivo: string; mensagens: MensagemExportada[] }> = arquivosTxt(entradas).map((arquivo) => ({
    arquivo,
    mensagens: lerExportacaoWhatsApp(readFileSync(arquivo, 'utf8')),
  }));

  if (clinica.length === 0) {
    const autores = new Map<string, number>();
    for (const { mensagens } of lidas) for (const m of mensagens) autores.set(m.autor, (autores.get(m.autor) ?? 0) + 1);
    const lista = [...autores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
    // Só a contagem por autor, na tela de quem roda: o nome da clínica costuma ser o mais frequente.
    process.stdout.write('Faltou --clinica. Autores mais frequentes (o da clínica costuma ser o primeiro):\n');
    for (const [autor, n] of lista) process.stdout.write(`  ${n}\t${autor}\n`);
    process.exit(2);
  }

  const conversas: MensagemAnonima[][] = [];
  const foraDoLote: string[] = [];
  for (const { arquivo, mensagens } of lidas) {
    const nome = `arquivo ${lidas.findIndex((l) => l.arquivo === arquivo) + 1}`; // nunca o nome do arquivo: traz o do contato
    if (mensagens.length === 0) {
      foraDoLote.push(`${nome}: nenhuma mensagem reconhecida (não é uma exportação do WhatsApp?)`);
      continue;
    }
    if (!mensagens.some((m) => clinica.some((c) => c.toLowerCase() === m.autor.toLowerCase()))) {
      foraDoLote.push(`${nome}: a clínica não aparece na conversa (confira o --clinica)`);
      continue;
    }
    try {
      conversas.push(anonimizarConversa(mensagens, { clinica, nomesExtras }));
    } catch (err) {
      foraDoLote.push(`${nome}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  mkdirSync(path.join(saida, 'conversas'), { recursive: true, mode: 0o700 });
  conversas.forEach((c, i) => {
    writeFileSync(path.join(saida, 'conversas', `conversa-${String(i + 1).padStart(3, '0')}.json`), JSON.stringify(c, null, 2), {
      mode: 0o600,
    });
  });

  const perguntas = extrairPerguntas(conversas);
  writeFileSync(
    path.join(saida, 'perguntas.csv'),
    ['vezes;temas;pergunta', ...perguntas.map((p) => `${p.vezes};${p.temas.join(',')};${csv(p.texto)}`)].join('\n'),
    { mode: 0o600 },
  );
  writeFileSync(path.join(saida, 'casos-de-teste.json'), JSON.stringify(montarCasosDeTeste(conversas), null, 2), {
    mode: 0o600,
  });

  const candidatas = [...candidatasANome(conversas.flatMap((c) => c.map((m) => m.texto))).entries()].sort(
    (a, b) => b[1] - a[1],
  );
  writeFileSync(
    path.join(saida, 'revisar-nomes.txt'),
    [
      'Palavras com inicial maiúscula no meio da frase. Se alguma for nome de pessoa, rode de novo',
      'com --nome "<palavra>". Este arquivo tem texto da conversa: apague depois de revisar.',
      '',
      ...candidatas.map(([palavra, n]) => `${n}\t${palavra}`),
    ].join('\n'),
    { mode: 0o600 },
  );

  const relatorio = [
    `Arquivos lidos: ${lidas.length}`,
    `Conversas anonimizadas: ${conversas.length}`,
    `Mensagens: ${conversas.reduce((n, c) => n + c.length, 0)}`,
    `Perguntas distintas: ${perguntas.length}`,
    '',
    foraDoLote.length === 0 ? 'Nenhum arquivo ficou de fora.' : 'Ficaram de fora:',
    ...foraDoLote.map((f) => `  - ${f}`),
    '',
    'A anonimização é automática e pode deixar passar um nome solto no meio da frase.',
    `Revise antes de usar: ${candidatas.length} palavra(s) com maiúscula para conferir em revisar-nomes.txt.`,
  ].join('\n');
  writeFileSync(path.join(saida, 'relatorio.txt'), `${relatorio}\n`, { mode: 0o600 });
  process.stdout.write(`${relatorio}\n\nSaída em ${saida}\n`);
}

try {
  main();
} catch (err) {
  process.stderr.write(`conversas-anonimizar: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
