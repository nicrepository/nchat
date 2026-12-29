import { expect, test, type Page } from "@playwright/test";

import {
  CURRENT_USER_ID,
  OTHER_USER_ID,
  OTHER_USER_NAME,
  createScenario,
  emitMessageCreated,
  fillComposer,
  installMessagingMocks,
  makeMessage,
  messageBubble,
  uniqueId,
} from "./helpers/messagingApi";
import { openConversationList, redesign } from "./helpers/look";

const COMPACT_DESKTOP = { width: 1080, height: 800 };
const PHONE = { width: 390, height: 844 };

interface MockNotification {
  id: string;
  kind: string;
  priority: "high" | "normal" | "low";
  source_type: string;
  message_id: string;
  channel_id?: string;
  dm_conversation_id?: string;
  occurred_at: string;
  read_at: string | null;
  sender_id?: string;
  sender_display_name?: string;
  conversation_name?: string;
  body_preview?: string;
}

async function installNotificationCenterRoutes(page: Page, initial: MockNotification[]) {
  const items = initial.map((item) => ({ ...item }));

  const summaryPayload = () => {
    const unread = items.filter((item) => item.read_at === null);
    return {
      data: {
        unread_count: unread.length,
        by_priority: {
          high: unread.filter((item) => item.priority === "high").length,
          normal: unread.filter((item) => item.priority === "normal").length,
          low: unread.filter((item) => item.priority === "low").length,
        },
      },
    };
  };

  await page.route("**/api/notifications/summary", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(summaryPayload()),
    });
  });

  await page.route("**/api/notifications/read-all", async (route) => {
    const now = new Date().toISOString();
    let marked = 0;
    for (const item of items) {
      if (item.read_at === null) {
        item.read_at = now;
        marked += 1;
      }
    }
    const summary = summaryPayload().data;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { marked_count: marked, ...summary } }),
    });
  });

  await page.route("**/api/notifications/*/read", async (route) => {
    const url = new URL(route.request().url());
    const parts = url.pathname.split("/");
    const id = parts[parts.length - 2] ?? "";
    const target = items.find((item) => item.id === id);
    if (!target) {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "not_found", message: "not found" } }),
      });
      return;
    }
    target.read_at = target.read_at ?? new Date().toISOString();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(summaryPayload()),
    });
  });

  await page.route(/\/api\/notifications(\?.*)?$/, async (route) => {
    const url = new URL(route.request().url());
    const unreadOnly = url.searchParams.get("unread_only") === "true";
    const visible = unreadOnly ? items.filter((item) => item.read_at === null) : items;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { notifications: visible } }),
    });
  });

  return { items };
}

test.describe("acesso permanente a notificacoes na sidebar (#796)", () => {
  test("navega da conversa para Notificacoes sem reload, mostra remetente/previa, some ao ler e abre mensagem exata", async ({
    page,
  }, testInfo) => {
    const targetId = uniqueId(testInfo, "dm");
    const messages = Array.from({ length: 30 }, (_, index) =>
      makeMessage({
        id: `${targetId}-m-${index}`,
        sender_id: OTHER_USER_ID,
        sender_display_name: OTHER_USER_NAME,
        body_text: `Mensagem historica ${index}`,
        created_at: new Date(Date.UTC(2026, 0, 1, 10, index)).toISOString(),
      }),
    );

    const scenario = createScenario({
      kind: "dm",
      targetId,
      targetName: OTHER_USER_NAME,
      messages,
    });
    await installMessagingMocks(page, scenario);
    const { items } = await installNotificationCenterRoutes(page, [
      {
        id: "notif-1",
        kind: "mention",
        priority: "high",
        source_type: "message",
        message_id: messages[29].id,
        dm_conversation_id: targetId,
        occurred_at: "2026-01-01T10:30:00Z",
        read_at: null,
        sender_id: OTHER_USER_ID,
        sender_display_name: OTHER_USER_NAME,
        body_preview: "Mensagem historica 29",
      },
      {
        id: "notif-2",
        kind: "direct_message",
        priority: "normal",
        source_type: "message",
        message_id: messages[1].id,
        dm_conversation_id: targetId,
        occurred_at: "2026-01-01T10:31:00Z",
        read_at: null,
        sender_id: OTHER_USER_ID,
        sender_display_name: OTHER_USER_NAME,
        body_preview: "Mensagem historica 1",
      },
    ]);

    await page.goto(`/chat/dm/${targetId}`);
    await expect(messageBubble(page, messages[29].id)).toBeVisible();

    // Mark document so any full reload is detected.
    await page.evaluate(() => {
      (window as unknown as { __sameDoc?: boolean }).__sameDoc = true;
    });

    const bellLink = page.getByTestId("sidebar-notifications-link");
    await expect(bellLink).toBeVisible();
    await expect(page.getByTestId("sidebar-notifications-badge")).toHaveText("2");

    // Create draft and scroll up inside the conversation.
    await fillComposer(page, "rascunho preservado #796");
    const listScroller = page.locator(".chat-msg-area__list");
    await listScroller.evaluate((el) => {
      el.scrollTop = 120;
    });
    const scrollBefore = await listScroller.evaluate((el) => el.scrollTop);

    // Navigate via SPA to Notifications.
    await bellLink.click();
    await expect(page).toHaveURL(/\/notifications$/);
    await expect(bellLink).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("notifications-center-page")).toBeVisible();
    // Opening Notifications does not automatically clear the badge.
    await expect(page.getByTestId("sidebar-notifications-badge")).toHaveText("2");

    // Sender and message preview are shown cleanly.
    await expect(page.getByTestId("notification-item-notif-1")).toContainText(OTHER_USER_NAME);
    await expect(page.getByTestId("notification-item-notif-1")).toContainText(
      "Mensagem historica 29",
    );

    // Quick-dismiss removes item immediately from Não lidas and updates badge.
    await page
      .getByTestId("notification-item-notif-2")
      .getByRole("button", { name: "Marcar como lida" })
      .click();
    await expect(page.getByTestId("notification-item-notif-2")).toHaveCount(0);
    await expect(page.getByTestId("sidebar-notifications-badge")).toHaveText("1");

    // Clicking the notification row marks it read AND navigates directly to conversation + message.
    await page
      .getByTestId("notification-item-notif-1")
      .locator(".notifications-center__row-main")
      .click();
    await expect
      .poll(() => {
        const parsed = new URL(page.url());
        return `${parsed.pathname}${parsed.search}`;
      })
      .toBe(`/chat/dm/${targetId}?message=${encodeURIComponent(messages[29].id)}`);
    await expect(page.getByTestId("sidebar-notifications-badge")).toHaveCount(0);
    await expect(page.getByTestId("chat-composer-input")).toHaveText("rascunho preservado #796");
    expect(
      await page.evaluate(() => (window as unknown as { __sameDoc?: boolean }).__sameDoc === true),
    ).toBe(true);

    // Scroll check on a clean round-trip without message jump overriding position.
    await bellLink.click();
    await expect(page).toHaveURL(/\/notifications$/);
    await expect(page.getByTestId("notifications-center-empty")).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId("chat-composer-input")).toHaveText("rascunho preservado #796");
    const scrollAfter = await listScroller.evaluate((el) => el.scrollTop);
    expect(Math.abs(scrollAfter - scrollBefore)).toBeLessThan(1200);

    // Realtime notification arrives and badge increments without reload.
    items.push({
      id: "notif-3",
      kind: "direct_message",
      priority: "normal",
      source_type: "message",
      message_id: `${targetId}-rt`,
      dm_conversation_id: targetId,
      occurred_at: "2026-01-01T10:35:00Z",
      read_at: null,
      sender_id: OTHER_USER_ID,
      sender_display_name: OTHER_USER_NAME,
      body_preview: "nova mensagem relevante em realtime",
    });
    await emitMessageCreated(page, scenario, {
      kind: "dm",
      targetId,
      message: {
        ...makeMessage({
          id: `${targetId}-rt`,
          sender_id: OTHER_USER_ID,
          sender_display_name: OTHER_USER_NAME,
          body_text: "nova mensagem relevante em realtime",
        }),
        dm_conversation_id: targetId,
        workspace_id: "e2e-workspace",
        notification_policy: {
          policy_version: 4,
          in_app: "allow",
          sound: "allow",
          web_push: "allow",
          sound_class: "direct",
          named_user_ids: [CURRENT_USER_ID],
        },
      } as ReturnType<typeof makeMessage>,
    });
    await expect(page.getByTestId("sidebar-notifications-badge")).toHaveText("1");
  });

  test("permanece visivel com scroll em desktop compacto, funciona em mobile drawer e por teclado", async ({
    page,
  }, testInfo) => {
    const targetId = uniqueId(testInfo, "dm");
    const scenario = createScenario({
      kind: "dm",
      targetId,
      targetName: OTHER_USER_NAME,
      messages: [
        makeMessage({
          id: `${targetId}-m1`,
          sender_id: OTHER_USER_ID,
          sender_display_name: OTHER_USER_NAME,
          body_text: "oi",
        }),
      ],
    });
    await installMessagingMocks(page, scenario);
    await installNotificationCenterRoutes(page, [
      {
        id: "notif-k1",
        kind: "mention",
        priority: "high",
        source_type: "message",
        message_id: `${targetId}-m1`,
        dm_conversation_id: targetId,
        occurred_at: "2026-01-01T10:30:00Z",
        read_at: null,
        sender_id: OTHER_USER_ID,
        sender_display_name: OTHER_USER_NAME,
        body_preview: "oi",
      },
    ]);

    await page.setViewportSize(COMPACT_DESKTOP);
    await page.goto(`/chat/dm/${targetId}`);
    const bellLink = page.getByTestId("sidebar-notifications-link");
    await expect(bellLink).toBeVisible();
    await expect(page.getByTestId("sidebar-notifications-badge")).toHaveText("1");

    // Keyboard activation without mouse.
    await bellLink.focus();
    await expect(bellLink).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/notifications$/);

    // Mobile drawer: open drawer, tap Notifications, navigate and close drawer.
    await page.setViewportSize(PHONE);
    await page.goto(`/chat/dm/${targetId}`);
    await openConversationList(page);
    if (redesign) {
      // On a phone the redesign keeps them in the bottom bar.
      await page
        .getByTestId("phone-tabs")
        .getByRole("link", { name: /^Avisos.*1/ })
        .click();
    } else {
      await expect(bellLink).toBeVisible();
      await expect(page.getByTestId("sidebar-notifications-badge")).toHaveText("1");
      await bellLink.click();
    }
    await expect(page).toHaveURL(/\/notifications$/);
    await expect(page.getByTestId("chat-sidebar")).toBeHidden();
  });
});
