import { expect, test, type Page } from "@playwright/test";

import {
  OTHER_USER_ID,
  createScenario,
  installMessagingMocks,
  makeMessage,
  messageBubble,
  uniqueId,
} from "./helpers/messagingApi";

/**
 * The favorites with the redesign on (issue #1387). The list itself has its
 * suites with the current look; this one holds what only a browser can tell:
 * that a favorite leads to its message, and that its actions are within reach
 * of a mouse, a keyboard and a finger.
 */

async function openFavorites(page: Page, targetId: string) {
  const messages = Array.from({ length: 40 }, (_, index) =>
    makeMessage({
      id: `${targetId}-m${index}`,
      sender_id: OTHER_USER_ID,
      sender_display_name: "Ana Prado",
      body_text: `mensagem ${index}`,
      created_at: new Date(Date.UTC(2026, 0, 5, 9, index * 6)).toISOString(),
    }),
  );
  const scenario = createScenario({ kind: "channel", targetId, targetName: "Redesenho", messages });
  await installMessagingMocks(page, scenario);
  await page.route("**/api/chat/favorites**", (route) =>
    route.fulfill({
      json: {
        data: {
          favorites: [messages[3], messages[30]].map((message) => ({
            message,
            channel_id: targetId,
            favorited_at: "2026-01-06T09:00:00Z",
          })),
        },
      },
    }),
  );
  await page.goto("/chat/favorites?visual=novo");
  await expect(page.getByTestId("favorite-item")).toHaveCount(2);
  return messages;
}

const row = (page: Page, text: string) =>
  page.getByTestId("favorite-item").filter({ hasText: text });

test("a favorite leads to its own message", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const messages = await openFavorites(page, uniqueId(testInfo, "open"));
  const kept = row(page, "mensagem 3").first();
  await expect(kept.getByText("Redesenho")).toBeVisible();
  await kept.hover();
  await kept.getByRole("link", { name: "Abrir na conversa" }).click();
  await expect(messageBubble(page, messages[3].id)).toBeInViewport();
});

test("removes and undoes with the keyboard alone", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openFavorites(page, uniqueId(testInfo, "keyboard"));
  const kept = row(page, "mensagem 30");
  const remove = kept.getByRole("button", { name: "Remover dos favoritos" });
  const actions = remove.locator("..");
  await expect(actions).toHaveCSS("opacity", "0");
  await remove.focus();
  await expect(actions).toHaveCSS("opacity", "1");
  await page.keyboard.press("Enter");
  await expect(kept).toHaveCount(0);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(kept).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "Guardados hoje" })).toBeVisible();
});

/** The server's side of issue #1398, as far as this page depends on it. */
async function serveSearch(page: Page) {
  const asked: string[] = [];
  await page.route("**/api/chat/favorites?**", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    asked.push(params.toString());
    if (params.get("q") !== "30") return route.fulfill({ json: { data: { favorites: [] } } });
    return route.fallback();
  });
  return asked;
}

test("finds a favorite, opens it, and comes back to the same search", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const messages = await openFavorites(page, uniqueId(testInfo, "search"));
  const asked = await serveSearch(page);
  const field = page.getByRole("searchbox", { name: "Buscar nos favoritos" });

  await field.fill("sem igual");
  await expect(page.getByTestId("chat-favorites-no-match")).toBeVisible();
  await field.fill("30");
  await expect(row(page, "mensagem 30")).toBeVisible();
  await field.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("radio", { name: "Canais" })).toBeChecked();
  await expect.poll(() => asked.at(-1)).toBe("q=30&kind=channel");
  expect(page.url()).not.toContain("30");

  await row(page, "mensagem 30").hover();
  await row(page, "mensagem 30").getByRole("link", { name: "Abrir na conversa" }).click();
  await expect(messageBubble(page, messages[30].id)).toBeInViewport();
  await page.goBack();
  await expect(field).toHaveValue("30");
  await expect(page.getByRole("radio", { name: "Canais" })).toBeChecked();
  await expect(row(page, "mensagem 30")).toBeVisible();
});

test.describe("on a phone", () => {
  test.use({ hasTouch: true, viewport: { width: 360, height: 640 } });

  test("the actions are always in sight and big enough for a finger", async ({
    page,
  }, testInfo) => {
    await openFavorites(page, uniqueId(testInfo, "phone"));
    const kept = row(page, "mensagem 30");
    const remove = kept.getByRole("button", { name: "Remover dos favoritos" });
    await expect(remove.locator("..")).toHaveCSS("opacity", "1");
    expect((await remove.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await remove.tap();
    await expect(kept).toHaveCount(0);
    const undo = page.getByRole("button", { name: "Desfazer" });
    await expect(undo).toBeInViewport({ ratio: 1 });
    await undo.tap();
    await expect(kept).toHaveCount(1);
    const files = page.locator("label").filter({ hasText: "Com anexo" });
    expect((await files.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const root = page.getByTestId("chat-favorites");
    expect(await root.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
  });
});
