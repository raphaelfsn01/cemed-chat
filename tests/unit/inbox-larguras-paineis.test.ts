import { describe, expect, it } from "vitest";

import {
  LARGURAS_PADRAO,
  limitarLargura,
  parseLarguras,
  serializarLarguras,
} from "@/lib/inbox/larguras-paineis";

describe("parseLarguras", () => {
  it("sem cookie devolve os padrões", () => {
    expect(parseLarguras(undefined)).toEqual(LARGURAS_PADRAO);
    expect(parseLarguras("")).toEqual(LARGURAS_PADRAO);
  });

  it("lê o formato lista.contato", () => {
    expect(parseLarguras("360.400")).toEqual({ lista: 360, contato: 400 });
  });

  it("cookie ilegível volta aos padrões", () => {
    for (const lixo of ["abc", "300", "300.", "-1.300", "300.320.1", "1e3.300", "300px.320"]) {
      expect(parseLarguras(lixo)).toEqual(LARGURAS_PADRAO);
    }
  });

  it("valores fora do limite são trazidos para dentro", () => {
    expect(parseLarguras("10.9999")).toEqual({ lista: 240, contato: 480 });
  });

  it("não devolve o mesmo objeto dos padrões (mutação não vaza)", () => {
    expect(parseLarguras(undefined)).not.toBe(LARGURAS_PADRAO);
  });
});

describe("limitarLargura e serializarLarguras", () => {
  it("arredonda e limita por painel", () => {
    expect(limitarLargura("lista", 300.6)).toBe(301);
    expect(limitarLargura("contato", 100)).toBe(260);
  });

  it("ida e volta pelo cookie", () => {
    const l = { lista: 333, contato: 444 };
    expect(parseLarguras(serializarLarguras(l))).toEqual(l);
  });
});
