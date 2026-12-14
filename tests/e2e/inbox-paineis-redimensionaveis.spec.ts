/**
 * Inbox — as divisórias entre as colunas se arrastam com o mouse.
 *
 * Origem: o Raphael, no desktop, reclamou que as linhas entre lista | conversa
 * | contato "ficam travadas". Esta spec prova pela TELA, como a pessoa que
 * atende faria:
 *
 *   - 1440px: arrasta a alça da lista e a do contato, mede a largura de cada
 *     coluna por `getBoundingClientRect` antes, depois e APÓS RECARREGAR (a
 *     largura volta do cookie já no HTML); duplo clique volta ao padrão; setas
 *     do teclado movem 16px; a conversa nunca fica abaixo de 360px.
 *   - 1024px: só a alça da lista (o contato é gaveta abaixo de `xl`).
 *   - 768px e 360px: nenhuma alça — o layout de um painel por vez não muda.
 *
 * Banco fresco estilo VPS: baseline.sql + seed-e2e-credentials + as fixtures da
 * suíte responsiva (há conversas de "Cliente" na org).
 *
 * Evidência: `.superpowers/evidence/2026-12-inbox-paineis/`.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { test, expect, type Locator, type Page } from "@playwright/test";

import { loginAdmin } from "../journeys/_login";

const EVIDENCE = path.join(process.cwd(), ".superpowers", "evidence", "2026-12-inbox-paineis");
fs.mkdirSync(EVIDENCE, { recursive: true });

const TOL = 2;

async function largura(l: Locator): Promise<number> {
  return l.evaluate((el) => el.getBoundingClientRect().width);
}

/** Arrasta a alça `dx` pixels na horizontal, em passos, como a mão faria. */
async function arrastar(page: Page, alca: Locator, dx: number) {
  const box = (await alca.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 12 });
  await page.mouse.up();
}

async function abrirConversa(page: Page) {
  await page.goto("/app/inbox?filter=all");
  const lista = page.locator('[data-painel="lista"]');
  const primeiro = lista.getByRole("button").filter({ hasText: /Cliente/ }).first();
  await expect(primeiro).toBeVisible({ timeout: 20_000 });
  await primeiro.click();
  await expect(page).toHaveURL(/[?&]id=/);
  await expect(page.locator('[data-painel="conversa"]')).toBeVisible();
}

test.describe("inbox: colunas redimensionáveis", () => {
  test.beforeEach(async ({ page, context }) => {
    await context.clearCookies({ name: "inbox_larguras" });
    await loginAdmin(page);
  });

  test("1440: arrasta lista e contato, lembra após recarregar, duplo clique volta", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await abrirConversa(page);

    const lista = page.locator('[data-painel="lista"]');
    const conversa = page.locator('[data-painel="conversa"]');
    const contato = page.locator('[data-painel="contato"]');
    const alcaLista = page.getByRole("separator", { name: "Redimensionar lista de conversas" });
    const alcaContato = page.getByRole("separator", { name: "Redimensionar painel do contato" });
    await expect(alcaLista).toBeVisible();
    await expect(alcaContato).toBeVisible();
    await expect(alcaLista).toHaveCSS("cursor", "col-resize");

    const antes = {
      lista: await largura(lista),
      conversa: await largura(conversa),
      contato: await largura(contato),
    };
    expect(Math.abs(antes.lista - 300)).toBeLessThanOrEqual(TOL);
    expect(Math.abs(antes.contato - 320)).toBeLessThanOrEqual(TOL);
    await page.screenshot({ path: path.join(EVIDENCE, "1440-1-padrao.png") });

    // Hover destaca a linha.
    await alcaLista.hover();
    const linha = alcaLista.locator("span");
    await expect(linha).toHaveCSS("width", "3px");

    await arrastar(page, alcaLista, 50);
    await arrastar(page, alcaContato, -50);
    const depois = {
      lista: await largura(lista),
      conversa: await largura(conversa),
      contato: await largura(contato),
    };
    expect(Math.abs(depois.lista - 350)).toBeLessThanOrEqual(TOL);
    expect(Math.abs(depois.contato - 370)).toBeLessThanOrEqual(TOL);
    expect(Math.abs(depois.conversa - (antes.conversa - 100))).toBeLessThanOrEqual(TOL * 2);
    await expect(alcaLista).toHaveAttribute("aria-valuenow", "350");
    await page.mouse.move(700, 450);
    await page.screenshot({ path: path.join(EVIDENCE, "1440-2-arrastado.png") });

    // Recarregar: a largura vem do cookie já no HTML.
    await page.reload();
    await expect(conversa.getByText("Cliente", { exact: false }).first()).toBeVisible({
      timeout: 20_000,
    });
    const recarregado = { lista: await largura(lista), contato: await largura(contato) };
    expect(Math.abs(recarregado.lista - 350)).toBeLessThanOrEqual(TOL);
    expect(Math.abs(recarregado.contato - 370)).toBeLessThanOrEqual(TOL);
    await page.screenshot({ path: path.join(EVIDENCE, "1440-3-apos-recarregar.png") });

    // Teclado: → na lista cresce 16px, ← encolhe.
    await alcaLista.focus();
    await page.keyboard.press("ArrowLeft");
    expect(Math.abs((await largura(lista)) - 334)).toBeLessThanOrEqual(TOL);
    await page.keyboard.press("ArrowRight");
    expect(Math.abs((await largura(lista)) - 350)).toBeLessThanOrEqual(TOL);

    // Arrastar muito além: limitado (lista ≤ 480, conversa ≥ 360).
    await arrastar(page, alcaLista, 600);
    await arrastar(page, alcaContato, -600);
    expect(await largura(lista)).toBeLessThanOrEqual(480 + TOL);
    expect(await largura(contato)).toBeLessThanOrEqual(480 + TOL);
    expect(await largura(conversa)).toBeGreaterThanOrEqual(360 - TOL);
    await page.mouse.move(700, 450);
    await page.screenshot({ path: path.join(EVIDENCE, "1440-4-limite.png") });

    // Duplo clique: volta ao padrão.
    await alcaLista.dblclick();
    await alcaContato.dblclick();
    expect(Math.abs((await largura(lista)) - 300)).toBeLessThanOrEqual(TOL);
    expect(Math.abs((await largura(contato)) - 320)).toBeLessThanOrEqual(TOL);
    await page.reload();
    await expect(conversa).toBeVisible();
    expect(Math.abs((await largura(lista)) - 300)).toBeLessThanOrEqual(TOL);

    // Nada rola na horizontal.
    const rolaX = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(rolaX).toBe(false);
  });

  test("1024: só a alça da lista; 768 e 360: nenhuma", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await abrirConversa(page);
    const alcaLista = page.getByRole("separator", { name: "Redimensionar lista de conversas" });
    const alcaContato = page.getByRole("separator", { name: "Redimensionar painel do contato" });
    await expect(alcaLista).toBeVisible();
    await expect(alcaContato).toBeHidden();
    const lista = page.locator('[data-painel="lista"]');
    const antes = await largura(lista);
    // Em 1024 sobra pouco: encolher é livre; crescer para no mínimo da conversa.
    await arrastar(page, alcaLista, -40);
    expect(Math.abs((await largura(lista)) - (antes - 40))).toBeLessThanOrEqual(TOL);
    await arrastar(page, alcaLista, 200);
    expect(await largura(lista)).toBeGreaterThan(antes - 40);
    expect(await largura(page.locator('[data-painel="conversa"]'))).toBeGreaterThanOrEqual(360 - TOL);
    await page.mouse.move(600, 400);
    await page.screenshot({ path: path.join(EVIDENCE, "1024-lista-arrastada.png") });

    for (const w of [768, 360]) {
      await page.setViewportSize({ width: w, height: 900 });
      await expect(alcaLista, `${w}px sem alça`).toBeHidden();
      await expect(alcaContato).toBeHidden();
    }
    // Em 768 a lista continua com a largura fixa de antes (280px), mesmo com cookie.
    await page.setViewportSize({ width: 768, height: 900 });
    await page.goto("/app/inbox?filter=all");
    expect(Math.abs((await largura(page.locator('[data-painel="lista"]'))) - 280)).toBeLessThanOrEqual(TOL);
  });
});
