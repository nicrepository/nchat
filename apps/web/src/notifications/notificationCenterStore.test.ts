import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChatSocketListener } from "../chat/chatSocket";
import { clearTokens, setTokens } from "../lib/authSession";

const { mockFetchSummary, mockAcquireChatSocket } = vi.hoisted(() => ({
  mockFetchSummary: vi.fn(),
  mockAcquireChatSocket: vi.fn(),
}));

vi.mock("./notificationCenterApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./notificationCenterApi")>();
  return {
    ...actual,
    fetchNotificationSummary: (signal?: AbortSignal) => mockFetchSummary(signal),
  };
});

let socketListeners: ChatSocketListener[] = [];
const mockRelease = vi.fn();

vi.mock("../chat/chatSocket", () => ({
  acquireChatSocket: (listener: ChatSocketListener) => {
    mockAcquireChatSocket(listener);
    socketListeners.push(listener);
    return {
      send: vi.fn(() => true),
      isOpen: () => true,
      generation: () => 1,
      release: () => {
        mockRelease();
        socketListeners = socketListeners.filter((item) => item !== listener);
      },
    };
  },
}));

import {
  _resetNotificationCenterStore,
  applyAuthoritativeSummary,
  applyRealtimeNotificationEvent,
  clearNotificationState,
  getNotificationBadgeSnapshot,
  refreshNotificationSummary,
  setNotificationContext,
  setNotificationTelemetrySink,
  subscribeNotificationBadge,
  trackSidebarNotificationsClick,
  type NotificationTelemetryEvent,
} from "./notificationCenterStore";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeBroadcastChannel {
  static instances: FakeBroadcastChannel[] = [];
  name: string;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(name: string) {
    this.name = name;
    FakeBroadcastChannel.instances.push(this);
  }
  postMessage(data: unknown) {
    for (const peer of FakeBroadcastChannel.instances) {
      if (peer !== this && peer.name === this.name) {
        peer.onmessage?.({ data } as MessageEvent);
      }
    }
  }
  close() {
    FakeBroadcastChannel.instances = FakeBroadcastChannel.instances.filter((item) => item !== this);
  }
}

describe("notificationCenterStore", () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalBroadcast = globalThis.BroadcastChannel;

  beforeEach(() => {
    vi.clearAllMocks();
    socketListeners = [];
    FakeBroadcastChannel.instances = [];
    globalThis.WebSocket = vi.fn() as unknown as typeof WebSocket;
    globalThis.BroadcastChannel = FakeBroadcastChannel as unknown as typeof BroadcastChannel;
    setTokens("token-1");
  });

  afterEach(() => {
    _resetNotificationCenterStore();
    clearTokens();
    globalThis.WebSocket = originalWebSocket;
    globalThis.BroadcastChannel = originalBroadcast;
  });

  it("starts loading with null count instead of false 0 and settles on summary", async () => {
    const req = deferred<{
      unreadCount: number;
      byPriority: { high: number; normal: number; low: number };
    }>();
    mockFetchSummary.mockReturnValueOnce(req.promise);

    setNotificationContext("user-1", "ws-1");
    expect(getNotificationBadgeSnapshot()).toMatchObject({
      status: "loading",
      unreadCount: null,
      userId: "user-1",
      workspaceId: "ws-1",
    });

    req.resolve({ unreadCount: 7, byPriority: { high: 2, normal: 5, low: 0 } });
    await req.promise;
    await Promise.resolve();

    expect(getNotificationBadgeSnapshot()).toMatchObject({
      status: "ready",
      unreadCount: 7,
    });
  });

  it("handles fetch failures silently with error status and null badge", async () => {
    const events: NotificationTelemetryEvent[] = [];
    setNotificationTelemetrySink((e) => events.push(e));
    mockFetchSummary.mockRejectedValueOnce(new Error("network down"));

    setNotificationContext("user-1", "ws-1");
    await vi.waitFor(() => expect(getNotificationBadgeSnapshot().status).toBe("error"));

    expect(getNotificationBadgeSnapshot().unreadCount).toBeNull();
    expect(events.some((e) => e.name === "notification_summary_fetch_failed")).toBe(true);
  });

  it("deduplicates realtime events and clamps counts non-negative", async () => {
    mockFetchSummary.mockResolvedValueOnce({
      unreadCount: 1,
      byPriority: { high: 1, normal: 0, low: 0 },
    });
    setNotificationContext("user-1", "ws-1");
    await vi.waitFor(() => expect(getNotificationBadgeSnapshot().unreadCount).toBe(1));

    applyRealtimeNotificationEvent({
      type: "notification.created",
      eventId: "evt-1",
      workspaceId: "ws-1",
    });
    applyRealtimeNotificationEvent({
      type: "notification.created",
      eventId: "evt-1",
      workspaceId: "ws-1",
    });
    expect(getNotificationBadgeSnapshot().unreadCount).toBe(2);

    // Different workspace is ignored.
    applyRealtimeNotificationEvent({
      type: "notification.created",
      eventId: "evt-2",
      workspaceId: "ws-other",
    });
    expect(getNotificationBadgeSnapshot().unreadCount).toBe(2);

    applyRealtimeNotificationEvent({
      type: "notification.read",
      eventId: "evt-3",
      workspaceId: "ws-1",
    });
    applyRealtimeNotificationEvent({
      type: "notification.read",
      eventId: "evt-4",
      workspaceId: "ws-1",
    });
    applyRealtimeNotificationEvent({
      type: "notification.read",
      eventId: "evt-5",
      workspaceId: "ws-1",
    });
    expect(getNotificationBadgeSnapshot().unreadCount).toBe(0);

    applyAuthoritativeSummary({ unreadCount: 4, byPriority: { high: 1, normal: 3, low: 0 } });
    expect(getNotificationBadgeSnapshot().unreadCount).toBe(4);
    applyRealtimeNotificationEvent({
      type: "notification.read_all",
      eventId: "evt-6",
      workspaceId: "ws-1",
    });
    expect(getNotificationBadgeSnapshot().unreadCount).toBe(0);
  });

  it("prevents HTTP + WS double-counting by resyncing after in-flight fetch", async () => {
    const first = deferred<{
      unreadCount: number;
      byPriority: { high: number; normal: number; low: number };
    }>();
    mockFetchSummary
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ unreadCount: 5, byPriority: { high: 2, normal: 3, low: 0 } });

    setNotificationContext("user-1", "ws-1");
    // Realtime arrives while initial HTTP request is still in-flight.
    applyRealtimeNotificationEvent({
      type: "notification.created",
      eventId: "evt-flight",
      workspaceId: "ws-1",
    });

    first.resolve({ unreadCount: 4, byPriority: { high: 1, normal: 3, low: 0 } });
    await vi.waitFor(() => expect(mockFetchSummary).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(getNotificationBadgeSnapshot().unreadCount).toBe(5));
  });

  it("resyncs on WebSocket reconnect, tracks mismatch telemetry, and handles message.created", async () => {
    const events: NotificationTelemetryEvent[] = [];
    setNotificationTelemetrySink((e) => events.push(e));
    mockFetchSummary
      .mockResolvedValueOnce({ unreadCount: 2, byPriority: { high: 0, normal: 2, low: 0 } })
      .mockResolvedValueOnce({ unreadCount: 6, byPriority: { high: 1, normal: 5, low: 0 } })
      .mockResolvedValueOnce({ unreadCount: 7, byPriority: { high: 2, normal: 5, low: 0 } });

    setNotificationContext("user-1", "ws-1");
    await vi.waitFor(() => expect(getNotificationBadgeSnapshot().unreadCount).toBe(2));

    const listener = socketListeners[0];
    listener.onOpen?.(1); // first connect
    listener.onOpen?.(2); // reconnect -> resync
    await vi.waitFor(() => expect(getNotificationBadgeSnapshot().unreadCount).toBe(6));
    expect(
      events.some(
        (e) =>
          e.name === "notification_summary_resync_mismatch" &&
          e.previousCount === 2 &&
          e.authoritativeCount === 6,
      ),
    ).toBe(true);

    // Relevant mention message.created triggers authoritative realtime sync.
    listener.onMessage?.(
      {
        type: "message.created",
        event_id: "msg-evt-1",
        payload: {
          id: "m-1",
          workspace_id: "ws-1",
          channel_id: "ch-1",
          sender_id: "user-2",
          notification_policy: { sound_class: "direct", named_user_ids: ["user-1"] },
        },
      },
      2,
    );
    await vi.waitFor(() => expect(getNotificationBadgeSnapshot().unreadCount).toBe(7));

    // Irrelevant channel message (no mention/DM) does NOT trigger fetch.
    listener.onMessage?.(
      {
        type: "message.created",
        event_id: "msg-evt-2",
        payload: {
          id: "m-2",
          workspace_id: "ws-1",
          channel_id: "ch-1",
          sender_id: "user-2",
          notification_policy: { sound_class: "general", named_user_ids: [] },
        },
      },
      2,
    );
    expect(mockFetchSummary).toHaveBeenCalledTimes(3);

    // Direct WS notification.created, notification.read with unread_count, and DM message.created.
    listener.onMessage?.(
      { type: "notification.created", event_id: "ws-n1", workspace_id: "ws-1" },
      2,
    );
    expect(getNotificationBadgeSnapshot().unreadCount).toBe(8);

    listener.onMessage?.(
      { type: "notification.read", event_id: "ws-n2", workspace_id: "ws-1", unread_count: 3 },
      2,
    );
    expect(getNotificationBadgeSnapshot().unreadCount).toBe(3);

    mockFetchSummary.mockResolvedValueOnce({
      unreadCount: 4,
      byPriority: { high: 1, normal: 3, low: 0 },
    });
    listener.onMessage?.(
      {
        type: "message.created",
        payload: {
          id: "dm-m1",
          workspace_id: "ws-1",
          dm_conversation_id: "dm-1",
          sender_id: "user-2",
        },
      },
      2,
    );
    await vi.waitFor(() => expect(getNotificationBadgeSnapshot().unreadCount).toBe(4));
  });

  it("resyncs on realtime event after error and clears context on empty ids", async () => {
    mockFetchSummary
      .mockRejectedValueOnce(new Error("temporary"))
      .mockResolvedValueOnce({ unreadCount: 2, byPriority: { high: 0, normal: 2, low: 0 } });

    setNotificationContext("user-1", "ws-1");
    await vi.waitFor(() => expect(getNotificationBadgeSnapshot().status).toBe("error"));

    applyRealtimeNotificationEvent({
      type: "notification.created",
      eventId: "recover-1",
      workspaceId: "ws-1",
    });
    await vi.waitFor(() => expect(getNotificationBadgeSnapshot().unreadCount).toBe(2));

    setNotificationContext("", "");
    expect(getNotificationBadgeSnapshot()).toMatchObject({
      status: "idle",
      unreadCount: null,
      userId: "",
      workspaceId: "",
    });
  });

  it("clears state immediately and aborts stale requests on workspace switch and logout", async () => {
    const ws1Req = deferred<{
      unreadCount: number;
      byPriority: { high: number; normal: number; low: number };
    }>();
    const ws2Req = deferred<{
      unreadCount: number;
      byPriority: { high: number; normal: number; low: number };
    }>();
    let ws1Signal: AbortSignal | undefined;

    mockFetchSummary
      .mockImplementationOnce((signal?: AbortSignal) => {
        ws1Signal = signal;
        return ws1Req.promise;
      })
      .mockReturnValueOnce(ws2Req.promise);

    setNotificationContext("user-1", "ws-1");
    setNotificationContext("user-1", "ws-2");

    expect(ws1Signal?.aborted).toBe(true);
    expect(getNotificationBadgeSnapshot()).toMatchObject({
      status: "loading",
      unreadCount: null,
      workspaceId: "ws-2",
    });

    // Late resolution of aborted ws-1 request must be ignored.
    ws1Req.resolve({ unreadCount: 99, byPriority: { high: 99, normal: 0, low: 0 } });
    await Promise.resolve();
    expect(getNotificationBadgeSnapshot().unreadCount).toBeNull();

    ws2Req.resolve({ unreadCount: 3, byPriority: { high: 0, normal: 3, low: 0 } });
    await vi.waitFor(() => expect(getNotificationBadgeSnapshot().unreadCount).toBe(3));

    // Logout clears immediately without waiting for network.
    clearTokens();
    expect(getNotificationBadgeSnapshot()).toMatchObject({
      status: "idle",
      unreadCount: null,
      userId: "",
      workspaceId: "",
    });
    expect(mockRelease).toHaveBeenCalled();

    // Explicit clear and telemetry click.
    clearNotificationState();
    const events: NotificationTelemetryEvent[] = [];
    setNotificationTelemetrySink((e) => events.push(e));
    trackSidebarNotificationsClick();
    expect(events).toEqual([{ name: "notification_sidebar_clicked" }]);
  });

  it("converges sibling tab via BroadcastChannel and supports manual refresh", async () => {
    mockFetchSummary.mockResolvedValue({
      unreadCount: 5,
      byPriority: { high: 1, normal: 4, low: 0 },
    });
    const notifySpy = vi.fn();
    const unsub = subscribeNotificationBadge(notifySpy);

    setNotificationContext("user-1", "ws-1");
    await vi.waitFor(() => expect(getNotificationBadgeSnapshot().unreadCount).toBe(5));

    const peer = new FakeBroadcastChannel("nchat.notifications.sync.v1");
    peer.postMessage({
      type: "summary",
      workspaceId: "ws-1",
      userId: "user-1",
      unreadCount: 2,
      byPriority: { high: 0, normal: 2, low: 0 },
    });
    expect(getNotificationBadgeSnapshot().unreadCount).toBe(2);

    // Mismatched workspace from another tab is ignored.
    peer.postMessage({
      type: "summary",
      workspaceId: "ws-other",
      userId: "user-1",
      unreadCount: 88,
      byPriority: { high: 0, normal: 88, low: 0 },
    });
    expect(getNotificationBadgeSnapshot().unreadCount).toBe(2);

    await refreshNotificationSummary("manual");
    expect(getNotificationBadgeSnapshot().unreadCount).toBe(5);
    expect(notifySpy).toHaveBeenCalled();
    unsub();
  });

  it("bounds seen event ids queue at 500 entries", async () => {
    mockFetchSummary.mockResolvedValueOnce({
      unreadCount: 0,
      byPriority: { high: 0, normal: 0, low: 0 },
    });
    setNotificationContext("user-1", "ws-1");
    await vi.waitFor(() => expect(getNotificationBadgeSnapshot().status).toBe("ready"));

    for (let i = 0; i < 502; i += 1) {
      applyRealtimeNotificationEvent({
        type: "notification.created",
        eventId: `bulk-${i}`,
        workspaceId: "ws-1",
      });
    }
    expect(getNotificationBadgeSnapshot().unreadCount).toBe(502);
  });
});
