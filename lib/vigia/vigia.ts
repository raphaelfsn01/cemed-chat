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
 *   2. `coletarLeituras` mede banco, Redis, WAHA, sessões de WhatsApp, a fila do
 *      agente e os jobs mortos ainda abertos na Central;
 *   3. `avaliar` (pura) transforma as leituras numa lista de problemas;
 *   4. `avisar` pinga o `ALERTA_PING_URL` (healthchecks.io ou compatível):
 *      sucesso quando está tudo bem, `/fail` com a lista quando não está.
 *
 * O ping é um "homem-morto": se a máquina, o app ou o scheduler caírem, o ping
 * para de chegar e o healthchecks.io avisa pela ausência. Por isso a vigia não
 * precisa (nem tenta) detectar a própria queda.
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

/** Job vencido há mais que isso sem ser pego = worker parado. O normal é segundos. */
export const FILA_PARADA_TOLERANCIA_MS = 10 * 60 * 1000;

/** Kinds da Central que significam "trabalho que morreu sem ninguém tratar". */
export const KINDS_DE_JOB_MORTO = ["job_dead", "event_dead"] as const;

export interface SessaoForaDoAr {
  provider: string;
  status: string;
  /** `last_status_change_at` — desde quando está nesse status. */
  desde: string;
}

export interface Leituras {
  banco: Check;
  redis: Check;
  waha: Check;
  /** null = não foi possível ler (o banco caiu no meio, por exemplo). */
  sessoes: SessaoForaDoAr[] | null;
  filaParada: { quantidade: number; maisAntiga: string | null } | null;
  jobsMortos: number | null;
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

/** Leituras → problemas. Pura: o teste exercita a regra sem banco nem rede. */
export function avaliar(l: Leituras, agora: Date): Resultado {
  const problemas: string[] = [];
  const bancoFora = l.banco.status === "down";

  if (bancoFora) {
    problemas.push(`Banco: a API do Supabase não responde${motivo(l.banco)}.`);
  }
  if (l.redis.status === "down") {
    problemas.push(`Redis não responde${motivo(l.redis)}.`);
  }
  if (l.waha.status === "down") {
    problemas.push(`WAHA não responde${motivo(l.waha)}.`);
  }

  // Com o banco fora, as leituras abaixo falham todas pela mesma causa, que já
  // foi dita acima. Repetir só aumentaria o e-mail.
  if (!bancoFora) {
    if (l.sessoes === null) {
      problemas.push("Não consegui ler o status das sessões de WhatsApp.");
    } else {
      for (const s of l.sessoes) {
        const min = minutosDesde(s.desde, agora);
        if (min * 60_000 >= SESSAO_FORA_TOLERANCIA_MS) {
          problemas.push(`WhatsApp (${s.provider}) fora do ar há ${min} min: ${s.status}.`);
        }
      }
    }

    if (l.filaParada === null) {
      problemas.push("Não consegui ler a fila do agente.");
    } else if (l.filaParada.quantidade > 0) {
      const min = l.filaParada.maisAntiga ? minutosDesde(l.filaParada.maisAntiga, agora) : null;
      problemas.push(
        `Fila do agente parada: ${l.filaParada.quantidade} job(s) esperando` +
          (min !== null ? ` há ${min} min` : "") +
          ". O worker pode estar fora do ar.",
      );
    }

    if (l.jobsMortos === null) {
      problemas.push("Não consegui ler os avisos da Central.");
    } else if (l.jobsMortos > 0) {
      problemas.push(
        `${l.jobsMortos} job(s) morto(s) sem resolver na Central (Agente de IA → Alertas).`,
      );
    }
  }

  return { saudavel: problemas.length === 0, problemas };
}

type Admin = ReturnType<typeof createAdminClient>;

export async function lerSessoesForaDoAr(admin: Admin): Promise<SessaoForaDoAr[] | null> {
  const { data, error } = await admin
    .from("channel_sessions")
    .select("provider, status, last_status_change_at")
    .is("archived_at", null)
    .neq("status", "WORKING");
  if (error || !data) return null;
  return data.map((s) => ({
    provider: s.provider,
    status: s.status,
    desde: s.last_status_change_at,
  }));
}

export async function lerFilaParada(
  admin: Admin,
  agora: Date,
): Promise<Leituras["filaParada"]> {
  const limite = new Date(agora.getTime() - FILA_PARADA_TOLERANCIA_MS).toISOString();
  const { data, count, error } = await admin
    .from("job_queue")
    .select("run_after", { count: "exact" })
    .eq("status", "pending")
    .lte("run_after", limite)
    .order("run_after", { ascending: true })
    .limit(1);
  if (error) return null;
  return { quantidade: count ?? 0, maisAntiga: data?.[0]?.run_after ?? null };
}

export async function lerJobsMortos(admin: Admin): Promise<number | null> {
  const { count, error } = await admin
    .from("agent_inbox_items")
    .select("id", { count: "exact", head: true })
    .eq("status", "open")
    .in("kind", [...KINDS_DE_JOB_MORTO]);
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

export type ResultadoDoAviso = "enviado" | "sem_url" | "falhou";

/**
 * Pinga o serviço de alerta. Sucesso → a URL; problema → `<url>/fail` com a lista
 * no corpo (o healthchecks.io mostra o corpo no e-mail). Nunca lança.
 */
export async function avisar(
  url: string,
  resultado: Resultado,
  fetcher: typeof fetch = fetch,
): Promise<ResultadoDoAviso> {
  if (!url) return "sem_url";
  const destino = resultado.saudavel ? url : `${url.replace(/\/+$/, "")}/fail`;
  const corpo = resultado.saudavel ? "ok" : resultado.problemas.join("\n");
  try {
    const res = await fetcher(destino, {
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
