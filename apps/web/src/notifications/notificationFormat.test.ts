import { describe, expect, it } from "vitest";

import type { NotificationItem } from "./notificationCenterApi";
import {
  formatRelativeNotificationTime,
  groupNotificationsByDay,
  notificationContextLabel,
  notificationDestination,
  notificationKindMeta,
  notificationPreviewText,
} from "./notificationFormat";

function item(overrides: Partial<NotificationItem> = {}): NotificationItem {
  return {
    id: "n-1",
    kind: "mention",
    priority: "normal",
    sourceType: "message",
    messageId: "m-1",
    occurredAt: "2026-01-10T12:00:00Z",
    readAt: null,
    ...overrides,
  };
}

describe("notificationFormat", () => {
  it("builds deep-link destinations targeting channel or DM and exact message", () => {
    expect(notificationDestination(item({ channelId: "ch 1", messageId: "msg/2" }))).toBe(
      "/chat/channel/ch%201?message=msg%2F2",
    );
    expect(notificationDestination(item({ dmConversationId: "dm-1", messageId: "m-9" }))).toBe(
      "/chat/dm/dm-1?message=m-9",
    );
    expect(notificationDestination(item({ channelId: "ch-1", messageId: "" }))).toBe(
      "/chat/channel/ch-1",
    );
    expect(notificationDestination(item())).toBeNull();
  });

  it("formats kind metadata, context labels, and preview fallbacks cleanly", () => {
    expect(notificationKindMeta("mention", "high")).toMatchObject({
      icon: "alternate_email",
      verb: "mencionou você",
      isUrgent: true,
    });
    expect(notificationKindMeta("unknown", "low")).toMatchObject({
      icon: "notifications",
      label: "Atividade relevante",
      isUrgent: false,
    });

    expect(notificationContextLabel(item({ conversationName: "#geral" }))).toBe("em #geral");
    expect(notificationContextLabel(item({ channelId: "ch-1" }))).toBe("em um canal");
    expect(notificationContextLabel(item({ dmConversationId: "dm-1", isGroupDm: true }))).toBe(
      "em um grupo",
    );
    expect(notificationContextLabel(item({ dmConversationId: "dm-1" }))).toBe("em mensagem direta");
    expect(notificationContextLabel(item())).toBe("");

    expect(notificationPreviewText(item({ bodyPreview: "Oi time!", hasAttachments: true }))).toBe(
      "Oi time!",
    );
    expect(notificationPreviewText(item({ hasAttachments: true }))).toBe("Enviou um anexo");
    expect(notificationPreviewText(item({ bodyPreview: "segredo", messageRemoved: true }))).toBe(
      "Mensagem removida",
    );
    expect(notificationPreviewText(item({ kind: "reply" }))).toBe(
      "Nova resposta para sua mensagem",
    );
  });

  it("formats relative timestamps and groups items by Hoje, Ontem, and Anteriores", () => {
    const now = new Date(2026, 0, 10, 14, 30, 0);
    const justNow = new Date(2026, 0, 10, 14, 29, 40).toISOString();
    const minsAgo = new Date(2026, 0, 10, 14, 15, 0).toISOString();
    const hoursAgo = new Date(2026, 0, 10, 11, 30, 0).toISOString();
    const yesterday = new Date(2026, 0, 9, 18, 5, 0).toISOString();
    const older = new Date(2026, 0, 5, 9, 0, 0).toISOString();

    expect(formatRelativeNotificationTime(justNow, now)).toBe("agora");
    expect(formatRelativeNotificationTime(minsAgo, now)).toBe("há 15 min");
    expect(formatRelativeNotificationTime(hoursAgo, now)).toBe("há 3 h");
    expect(formatRelativeNotificationTime(yesterday, now)).toMatch(/^ontem \d{2}:\d{2}$/);
    expect(formatRelativeNotificationTime(older, now)).toMatch(/^\d{2}\/\d{2} \d{2}:\d{2}$/);
    expect(formatRelativeNotificationTime("bad-date", now)).toBe("");

    const groups = groupNotificationsByDay(
      [
        item({ id: "t1", occurredAt: minsAgo }),
        item({ id: "y1", occurredAt: yesterday }),
        item({ id: "e1", occurredAt: older }),
        item({ id: "e2", occurredAt: "bad" }),
      ],
      now,
    );
    expect(groups.map((g) => [g.label, g.items.map((x) => x.id)])).toEqual([
      ["Hoje", ["t1"]],
      ["Ontem", ["y1"]],
      ["Anteriores", ["e1", "e2"]],
    ]);
  });
});
