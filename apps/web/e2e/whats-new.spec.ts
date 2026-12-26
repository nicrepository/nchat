/**
 * Novidades (issue #1362): aparece uma vez por atualização, em um aparelho só.
 *
 * O servidor decide quem vê (a reivindicação atômica é coberta pelos testes de
 * integração do auth-service); aqui o mock responde como ele: show=true só na
 * primeira reivindicação da pessoa.
 */
import { expect, test, type Page } from "@playwright/test";

import { createScenario, installMessagingMocks, makeMessage } from "./helpers/messagingApi";

async function openApp(page: Page, answers: Array<number | boolean>) {
  const scenario = createScenario({
    kind: "channel",
    targetId: "whats-new-channel",
    targetName: "Novidades E2E",
    messages: [makeMessage({ id: "wn-1", body_text: "Bom dia" })],
  });
  await installMessagingMocks(page, scenario);
  const claims: string[] = [];
  await page.route("**/api/auth/me/whats-new/*", async (route) => {
    claims.push(new URL(route.request().url()).pathname.split("/").at(-1) ?? "");
    const answer = answers.shift() ?? false;
    if (typeof answer === "number") {
      await route.fulfill({ status: answer });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { show: answer } }),
    });
  });
  await page.goto("/chat/channel/whats-new-channel");
  await expect(page.getByTestId("chat-composer-input")).toBeVisible();
  return claims;
}

const dialog = (page: Page) =>
  page.getByRole("dialog", { name: /./ }).filter({ has: page.getByTestId("whats-new-primary") });

test("aparece uma vez, percorre as novidades e não volta ao recarregar", async ({ page }) => {
  const claims = await openApp(page, [true]);
  await expect(dialog(page)).toBeVisible();
  expect(claims).toHaveLength(1);

  await expect(dialog(page)).toHaveAccessibleName("Agende o envio de uma mensagem");
  await page.keyboard.press("ArrowRight");
  await expect(dialog(page)).toHaveAccessibleName("Marque uma conversa como não lida");
  await page.getByRole("button", { name: "Próximo" }).click();
  await expect(dialog(page)).toHaveAccessibleName("Leia PDFs rolando as páginas");
  await page.getByRole("button", { name: "Entendi" }).click();
  await expect(dialog(page)).toHaveCount(0);

  await page.reload();
  await expect(page.getByTestId("chat-composer-input")).toBeVisible();
  await page.waitForTimeout(500);
  await expect(dialog(page)).toHaveCount(0);
  // Este navegador já sabe que a edição foi resolvida: nem pergunta de novo.
  expect(claims).toHaveLength(1);
});

test("não aparece quando outro aparelho já mostrou", async ({ page }) => {
  const claims = await openApp(page, [false]);
  await expect.poll(() => claims.length).toBe(1);
  await page.waitForTimeout(500);
  await expect(dialog(page)).toHaveCount(0);
});

test("uma falha não mostra nada e a próxima abertura tenta de novo", async ({ page }) => {
  const claims = await openApp(page, [503, true]);
  await expect.poll(() => claims.length).toBe(1);
  await page.waitForTimeout(300);
  await expect(dialog(page)).toHaveCount(0);

  await page.reload();
  await expect(dialog(page)).toBeVisible();
  expect(claims).toHaveLength(2);
});

test("fecha com Esc e devolve a tela", async ({ page }) => {
  await openApp(page, [true]);
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByTestId("chat-composer-input")).toBeVisible();
});

test("mostra o pôster parado quando o sistema pede menos movimento", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openApp(page, [true]);
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).locator("video")).toHaveCount(0);
  await expect(
    dialog(page).getByRole("img", { name: /agendada para amanhã às 09:00/ }),
  ).toBeVisible();
});

test.describe("no celular", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("abre como folha de baixo, com o vídeo em loop e botões fáceis de tocar", async ({
    page,
  }) => {
    await openApp(page, [true]);
    const sheet = dialog(page);
    await expect(sheet).toBeVisible();

    const box = await sheet.boundingBox();
    expect(box?.width).toBe(390);
    expect(Math.round((box?.y ?? 0) + (box?.height ?? 0))).toBe(844);

    const video = sheet.locator("video");
    await expect(video).toHaveAttribute("loop", "");
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => !el.paused && el.muted))
      .toBe(true);

    const primary = page.getByTestId("whats-new-primary");
    expect((await primary.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await primary.tap();
    await expect(sheet).toHaveAccessibleName("Marque uma conversa como não lida");
  });
});
