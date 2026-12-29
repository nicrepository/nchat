import { expect, test, type Page, type TestInfo } from "@playwright/test";

import {
  CURRENT_USER_ID,
  CURRENT_USER_NAME,
  OTHER_USER_ID,
  OTHER_USER_NAME,
  createScenario,
  emitConversationUnread,
  installMessagingMocks,
  makeMessage,
  uniqueId,
} from "../helpers/messagingApi";

const MENTIONING = [2, 4];

/** Six messages, two of which mention the viewer; nothing unread yet. */
function buildScenario(testInfo: TestInfo, label: string) {
  const targetId = uniqueId(testInfo, label);
  const messages = Array.from({ length: 6 }, (_, i) =>
    makeMessage({
      id: `${targetId}-m-${i}`,
      sender_id: OTHER_USER_ID,
      sender_display_name: OTHER_USER_NAME,
      body_format: "v3",
      body_text: MENTIONING.includes(i)
        ? `@[${CURRENT_USER_NAME}](mention:user:${CURRENT_USER_ID}) aviso ${i + 1}`
        : `Mensagem ${i + 1}`,
      created_at: new Date(Date.UTC(2026, 6, 15, 10, i)).toISOString(),
    }),
  );
  const scenario = createScenario({ kind: "channel", targetId, targetName: "Geral", messages });
  scenario.readCursors.set(`channel:${targetId}`, messages.length - 1);
  scenario.countsMentions = true;
  return { targetId, scenario };
}

const channelRow = (page: Page) => page.getByRole("option", { name: /Canal Geral/ });

async function markUnread(page: Page, text: string) {
  const bubble = page.locator("[data-message-id]").filter({ hasText: text });
  await bubble.hover();
  await bubble.getByRole("button", { name: "Mais ações" }).click();
  await page.getByRole("menuitem", { name: "Marcar como não lida" }).click();
}

test.describe("unread mention count (#1393)", () => {
  test("is the same on every device, through marking unread and reading", async ({
    browser,
  }, testInfo) => {
    const { targetId, scenario } = buildScenario(testInfo, "mentions");
    const contexts = await Promise.all([1, 2, 3].map(() => browser.newContext()));
    try {
      const [pageA, pageB] = await Promise.all(
        contexts.slice(0, 2).map((context) => context.newPage()),
      );
      for (const page of [pageA, pageB]) {
        await installMessagingMocks(page, scenario);
        await page.goto(`/chat/channel/${targetId}`);
        await expect(page.getByText("Mensagem 6")).toBeVisible();
        await expect(channelRow(page).getByLabel(/não lida/)).toHaveCount(0);
      }

      await markUnread(pageA, "Mensagem 2");
      await emitConversationUnread(pageB, { kind: "channel", targetId });
      for (const page of [pageA, pageB]) {
        await expect(channelRow(page).getByLabel("2 menções não lidas")).toHaveText("@2");
        await expect(channelRow(page).getByLabel("5 não lidas")).toHaveText("5");
      }

      // A device that starts afterwards, on the home, shows the same.
      const pageC = await contexts[2].newPage();
      await installMessagingMocks(pageC, scenario);
      await pageC.goto("/chat");
      await expect(channelRow(pageC).getByLabel("2 menções não lidas")).toHaveText("@2");

      // Open there too, the second device does not read it by itself (#1416)...
      await pageB.getByRole("link", { name: /favoritos$/i }).click();
      await expect(channelRow(pageB).getByLabel("2 menções não lidas")).toHaveText("@2");
      expect(scenario.requests.reads).toEqual([]);

      // ...and reading is what clears it.
      await pageA.locator('[contenteditable="true"]').first().click();
      await pageA.keyboard.type("ok");
      await expect(channelRow(pageA).getByLabel(/não lida/)).toHaveCount(0);
      expect(scenario.readCursors.get(`channel:${targetId}`)).toBe(5);
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
    }
  });

  test("keeps the single badge on a server that does not count mentions", async ({
    page,
  }, testInfo) => {
    const { targetId, scenario } = buildScenario(testInfo, "older-server");
    scenario.countsMentions = false;
    await installMessagingMocks(page, scenario);
    await page.goto(`/chat/channel/${targetId}`);
    await expect(page.getByText("Mensagem 6")).toBeVisible();

    await markUnread(page, "Mensagem 2");
    await expect(channelRow(page).getByLabel("5 não lidas")).toHaveText("5");
    await expect(channelRow(page).getByLabel(/menç/)).toHaveCount(0);
  });
});
