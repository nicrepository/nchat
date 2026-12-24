import { expect, test, type Page, type TestInfo } from "@playwright/test";

import {
  OTHER_USER_ID,
  OTHER_USER_NAME,
  createScenario,
  emitConversationUnread,
  installMessagingMocks,
  makeMessage,
  uniqueId,
} from "../helpers/messagingApi";

function buildScenario(testInfo: TestInfo, label: string, count = 6) {
  const targetId = uniqueId(testInfo, label);
  const at = (minute: number) => new Date(Date.UTC(2026, 6, 15, 10, minute, 0)).toISOString();
  const messages = Array.from({ length: count }, (_, i) =>
    makeMessage({
      id: `${targetId}-m-${i}`,
      sender_id: OTHER_USER_ID,
      sender_display_name: OTHER_USER_NAME,
      body_text: `Mensagem ${i + 1}`,
      created_at: at(i),
    }),
  );
  const scenario = createScenario({
    kind: "channel",
    targetId,
    targetName: "Geral",
    messages,
  });
  scenario.readCursors.set(`channel:${targetId}`, count - 1);
  return { targetId, scenario, messages };
}

function sidebarUnread(page: Page): Promise<number> {
  return page.evaluate(() => {
    const badge = document.querySelector(".chat-sidebar__unread-badge");
    if (!badge) return 0;
    return Number(/\d+/.exec(badge.getAttribute("aria-label") ?? "")?.[0] ?? Number.NaN);
  });
}

async function openMoreActionsAndMarkUnread(page: Page, messageText: string) {
  const bubble = page.locator("[data-message-id]").filter({ hasText: messageText });
  await bubble.hover();
  await bubble.getByRole("button", { name: "Mais ações" }).click();
  const menu = page.getByRole("menu", { name: "Mais ações da mensagem" });
  await expect(menu).toBeVisible();
  const box = await menu.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  if (box && viewport) {
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  }
  await menu.getByRole("menuitem", { name: "Marcar como não lida" }).click();
}

test.describe("mark conversation as unread (#1316)", () => {
  test("marks from a message, keeps unread until interaction, and resumes on typing", async ({
    page,
  }, testInfo) => {
    const { targetId, scenario } = buildScenario(testInfo, "desktop", 6);
    await installMessagingMocks(page, scenario);
    await page.goto(`/chat/channel/${targetId}`);

    await expect(page.getByText("Mensagem 6")).toBeVisible();
    await expect.poll(() => sidebarUnread(page)).toBe(0);

    await openMoreActionsAndMarkUnread(page, "Mensagem 4");

    await expect.poll(() => sidebarUnread(page)).toBe(3);
    await expect(page.getByRole("separator", { name: "Novas mensagens" })).toBeVisible();
    await expect(page.getByRole("option", { name: /Canal Geral/ })).toHaveClass(
      /chat-sidebar__nav-item--unread/,
    );
    expect(scenario.requests.unreads).toEqual([{ targetId, messageId: `${targetId}-m-3` }]);

    // Refocus / visibility events must not clear the unread state automatically.
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect.poll(() => sidebarUnread(page)).toBe(3);

    // Typing resumes automatic read advancement.
    const composer = page.locator('[contenteditable="true"]').first();
    await composer.click();
    await page.keyboard.type("ok");
    await expect.poll(() => sidebarUnread(page)).toBe(0);
  });

  test("propagates conversation.unread to another browser context without reload", async ({
    browser,
  }, testInfo) => {
    const { targetId, scenario } = buildScenario(testInfo, "multi-device", 5);
    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();
    try {
      await installMessagingMocks(pageA, scenario);
      await installMessagingMocks(pageB, scenario);
      await pageA.goto(`/chat/channel/${targetId}`);
      await pageB.goto(`/chat/channel/${targetId}`);

      await expect(pageA.getByText("Mensagem 5")).toBeVisible();
      await expect(pageB.getByText("Mensagem 5")).toBeVisible();

      await openMoreActionsAndMarkUnread(pageA, "Mensagem 3");
      await expect.poll(() => sidebarUnread(pageA)).toBe(3);

      await emitConversationUnread(pageB, { kind: "channel", targetId });
      await expect.poll(() => sidebarUnread(pageB)).toBe(3);
      await expect(pageB.getByRole("option", { name: /Canal Geral/ })).toHaveClass(
        /chat-sidebar__nav-item--unread/,
      );
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });

  test("shows an error notice when POST .../unread fails", async ({ page }, testInfo) => {
    const { targetId, scenario } = buildScenario(testInfo, "error", 4);
    scenario.markUnreadStatus = 500;
    await installMessagingMocks(page, scenario);
    await page.goto(`/chat/channel/${targetId}`);

    await expect(page.getByText("Mensagem 4")).toBeVisible();
    await openMoreActionsAndMarkUnread(page, "Mensagem 2");

    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: /Não foi possível marcar a conversa como não lida/ }),
    ).toBeVisible();
    await expect.poll(() => sidebarUnread(page)).toBe(0);
  });

  test("fits desktop menu inside narrow viewport without horizontal overflow", async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { targetId, scenario } = buildScenario(testInfo, "mobile", 4);
    await installMessagingMocks(page, scenario);
    await page.goto(`/chat/channel/${targetId}`);

    await expect(page.getByText("Mensagem 4")).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
  });
});
