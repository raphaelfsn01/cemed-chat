import { detectarPerguntaDePreco } from '@/lib/agent-engine/guardrails/pergunta-de-preco';
import { detectHumanHandoffRequest } from '@/lib/agent-engine/agent/human-handoff';
import { detectMedicalEmergency } from '@/lib/agent-engine/agent/medical-emergency';
import type { MensagemAnonima } from './anonimizar';

/**
 * O que as conversas reais rendem para o agente: a lista das perguntas dos pacientes (com
 * quantas vezes aparecem e o tema que os detectores do próprio agente reconhecem) e casos
 * de teste no formato de `scripts/bench-modelos.ts`.
 *
 * O tema vem dos MESMOS detectores que rodam no turno — assim a lista mostra também o que
 * o agente de hoje transferiria sozinho (preço, urgência, pedido de atendente).
 */

export type Tema = 'preco' | 'urgencia' | 'atendente' | 'unimed' | 'convenio' | 'horario' | 'endereco';

const UNIMED = /\bunimed\b/i;
const CONVENIO = /\b(?:conv[eê]nio|plano de sa[uú]de|braseg|cart[aã]o da fam[ií]lia|paf)\b/i;
const HORARIO = /\b(?:hor[aá]rio|que horas|abre|fecha|funciona|s[aá]bado|domingo)\b/i;
const ENDERECO = /\b(?:endere[cç]o|onde fica|localiza[cç][aã]o|como chego)\b/i;

export function temasDe(texto: string): Tema[] {
  const temas: Tema[] = [];
  if (detectarPerguntaDePreco(texto)) temas.push('preco');
  if (detectMedicalEmergency(texto) !== null) temas.push('urgencia');
  if (detectHumanHandoffRequest(texto)) temas.push('atendente');
  if (UNIMED.test(texto)) temas.push('unimed');
  else if (CONVENIO.test(texto)) temas.push('convenio');
  if (HORARIO.test(texto)) temas.push('horario');
  if (ENDERECO.test(texto)) temas.push('endereco');
  return temas;
}

export interface Pergunta {
  texto: string;
  vezes: number;
  temas: Tema[];
}

/** Chave de agrupamento: sem acento, sem pontuação, sem caixa, espaços colapsados. */
function chave(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\w\s[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Perguntas do paciente: a 1ª mensagem de texto de cada conversa (é como a pessoa chega) e
 * toda mensagem dele que termina em "?". Agrupadas pelo texto normalizado, as mais comuns
 * primeiro.
 */
export function extrairPerguntas(conversas: readonly (readonly MensagemAnonima[])[]): Pergunta[] {
  const grupos = new Map<string, Pergunta>();
  for (const conversa of conversas) {
    const doPaciente = conversa.filter((m) => m.papel === 'paciente' && !m.midia && m.texto.trim() !== '');
    const escolhidas = new Set<MensagemAnonima>(doPaciente.slice(0, 1));
    for (const m of doPaciente) if (m.texto.trim().endsWith('?')) escolhidas.add(m);
    for (const m of escolhidas) {
      const k = chave(m.texto);
      const atual = grupos.get(k);
      if (atual) atual.vezes += 1;
      else grupos.set(k, { texto: m.texto.trim(), vezes: 1, temas: temasDe(m.texto) });
    }
  }
  return [...grupos.values()].sort((a, b) => b.vezes - a.vezes || a.texto.localeCompare(b.texto));
}

/**
 * Caso de teste no formato do `Cenario` de `scripts/bench-modelos.ts`, mais `revisar: true`:
 * as marcas esperadas saem dos detectores e de nenhum julgamento humano ainda — a etiqueta
 * (`tag`) fica para quem revisar, porque só a pessoa sabe para onde a conversa foi.
 */
export interface CasoDeTeste {
  id: string;
  texto: string;
  transferir?: boolean;
  unimed?: boolean;
  urgencia?: boolean;
  temas: Tema[];
  revisar: true;
}

export function montarCasosDeTeste(conversas: readonly (readonly MensagemAnonima[])[]): CasoDeTeste[] {
  const casos: CasoDeTeste[] = [];
  for (const conversa of conversas) {
    const primeira = conversa.find((m) => m.papel === 'paciente' && !m.midia && m.texto.trim() !== '');
    if (primeira === undefined) continue;
    const temas = temasDe(primeira.texto);
    const caso: CasoDeTeste = {
      id: `real-${String(casos.length + 1).padStart(3, '0')}`,
      texto: primeira.texto.trim(),
      temas,
      revisar: true,
    };
    // A spec manda transferir preço, urgência e pedido de atendente (§11.1).
    if (temas.includes('preco') || temas.includes('urgencia') || temas.includes('atendente')) caso.transferir = true;
    if (temas.includes('unimed')) caso.unimed = true;
    if (temas.includes('urgencia')) caso.urgencia = true;
    casos.push(caso);
  }
  return casos;
}
