/**
 * Sonda do gateway de WhatsApp por QR code (hoje o WAHA), usada pelo
 * `/api/v1/health` e pela vigia (`lib/vigia/`).
 *
 * Mora em `lib/channels/` porque nomeia o provider: fora daqui, quem pergunta
 * pela saúde do gateway não precisa saber qual ele é
 * (`docs/doctrine/restricao-de-canal.md`, invariante 1).
 */
import { env } from "@/lib/env";
import { type Check, withTimeout } from "@/lib/health/checks";

export async function checkGatewayWhatsapp(): Promise<Check> {
  const t0 = Date.now();
  try {
    const base = env.WAHA_API_BASE_URL;
    if (!base) {
      return { status: "degraded", latency_ms: 0, error: "not_configured" };
    }
    // /api/sessions valida conectividade E autenticação num tiro só. O WAHA Core não
    // expõe /api/health (daria 404 mesmo autenticado).
    const res = await withTimeout(
      fetch(`${base.replace(/\/$/, "")}/api/sessions`, {
        headers: env.WAHA_API_KEY ? { "X-Api-Key": env.WAHA_API_KEY } : {},
        cache: "no-store",
      }),
    );
    if (!res.ok) {
      return {
        status: "down",
        latency_ms: Date.now() - t0,
        error: `http_${res.status}`,
      };
    }
    return { status: "ok", latency_ms: Date.now() - t0 };
  } catch (e) {
    return {
      status: "down",
      latency_ms: Date.now() - t0,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
