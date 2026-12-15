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
import { checkRedis, checkSupabase, checkWaha } from "@/lib/health/checks";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  avaliar,
  avisar,
  lerFilaParada,
  lerJobsMortos,
  lerSessoesForaDoAr,
  semLancar,
  type Leituras,
} from "@/lib/vigia/vigia";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Uma falha isolada do banco (um 503 de um segundo) não deve virar e-mail. */
const ESPERA_ANTES_DE_REPETIR_MS = 5_000;

async function medirBanco() {
  const primeira = await checkSupabase();
  if (primeira.status !== "down") return primeira;
  await new Promise((r) => setTimeout(r, ESPERA_ANTES_DE_REPETIR_MS));
  return checkSupabase();
}

async function handle(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  if (!cronAutorizado(req)) {
    return fail("forbidden", "Cron secret missing or invalid.", 403, { requestId });
  }

  const agora = new Date();
  const [banco, redis, waha] = await Promise.all([medirBanco(), checkRedis(), checkWaha()]);

  let leituras: Leituras = { banco, redis, waha, sessoes: null, filaParada: null, jobsMortos: null };
  if (banco.status !== "down") {
    const admin = createAdminClient();
    const [sessoes, filaParada, jobsMortos] = await Promise.all([
      semLancar(() => lerSessoesForaDoAr(admin)),
      semLancar(() => lerFilaParada(admin, agora)),
      semLancar(() => lerJobsMortos(admin)),
    ]);
    leituras = { ...leituras, sessoes, filaParada, jobsMortos };
  }

  const resultado = avaliar(leituras, agora);
  const aviso = await avisar(env.ALERTA_PING_URL, resultado);

  if (!resultado.saudavel) {
    logger.warn("[vigia] problemas encontrados", { problemas: resultado.problemas, aviso, requestId });
  }
  if (aviso === "falhou") {
    logger.error("[vigia] não consegui avisar o serviço de alerta", { requestId });
  }

  return ok({ ...resultado, aviso }, { requestId });
}

export async function GET(req: NextRequest): Promise<Response> {
  return handle(req);
}

export async function POST(req: NextRequest): Promise<Response> {
  return handle(req);
}
