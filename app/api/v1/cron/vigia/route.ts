/**
 * GET/POST /api/v1/cron/vigia — avisa um humano quando o sistema para.
 *
 * Regra e racional em `lib/vigia/vigia.ts`. Agendada a cada 5 min no `scheduler`
 * do `docker-compose.prod.yml`. Sem `ALERTA_PING_URL` ela mede e loga, mas não
 * avisa ninguém; o boot do app avisa que a variável está vazia.
 *
 * Responde 200 mesmo com problema: quem precisa saber do problema é o humano
 * (pelo ping), não o curl do scheduler. Não é mutação, então não audita.
 *
 * Auth: mesmo contrato dos demais crons (Bearer INTERNAL_CRON_SECRET|
 * INTERNAL_SECRET, fail-closed).
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { ok, fail } from "@/lib/api/wrappers";
import { cronAutorizado } from "@/lib/auth/cron-secret";
import { env } from "@/lib/env";
import { checkGatewayWhatsapp } from "@/lib/channels/sonda-gateway";
import { checkRedis, checkSupabase } from "@/lib/health/checks";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  avaliar,
  avisar,
  comNovaTentativa,
  lerAvisosRecentes,
  lerEventosParados,
  lerFilaParada,
  lerSessoesForaDoAr,
  semLancar,
  sondarHttp,
  type Leituras,
} from "@/lib/vigia/vigia";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Um restart de segundos (deploy, update.sh) não deve virar e-mail. */
const ESPERA_ANTES_DE_REPETIR_MS = 5_000;

/**
 * O domínio público só é sondado quando é https: em dev ele é localhost, e
 * localhost de dentro do contêiner seria o próprio app (falso verde).
 * Qualquer resposta abaixo de 500 conta como de pé (o esperado é 307 → login).
 */
function urlDoDominio(): string {
  return env.NEXT_PUBLIC_APP_URL.startsWith("https://") ? env.NEXT_PUBLIC_APP_URL : "";
}

async function handle(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  if (!cronAutorizado(req)) {
    return fail("forbidden", "Cron secret missing or invalid.", 403, { requestId });
  }

  const agora = new Date();
  const tentar = (m: () => Promise<Leituras["banco"]>) => comNovaTentativa(m, ESPERA_ANTES_DE_REPETIR_MS);
  const [banco, redis, gateway, worker, dominio] = await Promise.all([
    tentar(checkSupabase),
    tentar(checkRedis),
    tentar(checkGatewayWhatsapp),
    tentar(() => sondarHttp(env.WORKER_HEALTH_URL, (s) => s === 200)),
    tentar(() => sondarHttp(urlDoDominio(), (s) => s < 500)),
  ]);

  let leituras: Leituras = {
    banco,
    redis,
    gateway,
    worker,
    dominio,
    sessoes: null,
    eventosParados: null,
    filaParada: null,
    avisosRecentes: null,
  };
  if (banco.status !== "down") {
    const admin = createAdminClient();
    const [sessoes, eventosParados, filaParada, avisosRecentes] = await Promise.all([
      semLancar(() => lerSessoesForaDoAr(admin)),
      semLancar(() => lerEventosParados(admin, agora)),
      semLancar(() => lerFilaParada(admin, agora)),
      semLancar(() => lerAvisosRecentes(admin, agora)),
    ]);
    leituras = { ...leituras, sessoes, eventosParados, filaParada, avisosRecentes };
  }

  const resultado = avaliar(leituras, agora);
  const aviso = await avisar(env.ALERTA_PING_URL, resultado);

  if (!resultado.saudavel) {
    logger.warn("[vigia] problemas encontrados", { problemas: resultado.problemas, aviso, requestId });
  }
  if (aviso === "falhou" || aviso === "url_invalida") {
    logger.error("[vigia] não consegui avisar o serviço de alerta", { aviso, requestId });
  }

  return ok({ ...resultado, aviso }, { requestId });
}

export async function GET(req: NextRequest): Promise<Response> {
  return handle(req);
}

export async function POST(req: NextRequest): Promise<Response> {
  return handle(req);
}
