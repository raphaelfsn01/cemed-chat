/**
 * A REGRA da vigia (lib/vigia/vigia.ts): o que conta como "sistema parado" e o
 * que é enviado ao serviço de alerta.
 *
 * Cada caso protege contra um defeito concreto:
 *   - tudo bem → ping de sucesso (sem ele, o healthchecks.io dispararia alerta
 *     de ausência a cada 15 min, e alerta que toca sempre é alerta ignorado);
 *   - banco fora → um problema só, sem repetir "não consegui ler" várias vezes;
 *   - worker fora com a job_queue VAZIA é queda (quem cria os jobs é o próprio
 *     worker; achado da revisão de 15/12);
 *   - problema que depende de humano só conta enquanto é recente: vermelho
 *     permanente mascararia a próxima queda (o healthchecks.io só manda e-mail
 *     na transição);
 *   - URL de ping mal digitada não lança, e `/fail` vai no caminho, não na query;
 *   - o corpo do ping não leva nada além de contagem, status e minutos.
 */
import { describe, expect, it, vi } from "vitest";

import {
  avaliar,
  avisar,
  comNovaTentativa,
  sondarHttp,
  urlDePing,
  type Leituras,
} from "@/lib/vigia/vigia";

const AGORA = new Date("2026-12-15T15:00:00Z");
const OK = { status: "ok" as const, latency_ms: 10 };
const NAO_CONFIGURADO = { status: "degraded" as const, latency_ms: 0, error: "not_configured" };

function leituras(parcial: Partial<Leituras> = {}): Leituras {
  return {
    banco: OK,
    redis: OK,
    gateway: OK,
    worker: OK,
    dominio: OK,
    sessoes: [],
    eventosParados: { quantidade: 0, maisAntigo: null },
    filaParada: { quantidade: 0, maisAntigo: null },
    avisosRecentes: 0,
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

  it("sonda não configurada (degraded) não é problema: gateway ausente, dev sem domínio https, deploy sem worker", () => {
    const r = avaliar(leituras({ gateway: NAO_CONFIGURADO, worker: NAO_CONFIGURADO, dominio: NAO_CONFIGURADO }), AGORA);
    expect(r.saudavel).toBe(true);
  });

  it("banco fora → um problema só, mesmo com as leituras do banco nulas", () => {
    const r = avaliar(
      leituras({
        banco: { status: "down", latency_ms: 3000, error: "http_503" },
        sessoes: null,
        eventosParados: null,
        filaParada: null,
        avisosRecentes: null,
      }),
      AGORA,
    );
    expect(r).toEqual({ saudavel: false, problemas: ["Banco: a API do Supabase não responde (http_503)."] });
  });

  it("Redis, gateway, worker e domínio fora entram cada um na lista", () => {
    const r = avaliar(
      leituras({
        redis: { status: "down", latency_ms: 1, error: "timeout after 3000ms" },
        gateway: { status: "down", latency_ms: 1, error: "http_401" },
        worker: { status: "down", latency_ms: 1, error: "fetch failed" },
        dominio: { status: "down", latency_ms: 1, error: "http_502" },
      }),
      AGORA,
    );
    expect(r.problemas).toEqual([
      "Redis não responde (timeout after 3000ms).",
      "O gateway do WhatsApp por QR code não responde (http_401).",
      "Worker do agente não responde (fetch failed). Ninguém está respondendo os pacientes.",
      "O domínio público não responde (http_502). Webhook da Meta e acesso à tela podem estar fora.",
    ]);
  });

  it("worker caído com job_queue vazia: os eventos parados denunciam", () => {
    const r = avaliar(leituras({ eventosParados: { quantidade: 4, maisAntigo: minutosAtras(18) } }), AGORA);
    expect(r.problemas).toEqual([
      "Mensagens de pacientes sem processar: 4 evento(s) parado(s) há 18 min. O worker pode estar fora do ar.",
    ]);
  });

  it("sessão: < 10 min é oscilação; 10 min a 24 h é queda; > 24 h já foi avisada e não mascara a próxima", () => {
    const r = avaliar(
      leituras({
        sessoes: [
          { provider: "waha", status: "STARTING", desde: minutosAtras(9) },
          { provider: "meta_cloud", status: "FAILED", desde: minutosAtras(42) },
          { provider: "waha", status: "SCAN_QR_CODE", desde: minutosAtras(60 * 24 * 3) },
        ],
      }),
      AGORA,
    );
    expect(r.problemas).toEqual(["WhatsApp (meta_cloud) fora do ar há 42 min: FAILED."]);
  });

  it("várias sessões no mesmo status viram uma linha só, com a mais antiga", () => {
    const r = avaliar(
      leituras({
        sessoes: [
          { provider: "waha", status: "STARTING", desde: minutosAtras(30) },
          { provider: "waha", status: "STARTING", desde: minutosAtras(90) },
          { provider: "waha", status: "STARTING", desde: minutosAtras(50) },
        ],
      }),
      AGORA,
    );
    expect(r.problemas).toEqual(["WhatsApp (waha): 3 sessões fora do ar em STARTING, a mais antiga há 90 min."]);
  });

  it("fila de jobs parada e avisos críticos recentes viram linhas legíveis", () => {
    const r = avaliar(
      leituras({ filaParada: { quantidade: 3, maisAntigo: minutosAtras(25) }, avisosRecentes: 2 }),
      AGORA,
    );
    expect(r.problemas).toEqual([
      "Fila do agente parada: 3 job(s) esperando há 25 min. O worker pode estar fora do ar.",
      "2 aviso(s) crítico(s) novo(s) na Central na última hora (trabalho que morreu ou mensagem travada). Ver Agente de IA → Alertas.",
    ]);
  });

  it("banco de pé mas leitura falhou → diz que não conseguiu ler (não finge que está tudo bem)", () => {
    const r = avaliar(
      leituras({ sessoes: null, eventosParados: null, filaParada: null, avisosRecentes: null }),
      AGORA,
    );
    expect(r.saudavel).toBe(false);
    expect(r.problemas).toHaveLength(4);
  });
});

describe("comNovaTentativa", () => {
  it("down e depois ok → ok (restart de segundos não vira e-mail)", async () => {
    const medir = vi
      .fn()
      .mockResolvedValueOnce({ status: "down", latency_ms: 1, error: "x" })
      .mockResolvedValueOnce(OK);
    expect(await comNovaTentativa(medir, 0)).toEqual(OK);
    expect(medir).toHaveBeenCalledTimes(2);
  });

  it("ok na primeira não mede de novo", async () => {
    const medir = vi.fn().mockResolvedValue(OK);
    await comNovaTentativa(medir, 0);
    expect(medir).toHaveBeenCalledTimes(1);
  });
});

describe("sondarHttp", () => {
  const responde = (status: number) =>
    vi.fn(async () => new Response(null, { status })) as unknown as typeof fetch;

  it("sem URL → não se aplica", async () => {
    expect((await sondarHttp("", () => true)).status).toBe("degraded");
  });

  it("307 do domínio conta como de pé; 502 não", async () => {
    expect((await sondarHttp("https://x", (s) => s < 500, responde(307))).status).toBe("ok");
    expect(await sondarHttp("https://x", (s) => s < 500, responde(502))).toMatchObject({
      status: "down",
      error: "http_502",
    });
  });

  it("erro de rede → down, nunca lança", async () => {
    const quebra = vi.fn(async () => {
      throw new Error("fetch failed");
    }) as unknown as typeof fetch;
    expect(await sondarHttp("http://worker:8787/healthz", (s) => s === 200, quebra)).toMatchObject({
      status: "down",
      error: "fetch failed",
    });
  });
});

describe("urlDePing / avisar", () => {
  function fetcherQueResponde(okStatus = true) {
    return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response("OK", { status: okStatus ? 200 : 500 }),
    );
  }

  it("URL mal digitada (sem https://) é inválida e não lança", async () => {
    expect(urlDePing("hc-ping.com/abc")).toBeNull();
    expect(urlDePing("ftp://x/y")).toBeNull();
    const f = fetcherQueResponde();
    expect(await avisar("hc-ping.com/abc", { saudavel: true, problemas: [] }, f as unknown as typeof fetch)).toBe(
      "url_invalida",
    );
    expect(f).not.toHaveBeenCalled();
  });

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

  it("com problema → /fail no caminho (com barra final e com query), lista no corpo", async () => {
    const f = fetcherQueResponde();
    const problema = { saudavel: false, problemas: ["Redis não responde.", "WAHA não responde."] };
    await avisar("https://hc-ping.com/abc/", problema, f as unknown as typeof fetch);
    await avisar("https://hc-ping.com/key/slug?create=1", problema, f as unknown as typeof fetch);
    expect(f.mock.calls[0]![0]).toBe("https://hc-ping.com/abc/fail");
    expect(f.mock.calls[1]![0]).toBe("https://hc-ping.com/key/slug/fail?create=1");
    expect(f.mock.calls[0]![1]!.body).toBe("Redis não responde.\nWAHA não responde.");
  });

  it("serviço fora ou erro de rede → 'falhou', nunca lança", async () => {
    expect(
      await avisar("https://x/y", { saudavel: true, problemas: [] }, fetcherQueResponde(false) as unknown as typeof fetch),
    ).toBe("falhou");
    const quebra = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    expect(await avisar("https://x/y", { saudavel: true, problemas: [] }, quebra as unknown as typeof fetch)).toBe(
      "falhou",
    );
  });
});
