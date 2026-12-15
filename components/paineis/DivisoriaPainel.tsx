"use client";
import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import {
  PASSO_TECLADO_PX,
  especDe,
  limitarLargura,
  type GrupoId,
  type PainelDe,
} from "@/lib/paineis/grupos";
import { cn } from "@/lib/utils";
import { usePaineis } from "./PaineisProvider";

interface Props<G extends GrupoId> {
  grupo: G;
  painel: PainelDe<G>;
  /**
   * Borda do painel em que a alça fica: `direita` para colunas à esquerda da
   * tela (crescem para a direita), `esquerda` para colunas à direita.
   */
  lado: "direita" | "esquerda";
  label: string;
  /** Quem usa decide a partir de que largura a alça aparece (em geral `hidden lg:block`). */
  className?: string;
}

/**
 * Alça arrastável na borda de uma coluna.
 *
 * Fica DENTRO do painel que redimensiona (que precisa de `relative`); o painel
 * é o `parentElement` e a coluna vizinha, que cede o espaço, é o irmão do lado
 * da alça. Ao arrastar, só a variável CSS do painel muda; ao soltar, a largura
 * vai para o cookie pelo `PaineisProvider`.
 *
 * Teclado: ←/→ movem PASSO_TECLADO_PX, Home/End vão ao mínimo/máximo, Enter
 * volta ao padrão. Duplo clique também volta ao padrão.
 */
export function DivisoriaPainel<G extends GrupoId>({ grupo, painel, lado, label, className }: Props<G>) {
  const ctx = usePaineis();
  const alcaRef = useRef<HTMLDivElement | null>(null);
  const arrasto = useRef<{ x: number; largura: number; teto: number } | null>(null);
  const ultimo = useRef(0);
  const [arrastando, setArrastando] = useState(false);
  if (!ctx) return null;
  const { previa, confirmar, restaurar } = ctx;
  const valor = (ctx.larguras[grupo] as Record<string, number>)[painel]!;
  const { min, max, vizinhoMinimo } = especDe(grupo, painel);

  /** Largura atual medida e o maior valor que ainda deixa a vizinha com o mínimo. */
  function medir() {
    const el = alcaRef.current?.parentElement;
    const vizinho = lado === "direita" ? el?.nextElementSibling : el?.previousElementSibling;
    const largura = el?.getBoundingClientRect().width ?? valor;
    const folga = vizinho ? vizinho.getBoundingClientRect().width - vizinhoMinimo : Infinity;
    const teto = Math.max(min, Math.min(max, largura + folga));
    return { largura, teto };
  }

  const limitar = (px: number, teto: number) => Math.min(teto, limitarLargura(grupo, painel, px));

  function fim() {
    delete document.documentElement.dataset.redimensionando;
    setArrastando(false);
  }

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    const { largura, teto } = medir();
    arrasto.current = { x: e.clientX, largura, teto };
    ultimo.current = Math.round(largura);
    e.currentTarget.setPointerCapture(e.pointerId);
    // Desliga transições e fixa o cursor na página inteira enquanto arrasta
    // (regra em app/globals.css).
    document.documentElement.dataset.redimensionando = "";
    setArrastando(true);
  }

  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    const a = arrasto.current;
    if (!a) return;
    const dx = e.clientX - a.x;
    const px = limitar(a.largura + (lado === "direita" ? dx : -dx), a.teto);
    if (px !== ultimo.current) {
      ultimo.current = px;
      previa(grupo, painel, px);
    }
  }

  function terminar(e: PointerEvent<HTMLDivElement>) {
    if (!arrasto.current) return;
    arrasto.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    fim();
    confirmar(grupo, painel, ultimo.current);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    // Seta "para fora" do painel o aumenta.
    const cresce = lado === "direita" ? "ArrowRight" : "ArrowLeft";
    const encolhe = lado === "direita" ? "ArrowLeft" : "ArrowRight";
    if (e.key === "Enter") {
      e.preventDefault();
      restaurar(grupo, painel);
      return;
    }
    const { largura, teto } = medir();
    let px: number | null = null;
    if (e.key === cresce) px = largura + PASSO_TECLADO_PX;
    else if (e.key === encolhe) px = largura - PASSO_TECLADO_PX;
    else if (e.key === "Home") px = min;
    else if (e.key === "End") px = teto;
    if (px === null) return;
    e.preventDefault();
    confirmar(grupo, painel, limitar(px, teto));
  }

  return (
    <div
      ref={alcaRef}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={valor}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title="Arraste para ajustar · duplo clique volta ao padrão"
      data-divisoria={`${grupo}.${painel}`}
      data-arrastando={arrastando || undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={terminar}
      onPointerCancel={terminar}
      onDoubleClick={() => restaurar(grupo, painel)}
      onKeyDown={onKeyDown}
      className={cn(
        // Faixa de 9px de área útil, centrada na borda da coluna.
        "group absolute inset-y-0 z-20 w-[9px] cursor-col-resize touch-none select-none outline-none",
        lado === "direita" ? "-right-[5px]" : "-left-[4px]",
        className,
      )}
    >
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-transparent transition-[width,background-color] duration-100",
          "group-hover:w-[3px] group-hover:bg-primary/70 group-focus-visible:w-[3px] group-focus-visible:bg-primary",
          arrastando && "w-[3px] bg-primary",
        )}
      />
    </div>
  );
}
