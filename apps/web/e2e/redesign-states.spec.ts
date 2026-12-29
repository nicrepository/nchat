import { expect, test, type Page } from "@playwright/test";

import {
  OTHER_USER_ID,
  createScenario,
  dropWebSocket,
  installMessagingMocks,
  makeMessage,
  messageBubble,
  uniqueId,
} from "./helpers/messagingApi";

/**
 * Empty, loading, failed and disconnected, with the redesign on (issue #1389).
 * The rules of the notice are unit tested over the real socket; here is what
 * the whole application does with them.
 */

async function openChannel(page: Page, targetId: string) {
  const message = makeMessage({
    id: `${targetId}-m1`,
    sender_id: OTHER_USER_ID,
    body_text: "antes da queda",
  });
  const scenario = createScenario({
    kind: "channel",
    targetId,
    targetName: "Redesenho",
    messages: [message],
  });
  await installMessagingMocks(page, scenario);
  await page.goto(`/chat/channel/${targetId}?visual=novo`);
  await expect(messageBubble(page, message.id)).toBeVisible();
}

for (const width of [1440, 360]) {
  test(`at ${width}px a lost network is said once, and forgotten when it returns`, async ({
    page,
    context,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await openChannel(page, uniqueId(testInfo, "queda"));
    const notice = page.getByTestId("connection-notice");

    await context.setOffline(true);
    await dropWebSocket(page);
    await expect(notice).toContainText("Sem internet");
    await expect(notice).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("chat-realtime-error")).toHaveCount(0);
    // The reader's own state is not claimed while nobody can be told about it.
    const own = page.locator(".chat-sidebar__user-presence-label");
    await expect(own).toHaveText("Status indisponível");

    await context.setOffline(false);
    await expect(notice).toBeEmpty();
    await expect(own).not.toHaveText("Status indisponível");
  });
}

test("Tab starts at the way to the conversation and follows the screen", async ({
  page,
}, testInfo) => {
  await openChannel(page, uniqueId(testInfo, "teclado"));
  // From the top of the document, wherever the conversation put the focus.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const skip = page.getByRole("button", { name: "Ir para a conversa" });
  await expect(skip).not.toBeInViewport();
  await skip.focus();
  await expect(skip).toBeInViewport({ ratio: 1 });

  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Nchat" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Nova conversa" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: /^Buscar/ })).toBeFocused();

  await skip.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
  await page.keyboard.press("Tab");
  const header = page.getByTestId("chat-msg-header");
  await expect(header.locator(":focus")).toHaveCount(1);
});

for (const width of [1280, 360]) {
  test(`the empty home starts a conversation at ${width}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 780 });
    const targetId = uniqueId(testInfo, "inicio");
    await installMessagingMocks(
      page,
      createScenario({ kind: "channel", targetId, targetName: "Redesenho", messages: [] }),
    );
    await page.goto("/chat?visual=novo");
    // On a phone the home is the list itself (issue #1390), with its own button.
    const start = page
      .getByTestId(width < 768 ? "chat-sidebar" : "chat-placeholder")
      .getByRole("button", { name: "Nova conversa" });
    await start.click();
    await expect(page.getByRole("dialog", { name: "Nova conversa" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(start).toBeFocused();
  });
}
