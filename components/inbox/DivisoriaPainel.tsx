"use client";
import { useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import {
  CONVERSA_MINIMA_PX,
  LIMITES_LARGURA,
  PASSO_TECLADO_PX,
  limitarLargura,
  type PainelRedimensionavel,
} from "@/lib/inbox/larguras-paineis";
import { cn } from "@/lib/utils";

interface Props {
  painel: PainelRedimensionavel;
  /** Largura salva (px), para `aria-valuenow`. */
  valor: number;
  /** Lado do painel em que a alça fica: a lista cresce para a direita, o contato para a esquerda. */
  lado: "direita" | "esquerda";
  /** Elemento do painel que a alça redimensiona (para medir a largura real). */
  painelRef: RefObject<HTMLElement | null>;
  /** Elemento da conversa, que nunca pode ficar mais estreito que CONVERSA_MINIMA_PX. */
  conversaRef: RefObject<HTMLElement | null>;
  /** A cada movimento: só atualiza a variável CSS, sem re-render. */
  onPreview: (px: number) => void;
  /** Ao soltar (ou a cada tecla): grava estado e cookie. */
  onCommit: (px: number) => void;
  /** Duplo clique / Enter: volta ao padrão. */
  onReset: () => void;
  label: string;
  className?: string;
}

/**
 * Alça arrastável entre duas colunas do Inbox. Só aparece a partir de `lg`
 * (quem decide é a `className` de quem usa); abaixo disso o layout é o de um
 * painel por vez e não há o que redimensionar.
 *
 * Teclado: ←/→ movem PASSO_TECLADO_PX, Home/End vão ao mínimo/máximo, Enter
 * volta ao padrão.
 */
export function DivisoriaPainel({
  painel,
  valor,
  lado,
  painelRef,
  conversaRef,
  onPreview,
  onCommit,
  onReset,
  label,
  className,
}: Props) {
  const arrasto = useRef<{ x: number; largura: number; teto: number } | null>(null);
  const ultimo = useRef(valor);
  const [arrastando, setArrastando] = useState(false);
  const { min, max } = LIMITES_LARGURA[painel];

  /** Largura atual medida e o maior valor que ainda deixa a conversa com o mínimo. */
  function medir() {
    const largura = painelRef.current?.getBoundingClientRect().width ?? valor;
    const conversa = conversaRef.current?.getBoundingClientRect().width ?? Infinity;
    const teto = Math.max(min, Math.min(max, largura + conversa - CONVERSA_MINIMA_PX));
    return { largura, teto };
  }

  function limitar(px: number, teto: number) {
    return Math.min(teto, limitarLargura(painel, px));
  }

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    const { largura, teto } = medir();
    arrasto.current = { x: e.clientX, largura, teto };
    ultimo.current = Math.round(largura);
    e.currentTarget.setPointerCapture(e.pointerId);
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    setArrastando(true);
  }

  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    const a = arrasto.current;
    if (!a) return;
    const dx = e.clientX - a.x;
    const px = limitar(a.largura + (lado === "direita" ? dx : -dx), a.teto);
    if (px !== ultimo.current) {
      ultimo.current = px;
      onPreview(px);
    }
  }

  function terminar(e: PointerEvent<HTMLDivElement>) {
    if (!arrasto.current) return;
    arrasto.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
    setArrastando(false);
    onCommit(ultimo.current);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    // Seta "para fora" do painel o aumenta: → na lista, ← no contato.
    const cresce = lado === "direita" ? "ArrowRight" : "ArrowLeft";
    const encolhe = lado === "direita" ? "ArrowLeft" : "ArrowRight";
    const { largura, teto } = medir();
    let px: number | null = null;
    if (e.key === cresce) px = largura + PASSO_TECLADO_PX;
    else if (e.key === encolhe) px = largura - PASSO_TECLADO_PX;
    else if (e.key === "Home") px = min;
    else if (e.key === "End") px = teto;
    else if (e.key === "Enter") {
      e.preventDefault();
      onReset();
      return;
    }
    if (px === null) return;
    e.preventDefault();
    const final = limitar(px, teto);
    onPreview(final);
    onCommit(final);
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={valor}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title="Arraste para ajustar · duplo clique volta ao padrão"
      data-divisoria={painel}
      data-arrastando={arrastando || undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={terminar}
      onPointerCancel={terminar}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
      className={cn(
        // Faixa de 9px de área de toque, centrada na borda da coluna.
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
