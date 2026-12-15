import { describe, expect, it } from "vitest";

import {
  GRUPOS,
  cssDasLarguras,
  lerTodasLarguras,
  limitarLargura,
  padroesDe,
  parseLarguras,
  serializarLarguras,
} from "@/lib/paineis/grupos";

describe("parseLarguras", () => {
  it("sem cookie devolve os padrões do grupo", () => {
    expect(parseLarguras("inbox", undefined)).toEqual({ lista: 300, contato: 320 });
    expect(parseLarguras("menu", "")).toEqual({ menu: 240 });
  });

  it("lê as larguras na ordem dos painéis", () => {
    expect(parseLarguras("inbox", "360.400")).toEqual({ lista: 360, contato: 400 });
    expect(parseLarguras("fluxo", "200.500")).toEqual({ paleta: 200, config: 500 });
  });

  it("cookie ilegível ou com contagem errada volta aos padrões", () => {
    for (const lixo of ["abc", "300", "300.", "-1.300", "300.320.1", "1e3.300", "300px.320"]) {
      expect(parseLarguras("inbox", lixo)).toEqual(padroesDe("inbox"));
    }
    expect(parseLarguras("menu", "240.240")).toEqual({ menu: 240 });
  });

  it("valores fora do limite são trazidos para dentro", () => {
    expect(parseLarguras("inbox", "10.9999")).toEqual({ lista: 240, contato: 480 });
    expect(parseLarguras("menu", "9999")).toEqual({ menu: 360 });
  });

  it("o cookie do inbox continua o mesmo de antes (a largura já salva não se perde)", () => {
    expect(GRUPOS.inbox.cookie).toBe("inbox_larguras");
    expect(GRUPOS.inbox.path).toBe("/app");
  });
});

describe("serialização e CSS", () => {
  it("ida e volta pelo cookie", () => {
    const l = { lista: 333, lateral: 444 };
    expect(parseLarguras("adminInbox", serializarLarguras("adminInbox", l))).toEqual(l);
  });

  it("limita e arredonda por painel", () => {
    expect(limitarLargura("fluxo", "config", 100)).toBe(300);
    expect(limitarLargura("inbox", "lista", 300.6)).toBe(301);
  });

  it("CSS de :root só com números limitados, um por painel", () => {
    const larguras = lerTodasLarguras((nome) => (nome === "painel_menu" ? "300" : "lixo;}body{x"));
    const css = cssDasLarguras(larguras);
    expect(css.startsWith(":root{")).toBe(true);
    expect(css).toContain("--painel-menu-menu:300px");
    expect(css).toContain("--painel-inbox-lista:300px");
    expect(css).not.toContain("lixo");
    const total = Object.values(GRUPOS).reduce((n, g) => n + Object.keys(g.paineis).length, 0);
    expect(css.match(/--painel-/g)).toHaveLength(total);
  });
});
