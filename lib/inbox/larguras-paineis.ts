/**
 * Larguras das colunas redimensionáveis do Inbox (a partir de `lg`).
 *
 * Fonte única de padrões, limites e do formato do cookie. O cookie é lido no
 * servidor (`app/app/inbox/page.tsx`) para a largura escolhida já vir no HTML —
 * sem flash — e gravado pelo navegador ao soltar a alça.
 *
 * Preferência de tela, não dado sensível: não precisa de HttpOnly.
 */

export const COOKIE_LARGURAS_INBOX = "inbox_larguras";

export type PainelRedimensionavel = "lista" | "contato";

export interface LargurasInbox {
  lista: number;
  contato: number;
}

export const LARGURAS_PADRAO: LargurasInbox = { lista: 300, contato: 320 };

export const LIMITES_LARGURA: Record<PainelRedimensionavel, { min: number; max: number }> = {
  lista: { min: 240, max: 480 },
  contato: { min: 260, max: 480 },
};

/** Quanto cada seta do teclado move a alça. */
export const PASSO_TECLADO_PX = 16;

/** A conversa nunca fica mais estreita que isto enquanto se arrasta. */
export const CONVERSA_MINIMA_PX = 360;

export function limitarLargura(painel: PainelRedimensionavel, px: number): number {
  const { min, max } = LIMITES_LARGURA[painel];
  return Math.round(Math.min(max, Math.max(min, px)));
}

/** `"300.320"` → larguras. Ausente ou ilegível → padrões; fora do limite → limitado. */
export function parseLarguras(valor: string | undefined | null): LargurasInbox {
  if (!valor) return { ...LARGURAS_PADRAO };
  const m = /^(\d{1,4})\.(\d{1,4})$/.exec(valor.trim());
  if (!m) return { ...LARGURAS_PADRAO };
  return {
    lista: limitarLargura("lista", Number(m[1])),
    contato: limitarLargura("contato", Number(m[2])),
  };
}

export function serializarLarguras(l: LargurasInbox): string {
  return `${limitarLargura("lista", l.lista)}.${limitarLargura("contato", l.contato)}`;
}
