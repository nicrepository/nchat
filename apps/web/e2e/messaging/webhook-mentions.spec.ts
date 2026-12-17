import { expect, test } from "@playwright/test";

import { captureBrowserErrors, expectNoUnexpectedBrowserErrors } from "../helpers/browserErrors";
import {
  CURRENT_USER_ID,
  CURRENT_USER_NAME,
  OTHER_USER_ID,
  createScenario,
  emitMessageCreated,
  installMessagingMocks,
  makeMessage,
  messageBubble,
  uniqueId,
} from "../helpers/messagingApi";

test.describe("Menções em Webhooks de Entrada (#1341)", () => {
  test("renderiza menção validada com destaque, degrada menção não autorizada para @rótulo e preserva consistência após reload", async ({
    page,
  }, testInfo) => {
    captureBrowserErrors(page);
    const channelId = uniqueId(testInfo, "wh-mention");
    const outsiderId = "99999999-9999-4999-8999-999999999999";

    const scenario = createScenario({
      kind: "channel",
      targetId: channelId,
      targetName: "Suporte",
      messages: [makeMessage({ id: `${channelId}-m0`, body_text: "Canal de suporte ativo" })],
    });

    await installMessagingMocks(page, scenario);

    let unreadCount = 0;
    const notifications: Array<Record<string, unknown>> = [];
    await page.route("**/api/notifications/summary", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: {
            unread_count: unreadCount,
            by_priority: { high: unreadCount, normal: 0, low: 0 },
          },
        }),
      });
    });
    await page.route(/\/api\/notifications(\?.*)?$/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: { notifications } }),
      });
    });

    await page.goto(`/chat/channel/${channelId}`);
    await expect(messageBubble(page, `${channelId}-m0`)).toBeVisible();

    const msgId = `${channelId}-wh-mention`;
    unreadCount = 1;
    notifications.push({
      id: `notif-${msgId}`,
      kind: "mention",
      priority: "high",
      source_type: "message",
      message_id: msgId,
      channel_id: channelId,
      occurred_at: "2026-12-16T15:11:00.000Z",
      read_at: null,
      sender_id: "wh-nic-support",
      sender_display_name: "NIC Support",
      conversation_name: "#Suporte",
      body_preview: `Teste para @${CURRENT_USER_NAME}`,
    });

    await emitMessageCreated(page, scenario, {
      kind: "channel",
      targetId: channelId,
      message: makeMessage({
        id: msgId,
        sender_id: "wh-nic-support",
        sender_display_name: "NIC Support",
        is_integration: true,
        body_format: "v2",
        body_text: `🧪 @[${CURRENT_USER_NAME}](mention:user:${CURRENT_USER_ID}) e @[Fora](mention:user:${outsiderId}), verifique o chamado.`,
        webhook_mentions: [{ type: "user", id: CURRENT_USER_ID, label: CURRENT_USER_NAME }],
      }),
    });

    const assertRendered = async () => {
      const bubble = messageBubble(page, msgId);
      await expect(bubble).toBeVisible();
      await expect(bubble.getByTestId("chat-msg-integration-badge")).toHaveText("Integração");

      const mentionChip = bubble.locator(".rtr-mention");
      await expect(mentionChip).toHaveCount(1);
      await expect(mentionChip).toHaveText(`@${CURRENT_USER_NAME}`);
      await expect(mentionChip).toHaveAttribute("data-mention-id", CURRENT_USER_ID);
      await expect(bubble).toContainText("@Fora");
      await expect(bubble).not.toContainText("mention:user:");
    };

    await assertRendered();

    // Reload consistency (HTTP history carries webhook_mentions too).
    await page.reload();
    await assertRendered();

    // Navigate to Notification Center and confirm webhook mention notification shows integration sender name.
    await page.getByTestId("sidebar-notifications-link").click();
    await expect(page).toHaveURL(/\/notifications$/);
    await expect(page.getByTestId("notifications-center-page")).toBeVisible();
    await expect(page.getByTestId(`notification-item-notif-${msgId}`)).toContainText("NIC Support");
    await expect(page.getByTestId(`notification-item-notif-${msgId}`)).toContainText(
      `Teste para @${CURRENT_USER_NAME}`,
    );

    // Return to channel and verify another user's mention in webhook message is clickable.
    await page.goto(`/chat/channel/${channelId}`);
    const otherMsgId = `${channelId}-wh-mention-other`;
    await emitMessageCreated(page, scenario, {
      kind: "channel",
      targetId: channelId,
      message: makeMessage({
        id: otherMsgId,
        sender_id: "wh-nic-support",
        sender_display_name: "NIC Support",
        is_integration: true,
        body_format: "v2",
        body_text: `Atribuído para @[Outro](mention:user:${OTHER_USER_ID})`,
        webhook_mentions: [{ type: "user", id: OTHER_USER_ID, label: "Outro Usuário" }],
      }),
    });
    const otherChip = messageBubble(page, otherMsgId).locator(".rtr-mention");
    await expect(otherChip).toHaveText("@Outro Usuário");
    await expect(otherChip).toHaveAttribute("data-mention-clickable", "true");

    expectNoUnexpectedBrowserErrors(page);
  });
});
