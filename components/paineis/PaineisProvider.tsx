"use client";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import {
  GRUPOS,
  cssDasLarguras,
  especDe,
  limitarLargura,
  serializarLarguras,
  varCss,
  type GrupoId,
  type Larguras,
  type PainelDe,
} from "@/lib/paineis/grupos";

interface Ctx {
  larguras: Larguras;
  /** Durante o arrasto: só a variável CSS muda, sem re-render. */
  previa: (grupo: GrupoId, painel: string, px: number) => void;
  /** Ao soltar (ou a cada tecla): grava estado e cookie. */
  confirmar: (grupo: GrupoId, painel: string, px: number) => void;
  /** Duplo clique / Enter na alça. */
  restaurar: (grupo: GrupoId, painel: string) => void;
}

const PaineisCtx = createContext<Ctx | null>(null);

/**
 * Larguras das colunas redimensionáveis de toda a área logada.
 *
 * Recebe as larguras lidas dos cookies pelo layout do servidor e as escreve
 * num `<style>` com variáveis CSS em `:root` — o HTML já nasce com a largura
 * certa. As telas usam `w-[var(--painel-…)]`; as alças (`DivisoriaPainel`)
 * leem e gravam por aqui.
 */
export function PaineisProvider({
  iniciais,
  children,
}: {
  iniciais: Larguras;
  children: ReactNode;
}) {
  const [larguras, setLarguras] = useState<Larguras>(iniciais);

  const previa = useCallback((grupo: GrupoId, painel: string, px: number) => {
    document.documentElement.style.setProperty(varCss(grupo, painel), `${px}px`);
  }, []);

  const confirmar = useCallback((grupo: GrupoId, painel: string, px: number) => {
    const final = limitarLargura(grupo, painel, px);
    // A prévia escreveu inline no <html>; a partir daqui a fonte é o <style>.
    document.documentElement.style.removeProperty(varCss(grupo, painel));
    setLarguras((atual) => {
      const doGrupo = { ...(atual[grupo] as Record<string, number>), [painel]: final };
      const { cookie, path } = GRUPOS[grupo];
      document.cookie = `${cookie}=${serializarLarguras(grupo, doGrupo as Record<PainelDe<typeof grupo>, number>)}; path=${path}; max-age=31536000; samesite=lax`;
      return { ...atual, [grupo]: doGrupo };
    });
  }, []);

  const restaurar = useCallback(
    (grupo: GrupoId, painel: string) => confirmar(grupo, painel, especDe(grupo, painel).padrao),
    [confirmar],
  );

  const valor = useMemo(() => ({ larguras, previa, confirmar, restaurar }), [larguras, previa, confirmar, restaurar]);

  return (
    <PaineisCtx.Provider value={valor}>
      {/* Só números limitados por `limitarLargura`: nada vindo do cookie chega cru aqui. */}
      <style>{cssDasLarguras(larguras)}</style>
      {children}
    </PaineisCtx.Provider>
  );
}

export function usePaineis(): Ctx | null {
  return useContext(PaineisCtx);
}
