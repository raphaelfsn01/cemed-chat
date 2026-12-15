/**
 * Colunas redimensionáveis — as divisórias entre painéis se arrastam com o mouse.
 *
 * Origem: o Raphael, no desktop, reclamou que as linhas entre as colunas "ficam
 * travadas"; primeiro o Inbox (PR #72), depois "todas as telas, total
 * liberdade para ajeitar as linhas". Esta spec prova pela TELA, como a pessoa
 * faria, em cada lugar que tem divisória:
 *
 *   - Inbox do atendimento: lista | conversa | contato.
 *   - Menu lateral do app (presente em todas as telas de /app).
 *   - Construtor de follow-ups: paleta | desenho | configuração do passo.
 *   - Inbox da plataforma (/admin/inbox): lista | conversa | painel lateral.
 *
 * Mede a largura por `getBoundingClientRect` antes, depois e APÓS RECARREGAR
 * (a largura vem do cookie já no HTML); duplo clique volta ao padrão; teclado;
 * a coluna vizinha nunca some. Abaixo de `lg` não há alça nenhuma.
 *
 * Banco fresco estilo VPS: baseline.sql + seed-e2e-credentials + as fixtures da
 * suíte responsiva (conversas de "Cliente", admin de plataforma).
 *
 * Evidência: `.superpowers/evidence/2026-12-paineis/`.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { test, expect, type Locator, type Page } from "@playwright/test";

import { loginAdmin } from "../journeys/_login";

const EVIDENCE = path.join(process.cwd(), ".superpowers", "evidence", "2026-12-paineis");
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
    await context.clearCookies();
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
    const lista768 = page.locator('[data-painel="lista"]');
    await expect(lista768).toBeVisible();
    await expect.poll(async () => Math.abs((await largura(lista768)) - 280)).toBeLessThanOrEqual(TOL);
  });

  test("1440: menu lateral do app se arrasta e o conteúdo acompanha", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/app/inbox?filter=all");
    const alca = page.getByRole("separator", { name: "Redimensionar menu lateral" });
    await expect(alca).toBeVisible();
    const menu = alca.locator("xpath=..");
    const main = page.locator("main");
    const antes = { menu: await largura(menu), mainX: await main.evaluate((el) => el.getBoundingClientRect().x) };
    expect(Math.abs(antes.menu - 240)).toBeLessThanOrEqual(TOL);

    await arrastar(page, alca, 80);
    const depois = { menu: await largura(menu), mainX: await main.evaluate((el) => el.getBoundingClientRect().x) };
    expect(Math.abs(depois.menu - 320)).toBeLessThanOrEqual(TOL);
    expect(Math.abs(depois.mainX - antes.mainX - 80), "o conteúdo anda junto com o menu").toBeLessThanOrEqual(TOL);
    await page.mouse.move(800, 450);
    await page.screenshot({ path: path.join(EVIDENCE, "menu-1-arrastado.png") });

    await page.reload();
    await expect(alca).toBeVisible();
    expect(Math.abs((await largura(menu)) - 320)).toBeLessThanOrEqual(TOL);
    // A largura vale para as outras telas do app também.
    await page.goto("/app/contacts");
    await expect(alca).toBeVisible();
    expect(Math.abs((await largura(menu)) - 320)).toBeLessThanOrEqual(TOL);

    await alca.dblclick();
    // O menu anima a largura (200ms) fora do arrasto: espera assentar.
    await expect.poll(async () => Math.abs((await largura(menu)) - 240)).toBeLessThanOrEqual(TOL);
    const rolaX = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(rolaX).toBe(false);
  });

  test("1600: construtor de follow-ups — paleta e painel do passo se arrastam", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto("/app/ai/followups");
    const nome = `E2E Paineis ${Date.now()}`;
    await page.getByRole("button", { name: "Novo fluxo" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Nome").fill(nome);
    await dialog.getByRole("button", { name: "Criar fluxo" }).click();
    await expect(dialog).not.toBeVisible();
    await page.locator("li", { hasText: nome }).getByRole("link").click();
    await page.waitForURL(/\/app\/ai\/followups\/[0-9a-f-]+$/);
    await expect(page.locator(".react-flow")).toBeVisible();

    const alcaPaleta = page.getByRole("separator", { name: "Redimensionar paleta de passos" });
    const paleta = alcaPaleta.locator("xpath=..");
    expect(Math.abs((await largura(paleta)) - 224)).toBeLessThanOrEqual(TOL);
    await arrastar(page, alcaPaleta, 56);
    expect(Math.abs((await largura(paleta)) - 280)).toBeLessThanOrEqual(TOL);

    await page.getByTestId("palette-add-trigger").click();
    await page.locator('[data-testid^="node-card-trigger-"]').first().click();
    await expect(page.getByTestId("node-config-sheet")).toBeVisible();
    const alcaConfig = page.getByRole("separator", { name: "Redimensionar painel de configuração" });
    const config = alcaConfig.locator("xpath=..");
    expect(Math.abs((await largura(config)) - 384)).toBeLessThanOrEqual(TOL);
    await arrastar(page, alcaConfig, -96);
    expect(Math.abs((await largura(config)) - 480)).toBeLessThanOrEqual(TOL);
    expect(await largura(page.getByTestId("flow-canvas"))).toBeGreaterThanOrEqual(360 - TOL);
    await page.mouse.move(800, 450);
    await page.screenshot({ path: path.join(EVIDENCE, "fluxo-1-arrastado.png") });

    await page.reload();
    await expect(page.locator(".react-flow")).toBeVisible();
    expect(Math.abs((await largura(paleta)) - 280)).toBeLessThanOrEqual(TOL);
    // O passo de antes era rascunho não salvo: adiciona de novo para abrir o painel.
    await page.getByTestId("palette-add-trigger").click();
    await page.locator('[data-testid^="node-card-trigger-"]').first().click();
    await expect(page.getByTestId("node-config-sheet")).toBeVisible();
    expect(Math.abs((await largura(config)) - 480)).toBeLessThanOrEqual(TOL);
    await page.screenshot({ path: path.join(EVIDENCE, "fluxo-2-apos-recarregar.png") });

    await alcaConfig.dblclick();
    await alcaPaleta.dblclick();
    expect(Math.abs((await largura(config)) - 384)).toBeLessThanOrEqual(TOL);
    expect(Math.abs((await largura(paleta)) - 224)).toBeLessThanOrEqual(TOL);
  });

  test("1440: inbox da plataforma — lista, painel lateral e menu do admin", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/admin/inbox");
    const alcaLista = page.getByRole("separator", { name: "Redimensionar lista de conversas" });
    const lista = alcaLista.locator("xpath=..");
    await expect(alcaLista).toBeVisible();
    expect(Math.abs((await largura(lista)) - 360)).toBeLessThanOrEqual(TOL);
    await arrastar(page, alcaLista, -60);
    expect(Math.abs((await largura(lista)) - 300)).toBeLessThanOrEqual(TOL);

    const alcaMenu = page.getByRole("separator", { name: "Redimensionar menu lateral" });
    const menu = alcaMenu.locator("xpath=..");
    expect(Math.abs((await largura(menu)) - 240)).toBeLessThanOrEqual(TOL);
    await arrastar(page, alcaMenu, -32);
    expect(Math.abs((await largura(menu)) - 208)).toBeLessThanOrEqual(TOL);

    const item = page.locator("aside button").filter({ hasText: /E2E Test Org/ }).first();
    await item.click();
    await page.waitForURL(/\/admin\/inbox\/[^/]+$/);
    await expect(page.getByText(/modo somente-leitura/i)).toBeVisible({ timeout: 20_000 });
    const alcaLateral = page.getByRole("separator", { name: "Redimensionar painel lateral" });
    const lateral = alcaLateral.locator("xpath=..");
    await expect(alcaLateral).toBeVisible();
    expect(Math.abs((await largura(lateral)) - 320)).toBeLessThanOrEqual(TOL);
    await arrastar(page, alcaLateral, -64);
    expect(Math.abs((await largura(lateral)) - 384)).toBeLessThanOrEqual(TOL);
    await page.mouse.move(800, 450);
    await page.screenshot({ path: path.join(EVIDENCE, "admin-inbox-1-arrastado.png") });

    await page.reload();
    await expect(page.getByText(/modo somente-leitura/i)).toBeVisible({ timeout: 20_000 });
    expect(Math.abs((await largura(lista)) - 300)).toBeLessThanOrEqual(TOL);
    expect(Math.abs((await largura(lateral)) - 384)).toBeLessThanOrEqual(TOL);
    expect(Math.abs((await largura(menu)) - 208)).toBeLessThanOrEqual(TOL);
    await page.screenshot({ path: path.join(EVIDENCE, "admin-inbox-2-apos-recarregar.png") });

    // Abaixo de lg: nenhuma alça.
    await page.setViewportSize({ width: 768, height: 900 });
    for (const a of [alcaLista, alcaLateral, alcaMenu]) await expect(a).toBeHidden();
  });
});
