import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockAuthenticatedFetch } = vi.hoisted(() => ({
  mockAuthenticatedFetch: vi.fn(),
}));

vi.mock("../lib/authClient", () => ({
  authenticatedFetch: (...args: unknown[]) => mockAuthenticatedFetch(...args),
}));

import {
  fetchNotificationItems,
  fetchNotificationSummary,
  markAllNotificationsRead,
  markNotificationRead,
  sanitizeNotificationCount,
} from "./notificationCenterApi";

describe("notificationCenterApi", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("sanitizes invalid and negative counts to zero", () => {
    expect(sanitizeNotificationCount(-5)).toBe(0);
    expect(sanitizeNotificationCount(Number.NaN)).toBe(0);
    expect(sanitizeNotificationCount("7")).toBe(0);
    expect(sanitizeNotificationCount(7.9)).toBe(7);
  });

  it("fetches and normalizes summary counts", async () => {
    mockAuthenticatedFetch.mockResolvedValue({
      data: {
        unread_count: 12,
        by_priority: { high: 4, normal: 6, low: 2 },
      },
    });

    const summary = await fetchNotificationSummary();
    expect(mockAuthenticatedFetch).toHaveBeenCalledWith(
      "/api/notifications/summary",
      expect.objectContaining({ method: "GET" }),
    );
    expect(summary).toEqual({
      unreadCount: 12,
      byPriority: { high: 4, normal: 6, low: 2 },
    });
  });

  it("fetches notification items with optional limit and unread_only query params", async () => {
    mockAuthenticatedFetch.mockResolvedValue({
      data: {
        notifications: [
          {
            id: "n-1",
            kind: "mention",
            priority: "high",
            source_type: "message",
            message_id: "m-1",
            channel_id: "ch-1",
            occurred_at: "2026-01-01T10:00:00Z",
            read_at: null,
            sender_id: "user-2",
            sender_display_name: "Alice Silva",
            sender_avatar_url: "/api/files/avatar.png",
            conversation_name: "#geral",
            body_preview: "Ei @Bob, confira isso",
            has_attachments: true,
          },
          {
            id: "n-2",
            kind: "direct_message",
            priority: "weird",
            message_id: "m-2",
            dm_conversation_id: "dm-1",
            occurred_at: "2026-01-01T09:00:00Z",
            read_at: "2026-01-01T09:05:00Z",
            sender_avatar_url: "https://evil.example/avatar.png",
            is_group_dm: true,
            message_removed: true,
          },
        ],
      },
    });

    const result = await fetchNotificationItems({ limit: 15, unreadOnly: true });
    expect(mockAuthenticatedFetch).toHaveBeenCalledWith(
      "/api/notifications?limit=15&unread_only=true",
      expect.objectContaining({ method: "GET" }),
    );
    expect(result.notifications).toHaveLength(2);
    expect(result.notifications[0]).toMatchObject({
      id: "n-1",
      priority: "high",
      channelId: "ch-1",
      readAt: null,
      senderId: "user-2",
      senderDisplayName: "Alice Silva",
      senderAvatarUrl: "/api/files/avatar.png",
      conversationName: "#geral",
      bodyPreview: "Ei @Bob, confira isso",
      hasAttachments: true,
    });
    expect(result.notifications[1]).toMatchObject({
      id: "n-2",
      priority: "normal",
      sourceType: "message",
      dmConversationId: "dm-1",
      senderAvatarUrl: undefined,
      isGroupDm: true,
      messageRemoved: true,
    });

    mockAuthenticatedFetch.mockResolvedValue({});
    const empty = await fetchNotificationItems();
    expect(mockAuthenticatedFetch).toHaveBeenLastCalledWith(
      "/api/notifications",
      expect.objectContaining({ method: "GET" }),
    );
    expect(empty.notifications).toEqual([]);
  });

  it("marks one notification read and all notifications read", async () => {
    mockAuthenticatedFetch.mockResolvedValueOnce({
      data: { unread_count: 3, by_priority: { high: 1, normal: 2, low: 0 } },
    });
    const one = await markNotificationRead("notif/1");
    expect(mockAuthenticatedFetch).toHaveBeenCalledWith(
      "/api/notifications/notif%2F1/read",
      expect.objectContaining({ method: "POST" }),
    );
    expect(one.unreadCount).toBe(3);

    mockAuthenticatedFetch.mockResolvedValueOnce({
      data: { marked_count: 3, unread_count: 0, by_priority: { high: 0, normal: 0, low: 0 } },
    });
    const all = await markAllNotificationsRead();
    expect(mockAuthenticatedFetch).toHaveBeenCalledWith(
      "/api/notifications/read-all",
      expect.objectContaining({ method: "POST" }),
    );
    expect(all).toEqual({
      markedCount: 3,
      summary: { unreadCount: 0, byPriority: { high: 0, normal: 0, low: 0 } },
    });
  });
});
