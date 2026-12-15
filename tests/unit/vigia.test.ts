/**
 * A REGRA da vigia (lib/vigia/vigia.ts): o que conta como "sistema parado" e o
 * que é enviado ao serviço de alerta.
 *
 * Cada caso protege contra um defeito concreto:
 *   - tudo bem → ping de sucesso (sem ele, o healthchecks.io dispararia alerta
 *     de ausência a cada 15 min, e alerta que toca sempre é alerta ignorado);
 *   - banco fora → um problema só, sem repetir "não consegui ler" três vezes;
 *   - sessão oscilando (< 10 min fora) não alerta; parada há 10 min alerta;
 *   - fila parada e jobs mortos viram linhas legíveis;
 *   - o corpo do ping não leva nada além de contagem, status e minutos.
 */
import { describe, expect, it, vi } from "vitest";

import { avaliar, avisar, type Leituras } from "@/lib/vigia/vigia";

const AGORA = new Date("2026-12-15T15:00:00Z");
const OK = { status: "ok" as const, latency_ms: 10 };

function leituras(parcial: Partial<Leituras> = {}): Leituras {
  return {
    banco: OK,
    redis: OK,
    waha: OK,
    sessoes: [],
    filaParada: { quantidade: 0, maisAntiga: null },
    jobsMortos: 0,
    ...parcial,
  };
}

function minutosAtras(min: number): string {
  return new Date(AGORA.getTime() - min * 60_000).toISOString();
}

describe("avaliar", () => {
  it("tudo bem → saudável, sem problemas", () => {
    expect(avaliar(leituras(), AGORA)).toEqual({ saudavel: true, problemas: [] });
  });

  it("WAHA não configurado (degraded) não é problema: instalação só com Meta", () => {
    const r = avaliar(leituras({ waha: { status: "degraded", latency_ms: 0, error: "not_configured" } }), AGORA);
    expect(r.saudavel).toBe(true);
  });

  it("banco fora → um problema só, mesmo com as leituras do banco nulas", () => {
    const r = avaliar(
      leituras({
        banco: { status: "down", latency_ms: 3000, error: "http_503" },
        sessoes: null,
        filaParada: null,
        jobsMortos: null,
      }),
      AGORA,
    );
    expect(r.saudavel).toBe(false);
    expect(r.problemas).toEqual(["Banco: a API do Supabase não responde (http_503)."]);
  });

  it("Redis e WAHA fora entram cada um na lista", () => {
    const r = avaliar(
      leituras({
        redis: { status: "down", latency_ms: 1, error: "timeout after 3000ms" },
        waha: { status: "down", latency_ms: 1, error: "http_401" },
      }),
      AGORA,
    );
    expect(r.problemas).toEqual([
      "Redis não responde (timeout after 3000ms).",
      "WAHA não responde (http_401).",
    ]);
  });

  it("sessão fora há menos de 10 min é oscilação; há 10 min ou mais é queda", () => {
    const r = avaliar(
      leituras({
        sessoes: [
          { provider: "waha", status: "STARTING", desde: minutosAtras(9) },
          { provider: "waha", status: "SCAN_QR_CODE", desde: minutosAtras(42) },
        ],
      }),
      AGORA,
    );
    expect(r.problemas).toEqual(["WhatsApp (waha) fora do ar há 42 min: SCAN_QR_CODE."]);
  });

  it("fila parada e jobs mortos viram linhas legíveis", () => {
    const r = avaliar(
      leituras({ filaParada: { quantidade: 3, maisAntiga: minutosAtras(25) }, jobsMortos: 2 }),
      AGORA,
    );
    expect(r.problemas).toEqual([
      "Fila do agente parada: 3 job(s) esperando há 25 min. O worker pode estar fora do ar.",
      "2 job(s) morto(s) sem resolver na Central (Agente de IA → Alertas).",
    ]);
  });

  it("banco de pé mas leitura falhou → diz que não conseguiu ler (não finge que está tudo bem)", () => {
    const r = avaliar(leituras({ sessoes: null, filaParada: null, jobsMortos: null }), AGORA);
    expect(r.saudavel).toBe(false);
    expect(r.problemas).toHaveLength(3);
  });
});

describe("avisar", () => {
  function fetcherQueResponde(okStatus = true) {
    return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response("OK", { status: okStatus ? 200 : 500 }),
    );
  }

  it("sem URL não chama ninguém", async () => {
    const f = fetcherQueResponde();
    expect(await avisar("", { saudavel: false, problemas: ["x"] }, f as unknown as typeof fetch)).toBe("sem_url");
    expect(f).not.toHaveBeenCalled();
  });

  it("saudável → pinga a própria URL", async () => {
    const f = fetcherQueResponde();
    const r = await avisar("https://hc-ping.com/abc", { saudavel: true, problemas: [] }, f as unknown as typeof fetch);
    expect(r).toBe("enviado");
    expect(f.mock.calls[0]![0]).toBe("https://hc-ping.com/abc");
  });

  it("com problema → pinga /fail com a lista no corpo (e tolera barra final na URL)", async () => {
    const f = fetcherQueResponde();
    await avisar(
      "https://hc-ping.com/abc/",
      { saudavel: false, problemas: ["Redis não responde.", "WAHA não responde."] },
      f as unknown as typeof fetch,
    );
    expect(f.mock.calls[0]![0]).toBe("https://hc-ping.com/abc/fail");
    expect(f.mock.calls[0]![1]!.body).toBe("Redis não responde.\nWAHA não responde.");
  });

  it("serviço fora ou erro de rede → 'falhou', nunca lança", async () => {
    expect(await avisar("https://x/y", { saudavel: true, problemas: [] }, fetcherQueResponde(false) as unknown as typeof fetch)).toBe("falhou");
    const quebra = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    expect(await avisar("https://x/y", { saudavel: true, problemas: [] }, quebra as unknown as typeof fetch)).toBe("falhou");
  });
});
