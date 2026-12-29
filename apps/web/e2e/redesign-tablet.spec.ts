import { expect, test, type Page, type TestInfo } from "@playwright/test";

import {
  createScenario,
  installMessagingMocks,
  makeMessage,
  OTHER_USER_ID,
  OTHER_USER_NAME,
  uniqueId,
} from "./helpers/messagingApi";

/**
 * The redesign on a tablet (issue #1391): the list stays beside the
 * conversation, the details open over the page, and turning it loses nothing.
 */
const portrait = { width: 834, height: 1112 };
const landscape = { width: 1112, height: 834 };
test.use({ viewport: portrait, hasTouch: true, isMobile: true });

async function open(page: Page, testInfo: TestInfo) {
  const targetId = uniqueId(testInfo, "tablet");
  const messages = Array.from({ length: 40 }, (_, index) =>
    makeMessage({
      id: `${targetId}-${index}`,
      sender_id: OTHER_USER_ID,
      body_text: `Mensagem ${index}`,
      created_at: new Date(Date.UTC(2026, 0, 1, 9, index)).toISOString(),
    }),
  );
  await installMessagingMocks(
    page,
    createScenario({ kind: "channel", targetId, targetName: "Redesenho", messages }),
  );
  await page.goto(`/chat/channel/${targetId}?visual=novo`);
  await expect(page.getByText("Mensagem 39", { exact: true })).toBeVisible();
}

const sidebar = (page: Page) => page.getByTestId("chat-sidebar");
const details = (page: Page) => page.getByTestId("chat-conversation-details");
const detailsButton = (page: Page) => page.getByTestId("chat-details-toggle");
const field = (page: Page) => page.getByTestId("chat-composer-input");

for (const width of [768, 834, 1023]) {
  test(`at ${width} the list stays beside the conversation`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1024 });
    await open(page, testInfo);
    const list = (await sidebar(page).boundingBox())!;
    const composer = (await page.getByTestId("chat-composer-box").boundingBox())!;
    expect(composer.x).toBeGreaterThanOrEqual(list.x + list.width);
    await expect(page.getByRole("button", { name: "Conversas" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Voltar" })).toHaveCount(0);

    await page.getByRole("option", { name: new RegExp(OTHER_USER_NAME) }).tap();
    await expect(page).toHaveURL(/\/chat\/dm\//);
    await expect(sidebar(page)).toBeVisible();
  });

  test(`at ${width} every tool of the message is a finger wide, in one row`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 1024 });
    await open(page, testInfo);
    const bar = page.locator(".chat-msg-area__composer-bar");
    const boxes = [];
    for (const button of await bar.getByRole("button").all()) {
      boxes.push((await button.boundingBox())!);
    }
    expect(boxes.length).toBeGreaterThanOrEqual(10);
    for (const box of boxes) {
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    expect(new Set(boxes.map((box) => Math.round(box.y))).size).toBe(1);
  });
}

test("the formats that do not fit are one button away", async ({ page }, testInfo) => {
  await open(page, testInfo);
  await field(page).tap();
  const more = page.getByRole("button", { name: "Mais opções de formatação" });
  await more.tap();
  const menu = page.getByRole("dialog", { name: "Mais opções de formatação" });
  const above = (await menu.boundingBox())!;
  expect(above.y + above.height).toBeLessThanOrEqual((await more.boundingBox())!.y);
  await menu.getByRole("button", { name: "Lista ordenada" }).tap();
  await expect(menu).toBeHidden();
  await expect(field(page)).toBeFocused();
  await page.keyboard.type("primeiro");
  await expect(field(page).locator("ol li")).toHaveText("primeiro");
});

test("the details cover the page, which waits out of reach", async ({ page }, testInfo) => {
  await open(page, testInfo);
  await detailsButton(page).tap();
  await expect(details(page)).toBeVisible();
  // Still there to be seen, and to come back to.
  await expect(page.getByText("Mensagem 39", { exact: true })).toBeVisible();
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press("Tab");
    const reached = await page.evaluate(() =>
      Boolean(document.activeElement?.closest(".chat-sidebar, .chat-msg-area__conversation")),
    );
    expect(reached).toBe(false);
  }

  // A tap on the page closes the panel, and presses nothing under it.
  const url = page.url();
  const other = (await page
    .getByTestId("chat-sidebar")
    .getByText(OTHER_USER_NAME)
    .first()
    .boundingBox())!;
  await page.touchscreen.tap(other.x + 5, other.y + 5);
  await expect(details(page)).toHaveCount(0);
  expect(page.url()).toBe(url);
  await expect(detailsButton(page)).toBeFocused();

  await detailsButton(page).tap();
  await page.keyboard.press("Escape");
  await expect(details(page)).toHaveCount(0);
  await expect(detailsButton(page)).toBeFocused();
});

test("turning the tablet keeps the draft, the place and the open panel", async ({
  page,
}, testInfo) => {
  await open(page, testInfo);
  await field(page).tap();
  await page.keyboard.type("rascunho");
  await page.getByText("Mensagem 12", { exact: true }).scrollIntoViewIfNeeded();
  await detailsButton(page).tap();
  await page.setViewportSize(landscape);
  await expect(details(page)).toBeVisible();
  await page.setViewportSize(portrait);
  await expect(details(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(field(page)).toHaveText("rascunho");
  await expect(page.getByText("Mensagem 12", { exact: true })).toBeInViewport();
  await field(page).tap();
  await expect(field(page)).toBeFocused();
});

test("nothing of the page stays blocked when the panel is turned into a phone", async ({
  page,
}, testInfo) => {
  await open(page, testInfo);
  await detailsButton(page).tap();
  await expect(details(page)).toBeVisible();
  await page.setViewportSize({ width: 480, height: 834 });
  await expect(details(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(details(page)).toHaveCount(0);
  await field(page).tap();
  await expect(field(page)).toBeFocused();
});
