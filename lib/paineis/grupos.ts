/**
 * Painéis redimensionáveis — fonte única de padrões, limites e cookies.
 *
 * Cada GRUPO é uma tela (ou a casca) com uma ou mais colunas que se arrastam
 * pela alça `DivisoriaPainel`. A largura de cada coluna vive numa variável CSS
 * em `:root` (`--painel-<grupo>-<painel>`), escrita no HTML pelo
 * `PaineisProvider` a partir do cookie do grupo — por isso a largura escolhida
 * já vem certa no primeiro paint, sem a coluna "pular" na hidratação.
 *
 * Preferência de tela por navegador, não dado sensível: cookie sem HttpOnly,
 * gravado pelo próprio navegador ao soltar a alça.
 *
 * As alças só existem a partir de `lg`: abaixo disso as telas mostram um
 * painel por vez (ou gaveta) e não há o que redimensionar.
 */

export interface EspecPainel {
  padrao: number;
  min: number;
  max: number;
  /** A coluna vizinha (a que cede espaço) nunca fica mais estreita que isto ao arrastar. */
  vizinhoMinimo: number;
}

export interface EspecGrupo {
  cookie: string;
  /** Path do cookie. O do inbox segue `/app` para preservar a largura já salva antes. */
  path: string;
  paineis: Record<string, EspecPainel>;
}

export const GRUPOS = {
  /** Menu lateral do app (/app/*), quando aberto. Recolhido continua com 64px. */
  menu: {
    cookie: "painel_menu",
    path: "/",
    paineis: { menu: { padrao: 240, min: 200, max: 360, vizinhoMinimo: 600 } },
  },
  /** Inbox do atendimento: lista | conversa | contato. */
  inbox: {
    cookie: "inbox_larguras",
    path: "/app",
    paineis: {
      lista: { padrao: 300, min: 240, max: 480, vizinhoMinimo: 360 },
      contato: { padrao: 320, min: 260, max: 480, vizinhoMinimo: 360 },
    },
  },
  /** Construtor de follow-ups: paleta | desenho | configuração do passo. */
  fluxo: {
    cookie: "painel_fluxo",
    path: "/",
    paineis: {
      paleta: { padrao: 224, min: 180, max: 360, vizinhoMinimo: 360 },
      config: { padrao: 384, min: 300, max: 640, vizinhoMinimo: 360 },
    },
  },
  /** Menu lateral da plataforma (/admin/*). */
  adminMenu: {
    cookie: "painel_admin_menu",
    path: "/",
    paineis: { menu: { padrao: 240, min: 200, max: 360, vizinhoMinimo: 600 } },
  },
  /** Inbox da plataforma: lista | conversa | painel lateral. */
  adminInbox: {
    cookie: "painel_admin_inbox",
    path: "/",
    paineis: {
      lista: { padrao: 360, min: 260, max: 520, vizinhoMinimo: 360 },
      lateral: { padrao: 320, min: 260, max: 480, vizinhoMinimo: 360 },
    },
  },
} as const satisfies Record<string, EspecGrupo>;

export type GrupoId = keyof typeof GRUPOS;
export type PainelDe<G extends GrupoId> = keyof (typeof GRUPOS)[G]["paineis"] & string;
export type Larguras = { [G in GrupoId]: Record<PainelDe<G>, number> };

/** Quanto cada seta do teclado move a alça. */
export const PASSO_TECLADO_PX = 16;

export function especDe(grupo: GrupoId, painel: string): EspecPainel {
  const e = (GRUPOS[grupo].paineis as Record<string, EspecPainel>)[painel];
  if (!e) throw new Error(`painel desconhecido: ${grupo}.${painel}`);
  return e;
}

function nomesDe(grupo: GrupoId): string[] {
  return Object.keys(GRUPOS[grupo].paineis);
}

/** Nome da variável CSS que carrega a largura. */
export function varCss(grupo: GrupoId, painel: string): string {
  return `--painel-${grupo}-${painel}`;
}

export function limitarLargura(grupo: GrupoId, painel: string, px: number): number {
  const { min, max } = especDe(grupo, painel);
  return Math.round(Math.min(max, Math.max(min, px)));
}

export function padroesDe<G extends GrupoId>(grupo: G): Record<PainelDe<G>, number> {
  const out: Record<string, number> = {};
  for (const p of nomesDe(grupo)) out[p] = especDe(grupo, p).padrao;
  return out as Record<PainelDe<G>, number>;
}

/**
 * Cookie `"300.320"` (larguras na ordem dos painéis do grupo) → larguras.
 * Ausente, ilegível ou com contagem errada → padrões; fora do limite → limitado.
 */
export function parseLarguras<G extends GrupoId>(
  grupo: G,
  valor: string | undefined | null,
): Record<PainelDe<G>, number> {
  const nomes = nomesDe(grupo);
  const padroes = padroesDe(grupo);
  if (!valor) return padroes;
  const partes = valor.trim().split(".");
  if (partes.length !== nomes.length || !partes.every((p) => /^\d{1,4}$/.test(p))) return padroes;
  const out: Record<string, number> = {};
  nomes.forEach((p, i) => (out[p] = limitarLargura(grupo, p, Number(partes[i]))));
  return out as Record<PainelDe<G>, number>;
}

export function serializarLarguras<G extends GrupoId>(
  grupo: G,
  larguras: Record<PainelDe<G>, number>,
): string {
  return nomesDe(grupo)
    .map((p) => limitarLargura(grupo, p, (larguras as Record<string, number>)[p]!))
    .join(".");
}

/** Lê todos os grupos de um leitor de cookie (o `cookies()` do Next no servidor). */
export function lerTodasLarguras(ler: (nome: string) => string | undefined): Larguras {
  const out: Record<string, unknown> = {};
  for (const g of Object.keys(GRUPOS) as GrupoId[]) out[g] = parseLarguras(g, ler(GRUPOS[g].cookie));
  return out as Larguras;
}

/** `:root{--painel-…:Npx;…}` — o que o provider escreve no HTML. */
export function cssDasLarguras(larguras: Larguras): string {
  const decl: string[] = [];
  for (const g of Object.keys(GRUPOS) as GrupoId[]) {
    for (const p of nomesDe(g)) {
      const px = limitarLargura(g, p, (larguras[g] as Record<string, number>)[p]!);
      decl.push(`${varCss(g, p)}:${px}px`);
    }
  }
  return `:root{${decl.join(";")}}`;
}
