/**
 * A VIGIA: quem avisa um humano quando o sistema para.
 *
 * Por que existe: em novembro de 2026 a API REST do Supabase ficou três dias
 * respondendo 503 e ninguém viu. O domínio seguia dando 307, o contêiner seguia
 * `healthy`, e os avisos da Central (`agent_inbox_items`) só existem para quem
 * abre a tela. Nada saía do servidor para avisar alguém.
 *
 * Como funciona:
 *   1. o `scheduler` chama `/api/v1/cron/vigia` a cada 5 min;
 *   2. a rota mede banco, Redis, gateway de WhatsApp, worker, domínio público, sessões de
 *      WhatsApp, a fila de eventos e a de jobs do agente, e os avisos críticos
 *      recentes da Central;
 *   3. `avaliar` (pura) transforma as leituras numa lista de problemas;
 *   4. `avisar` pinga o `ALERTA_PING_URL` (healthchecks.io ou compatível):
 *      sucesso quando está tudo bem, `/fail` com a lista quando não está.
 *
 * O ping é um "homem-morto": se a máquina, o app ou o scheduler caírem, o ping
 * para de chegar e o healthchecks.io avisa pela ausência.
 *
 * O healthchecks.io só manda e-mail na TRANSIÇÃO (de verde para vermelho). Um
 * problema que fica vermelho para sempre mascara a próxima queda: o e-mail dela
 * não sai. Por isso o que depende de um humano (aviso na Central, sessão que
 * ninguém reconectou) só conta enquanto é RECENTE — ver as janelas abaixo. A
 * infraestrutura fora do ar conta sempre: ela não pode ficar "conhecida".
 *
 * O que sai para o serviço externo: só contagens, status e minutos. Nunca nome
 * de contato, número, texto de mensagem nem nome de sessão.
 *
 * Leitura sem filtro de `organization_id`: deliberado. A vigia é da PLATAFORMA
 * (a instância inteira), lê com service role apenas contagens e status, e o que
 * produz não volta para nenhum tenant. Nenhuma linha de tenant sai daqui.
 */
import type { Check } from "@/lib/health/checks";
import type { createAdminClient } from "@/lib/supabase/admin";

/** Sessão fora de WORKING por menos que isso é oscilação, não queda. */
export const SESSAO_FORA_TOLERANCIA_MS = 10 * 60 * 1000;
/**
 * Sessão fora há mais que isso já foi avisada (o e-mail saiu na transição) e
 * para de contar, para não mascarar a próxima queda. Ex.: o número de teste do
 * gateway por QR desconectado de propósito.
 */
export const SESSAO_FORA_JANELA_MS = 24 * 60 * 60 * 1000;

/** Trabalho vencido há mais que isso sem ser pego = worker parado. O normal é segundos. */
export const FILA_PARADA_TOLERANCIA_MS = 10 * 60 * 1000;

/** Aviso crítico da Central conta como problema só enquanto é recente. */
export const AVISO_RECENTE_JANELA_MS = 60 * 60 * 1000;

/** Kinds da Central que significam "trabalho que morreu ou travou". */
export const KINDS_DE_TRABALHO_MORTO = [
  "job_dead",
  "event_dead",
  "followup_dead",
  "message_send_stuck",
] as const;

/** Teto de cada leitura do banco: o "pool travado" de 11/2026 pendurava requisições. */
export const LEITURA_TIMEOUT_MS = 5_000;

export interface SessaoForaDoAr {
  provider: string;
  status: string;
  /** `last_status_change_at` — desde quando está nesse status. */
  desde: string;
}

export interface Parado {
  quantidade: number;
  maisAntigo: string | null;
}

export interface Leituras {
  banco: Check;
  redis: Check;
  /** Gateway de WhatsApp por QR code (o número de teste). */
  gateway: Check;
  worker: Check;
  dominio: Check;
  /** null = não foi possível ler (o banco caiu no meio, por exemplo). */
  sessoes: SessaoForaDoAr[] | null;
  eventosParados: Parado | null;
  filaParada: Parado | null;
  avisosRecentes: number | null;
}

export interface Resultado {
  saudavel: boolean;
  problemas: string[];
}

function motivo(c: Check): string {
  return c.error ? ` (${c.error.slice(0, 80)})` : "";
}

function minutosDesde(iso: string, agora: Date): number {
  return Math.floor((agora.getTime() - new Date(iso).getTime()) / 60_000);
}

function haQuanto(p: Parado, agora: Date): string {
  return p.maisAntigo ? ` há ${minutosDesde(p.maisAntigo, agora)} min` : "";
}

/** Leituras → problemas. Pura: o teste exercita a regra sem banco nem rede. */
export function avaliar(l: Leituras, agora: Date): Resultado {
  const problemas: string[] = [];
  const bancoFora = l.banco.status === "down";

  if (bancoFora) problemas.push(`Banco: a API do Supabase não responde${motivo(l.banco)}.`);
  if (l.redis.status === "down") problemas.push(`Redis não responde${motivo(l.redis)}.`);
  if (l.gateway.status === "down") {
    problemas.push(`O gateway do WhatsApp por QR code não responde${motivo(l.gateway)}.`);
  }
  if (l.worker.status === "down") {
    problemas.push(`Worker do agente não responde${motivo(l.worker)}. Ninguém está respondendo os pacientes.`);
  }
  if (l.dominio.status === "down") {
    problemas.push(`O domínio público não responde${motivo(l.dominio)}. Webhook da Meta e acesso à tela podem estar fora.`);
  }

  // Com o banco fora, as leituras abaixo falham todas pela mesma causa, que já
  // foi dita acima. Repetir só aumentaria o e-mail.
  if (bancoFora) return { saudavel: false, problemas };

  if (l.sessoes === null) {
    problemas.push("Não consegui ler o status das sessões de WhatsApp.");
  } else {
    // Agrupadas por canal + status: 13 sessões abandonadas em STARTING viravam 13
    // linhas iguais no e-mail (visto na prova local de 15/12).
    const grupos = new Map<string, { provider: string; status: string; n: number; maisAntigo: string }>();
    for (const s of l.sessoes) {
      const ms = agora.getTime() - new Date(s.desde).getTime();
      if (ms < SESSAO_FORA_TOLERANCIA_MS || ms >= SESSAO_FORA_JANELA_MS) continue;
      const chave = `${s.provider}|${s.status}`;
      const g = grupos.get(chave);
      if (!g) grupos.set(chave, { provider: s.provider, status: s.status, n: 1, maisAntigo: s.desde });
      else {
        g.n += 1;
        if (s.desde < g.maisAntigo) g.maisAntigo = s.desde;
      }
    }
    for (const g of grupos.values()) {
      const min = minutosDesde(g.maisAntigo, agora);
      problemas.push(
        g.n === 1
          ? `WhatsApp (${g.provider}) fora do ar há ${min} min: ${g.status}.`
          : `WhatsApp (${g.provider}): ${g.n} sessões fora do ar em ${g.status}, a mais antiga há ${min} min.`,
      );
    }
  }

  if (l.eventosParados === null) {
    problemas.push("Não consegui ler a fila de eventos do agente.");
  } else if (l.eventosParados.quantidade > 0) {
    problemas.push(
      `Mensagens de pacientes sem processar: ${l.eventosParados.quantidade} evento(s) parado(s)` +
        `${haQuanto(l.eventosParados, agora)}. O worker pode estar fora do ar.`,
    );
  }

  if (l.filaParada === null) {
    problemas.push("Não consegui ler a fila do agente.");
  } else if (l.filaParada.quantidade > 0) {
    problemas.push(
      `Fila do agente parada: ${l.filaParada.quantidade} job(s) esperando` +
        `${haQuanto(l.filaParada, agora)}. O worker pode estar fora do ar.`,
    );
  }

  if (l.avisosRecentes === null) {
    problemas.push("Não consegui ler os avisos da Central.");
  } else if (l.avisosRecentes > 0) {
    problemas.push(
      `${l.avisosRecentes} aviso(s) crítico(s) novo(s) na Central na última hora ` +
        "(trabalho que morreu ou mensagem travada). Ver Agente de IA → Alertas.",
    );
  }

  return { saudavel: problemas.length === 0, problemas };
}

type Admin = ReturnType<typeof createAdminClient>;

function sinal(): AbortSignal {
  return AbortSignal.timeout(LEITURA_TIMEOUT_MS);
}

export async function lerSessoesForaDoAr(admin: Admin): Promise<SessaoForaDoAr[] | null> {
  const { data, error } = await admin
    .from("channel_sessions")
    .select("provider, status, last_status_change_at")
    .is("archived_at", null)
    .neq("status", "WORKING")
    .abortSignal(sinal());
  if (error || !data) return null;
  return data.map((s) => ({ provider: s.provider, status: s.status, desde: s.last_status_change_at }));
}

/**
 * Eventos de despacho do agente que ninguém pegou. Mesmo predicado do claim do
 * drain (`lib/agent-engine/edge/crm/drain.ts`), que roda DENTRO do worker: se o
 * worker cai, é aqui que o trabalho empilha. A `job_queue` fica vazia, porque
 * quem cria os jobs é o próprio drain.
 */
export async function lerEventosParados(admin: Admin, agora: Date): Promise<Parado | null> {
  const limite = new Date(agora.getTime() - FILA_PARADA_TOLERANCIA_MS).toISOString();
  const { data, count, error } = await admin
    .from("event_log")
    .select("created_at", { count: "exact" })
    .eq("event_type", "ai_agent.dispatch_requested")
    .eq("status", "pending")
    .or(`next_attempt_at.is.null,next_attempt_at.lte.${limite}`)
    .lte("created_at", limite)
    .order("created_at", { ascending: true })
    .limit(1)
    .abortSignal(sinal());
  if (error) return null;
  return { quantidade: count ?? 0, maisAntigo: data?.[0]?.created_at ?? null };
}

/** Jobs vencidos que nenhum worker pegou (`run_after = infinity`, retidos, ficam fora). */
export async function lerFilaParada(admin: Admin, agora: Date): Promise<Parado | null> {
  const limite = new Date(agora.getTime() - FILA_PARADA_TOLERANCIA_MS).toISOString();
  const { data, count, error } = await admin
    .from("job_queue")
    .select("run_after", { count: "exact" })
    .eq("status", "pending")
    .lte("run_after", limite)
    .order("run_after", { ascending: true })
    .limit(1)
    .abortSignal(sinal());
  if (error) return null;
  return { quantidade: count ?? 0, maisAntigo: data?.[0]?.run_after ?? null };
}

export async function lerAvisosRecentes(admin: Admin, agora: Date): Promise<number | null> {
  const desde = new Date(agora.getTime() - AVISO_RECENTE_JANELA_MS).toISOString();
  const { count, error } = await admin
    .from("agent_inbox_items")
    .select("id", { count: "exact", head: true })
    .eq("status", "open")
    .in("kind", [...KINDS_DE_TRABALHO_MORTO])
    .gte("created_at", desde)
    .abortSignal(sinal());
  if (error) return null;
  return count ?? 0;
}

/** Uma leitura que lança vira `null` ("não consegui ler"), nunca derruba a vigia. */
export async function semLancar<T>(f: () => Promise<T | null>): Promise<T | null> {
  try {
    return await f();
  } catch {
    return null;
  }
}

/** Mede de novo depois de uma espera quando deu `down`: um restart de segundos não vira e-mail. */
export async function comNovaTentativa(
  medir: () => Promise<Check>,
  esperaMs: number,
): Promise<Check> {
  const primeira = await medir();
  if (primeira.status !== "down") return primeira;
  await new Promise((r) => setTimeout(r, esperaMs));
  return medir();
}

/**
 * Sonda HTTP genérica (worker, domínio). `aceita` decide quais status contam
 * como de pé. Sem URL, a sonda não se aplica (`degraded`, que não é problema).
 */
export async function sondarHttp(
  url: string,
  aceita: (status: number) => boolean,
  fetcher: typeof fetch = fetch,
): Promise<Check> {
  const t0 = Date.now();
  if (!url) return { status: "degraded", latency_ms: 0, error: "not_configured" };
  try {
    const res = await fetcher(url, {
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    return aceita(res.status)
      ? { status: "ok", latency_ms: Date.now() - t0 }
      : { status: "down", latency_ms: Date.now() - t0, error: `http_${res.status}` };
  } catch (e) {
    return {
      status: "down",
      latency_ms: Date.now() - t0,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/** A URL de ping, se for válida (http/https). Uma URL mal digitada não pode derrubar nada. */
export function urlDePing(bruta: string): URL | null {
  if (!bruta.trim()) return null;
  try {
    const u = new URL(bruta.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

export type ResultadoDoAviso = "enviado" | "sem_url" | "url_invalida" | "falhou";

/**
 * Pinga o serviço de alerta. Sucesso → a URL; problema → `<url>/fail` (no
 * caminho, preservando a query) com a lista no corpo, que o healthchecks.io
 * mostra no e-mail. Nunca lança.
 */
export async function avisar(
  bruta: string,
  resultado: Resultado,
  fetcher: typeof fetch = fetch,
): Promise<ResultadoDoAviso> {
  if (!bruta.trim()) return "sem_url";
  const url = urlDePing(bruta);
  if (!url) return "url_invalida";
  if (!resultado.saudavel) url.pathname = `${url.pathname.replace(/\/+$/, "")}/fail`;
  const corpo = resultado.saudavel ? "ok" : resultado.problemas.join("\n");
  try {
    const res = await fetcher(url.toString(), {
      method: "POST",
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      body: corpo,
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    return res.ok ? "enviado" : "falhou";
  } catch {
    return "falhou";
  }
}
