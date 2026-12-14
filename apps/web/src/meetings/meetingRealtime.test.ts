/**
 * meetingRealtime tests (issue #1056).
 *
 * The shared chatSocket is real and only WebSocket is faked, so these prove the
 * store rides the tab's one connection. The authorized read is mocked: what is
 * under test is when the store reads and what it does with each answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../lib/api";
import { clearTokens, setTokens } from "../lib/authSession";
import { _resetChatSocket, acquireChatSocket } from "../chat/chatSocket";
import { getMeeting } from "./meetingApi";
import {
  _resetMeetingRealtime,
  getMeetingView,
  MEETING_MAX_RETRIES,
  MEETING_RATE_LIMIT_RETRY_MS,
  MEETING_REVALIDATE_INTERVAL_MS,
  MEETING_VIEW_MEMORY_LIMIT,
  refreshMeeting,
  subscribeMeeting,
} from "./meetingRealtime";
import type { MeetingSnapshot } from "./meetingTypes";

vi.mock("./meetingApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./meetingApi")>()),
  getMeeting: vi.fn(),
}));

const MEETING = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
const OTHER_MEETING = "1a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
const CHANNEL = "22222222-2222-4222-8222-222222222222";

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.OPEN;
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  constructor() {
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.(new CloseEvent("close", { code: 1006 }));
  }
  push(frame: object) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }
}

function snapshot(overrides: Partial<MeetingSnapshot> = {}): MeetingSnapshot {
  return {
    id: MEETING,
    workspace_id: "11111111-1111-4111-8111-111111111111",
    organizer_user_id: "33333333-3333-4333-8333-333333333333",
    conversation: { kind: "channel", id: CHANNEL },
    title: "Planejamento",
    description: "",
    starts_at: "2026-11-03T13:00:00Z",
    ends_at: "2026-11-03T14:00:00Z",
    timezone: "America/Sao_Paulo",
    join_policy: "invited_only",
    status: "scheduled",
    version: 1,
    created_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-01T10:00:00Z",
    ...overrides,
  };
}

interface PendingRead {
  id: string;
  signal: AbortSignal;
  resolve: (value: MeetingSnapshot) => void;
  reject: (error: unknown) => void;
}

const reads: PendingRead[] = [];
const getMeetingMock = vi.mocked(getMeeting);

/** Resolves the oldest pending read and lets its continuation run. */
async function answer(result: MeetingSnapshot | Error) {
  const pending = reads.shift();
  if (!pending) throw new Error("no read is pending");
  if (result instanceof Error) pending.reject(result);
  else pending.resolve(result);
  await vi.waitFor(() => undefined);
  await Promise.resolve();
}

function socket(): FakeWebSocket {
  return FakeWebSocket.instances.at(-1)!;
}

function open() {
  socket().onopen?.();
}

function track(id = MEETING) {
  const listener = vi.fn();
  const release = subscribeMeeting(id, listener);
  return { listener, release };
}

const OriginalWebSocket = global.WebSocket;

beforeEach(() => {
  FakeWebSocket.instances = [];
  reads.length = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  global.WebSocket = FakeWebSocket as any;
  setTokens("test-token");
  _resetChatSocket(() => 0);
  getMeetingMock.mockImplementation(
    (id, signal) =>
      new Promise((resolve, reject) => {
        reads.push({ id, signal, resolve, reject });
      }),
  );
});

afterEach(() => {
  _resetMeetingRealtime();
  _resetChatSocket();
  vi.useRealTimers();
  global.WebSocket = OriginalWebSocket;
  clearTokens();
  vi.clearAllMocks();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});

describe("meetingRealtime", () => {
  it("reads the meeting once and then subscribes to its conversation", async () => {
    const { listener } = track();
    open();
    expect(getMeetingView(MEETING)).toEqual({ state: "loading", meeting: null });
    expect(reads).toHaveLength(1);

    await answer(snapshot());

    expect(getMeetingView(MEETING)).toEqual({ state: "ready", meeting: snapshot() });
    expect(listener).toHaveBeenCalled();
    expect(socket().sent).toContainEqual({
      type: "subscribe",
      target_type: "channel",
      target_id: CHANNEL,
    });
    expect(getMeetingMock).toHaveBeenCalledTimes(1);
  });

  it("converges to an edit or a cancel without F5", async () => {
    track();
    open();
    await answer(snapshot());

    socket().push({ type: "meeting.updated", meeting_id: MEETING.toUpperCase() });
    expect(reads).toHaveLength(1);
    await answer(snapshot({ title: "Novo", version: 2 }));
    expect(getMeetingView(MEETING).meeting?.title).toBe("Novo");

    socket().push({ type: "meeting.updated", meeting_id: MEETING });
    await answer(snapshot({ status: "cancelled", version: 3 }));
    expect(getMeetingView(MEETING)).toMatchObject({
      state: "ready",
      meeting: { status: "cancelled" },
    });
  });

  it("coalesces duplicate and out-of-order hints into one more read", async () => {
    track();
    open();
    await answer(snapshot());

    socket().push({ type: "meeting.updated", meeting_id: MEETING });
    socket().push({ type: "meeting.updated", meeting_id: MEETING });
    socket().push({ type: "meeting.updated", meeting_id: MEETING });
    expect(reads).toHaveLength(1);

    // A change committed while the first read was in flight is still read.
    await answer(snapshot({ version: 2 }));
    expect(reads).toHaveLength(1);
    await answer(snapshot({ version: 3 }));
    expect(reads).toHaveLength(0);
    expect(getMeetingView(MEETING).meeting?.version).toBe(3);
    expect(getMeetingMock).toHaveBeenCalledTimes(3);
  });

  it("never regresses to an older version", async () => {
    track();
    open();
    await answer(snapshot({ version: 4, title: "Atual" }));
    socket().push({ type: "meeting.updated", meeting_id: MEETING });
    await answer(snapshot({ version: 3, title: "Antigo" }));
    expect(getMeetingView(MEETING).meeting).toMatchObject({ version: 4, title: "Atual" });
  });

  it("applies a same-version read, as a roster change keeps the version", async () => {
    track();
    open();
    await answer(snapshot({ version: 2 }));
    socket().push({ type: "meeting.updated", meeting_id: MEETING });
    await answer(snapshot({ version: 2, updated_at: "2026-11-02T10:00:00Z" }));
    expect(getMeetingView(MEETING).meeting?.updated_at).toBe("2026-11-02T10:00:00Z");
  });

  // Issue #1058: the details' own edit or cancellation, or a 412, reads again
  // at once rather than waiting for the hint.
  it("reads a tracked meeting again on demand, coalesced like any signal", async () => {
    track();
    open();
    await answer(snapshot());
    refreshMeeting(MEETING.toUpperCase());
    refreshMeeting(MEETING);
    expect(reads).toHaveLength(1);
    await answer(snapshot({ version: 2 }));
    expect(reads).toHaveLength(1);
    await answer(snapshot({ version: 2 }));
    expect(getMeetingView(MEETING).meeting?.version).toBe(2);
    refreshMeeting(OTHER_MEETING);
    expect(reads).toHaveLength(0);
  });

  it("ignores hints for meetings it does not track and malformed frames", async () => {
    track();
    open();
    await answer(snapshot());
    socket().push({ type: "meeting.updated", meeting_id: OTHER_MEETING });
    socket().push({ type: "meeting.updated", meeting_id: 42 });
    socket().push({ type: "meeting.updated" });
    socket().push({ type: "conversation.sync_required", target_type: "user", target_id: CHANNEL });
    expect(reads).toHaveLength(0);
  });

  it("re-reads after its subscription is confirmed or a withheld delivery is reported", async () => {
    track();
    open();
    await answer(snapshot());

    socket().push({ type: "subscribed", target_type: "channel", target_id: CHANNEL });
    await answer(snapshot());
    socket().push({
      type: "conversation.sync_required",
      target_type: "channel",
      target_id: CHANNEL,
    });
    await answer(snapshot());
    socket().push({
      type: "conversation.sync_required",
      target_type: "channel",
      target_id: OTHER_MEETING,
    });
    expect(reads).toHaveLength(0);
  });

  it("reconnect converges: a missed change is read when the socket reopens", async () => {
    vi.useFakeTimers();
    track();
    open();
    await answer(snapshot());

    socket().close();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(reads).toHaveLength(0);
    open();

    expect(reads).toHaveLength(1);
    await answer(snapshot({ title: "Editada offline", version: 2 }));
    expect(getMeetingView(MEETING).meeting?.title).toBe("Editada offline");
    expect(socket().sent).toContainEqual({
      type: "subscribe",
      target_type: "channel",
      target_id: CHANNEL,
    });
  });

  it("a removed participant or unauthorized viewer converges to unavailable", async () => {
    track();
    open();
    await answer(snapshot());

    socket().push({ type: "meeting.updated", meeting_id: MEETING });
    await answer(new ApiRequestError(404, "not_found", "not found"));
    expect(getMeetingView(MEETING)).toEqual({ state: "unavailable", meeting: null });

    // Invited again: the conversation route is kept, so the next hint recovers it.
    socket().push({ type: "meeting.updated", meeting_id: MEETING });
    await answer(snapshot({ version: 2 }));
    expect(getMeetingView(MEETING).state).toBe("ready");
  });

  it("a forbidden reader is unavailable and is not retried", async () => {
    vi.useFakeTimers();
    track();
    await answer(new ApiRequestError(403, "forbidden", "forbidden"));
    await vi.advanceTimersByTimeAsync(MEETING_RATE_LIMIT_RETRY_MS);
    expect(getMeetingView(MEETING).state).toBe("unavailable");
    expect(reads).toHaveLength(0);
  });

  it("keeps the last state on a transient failure and retries with backoff", async () => {
    vi.useFakeTimers();
    track();
    open();
    await answer(snapshot());
    socket().push({ type: "meeting.updated", meeting_id: MEETING });

    await answer(new ApiRequestError(503, "service_unavailable", "down"));
    expect(getMeetingView(MEETING)).toEqual({ state: "error", meeting: snapshot() });
    expect(reads).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads).toHaveLength(1);
    await answer(snapshot({ version: 2 }));
    expect(getMeetingView(MEETING)).toMatchObject({ state: "ready", meeting: { version: 2 } });
  });

  it("stops retrying after its budget and waits for the next signal", async () => {
    vi.useFakeTimers();
    track();
    // 30s is the backoff ceiling; six of them stay short of the periodic pass.
    for (let attempt = 0; attempt <= MEETING_MAX_RETRIES; attempt++) {
      await answer(new TypeError("network"));
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(reads).toHaveLength(0);
    expect(getMeetingMock).toHaveBeenCalledTimes(MEETING_MAX_RETRIES + 1);

    document.dispatchEvent(new Event("visibilitychange"));
    expect(reads).toHaveLength(1);
  });

  it("honours the read budget after a 429 and does not retry a 401", async () => {
    vi.useFakeTimers();
    track();
    await answer(new ApiRequestError(429, "rate_limited", "slow down"));
    await vi.advanceTimersByTimeAsync(MEETING_RATE_LIMIT_RETRY_MS - 1);
    expect(reads).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toHaveLength(1);

    await answer(new ApiRequestError(401, "unauthorized", "expired"));
    // Still short of the periodic pass, which is a separate signal.
    await vi.advanceTimersByTimeAsync(2 * MEETING_RATE_LIMIT_RETRY_MS);
    expect(reads).toHaveLength(0);
    expect(getMeetingView(MEETING).state).toBe("error");
  });

  it("bounds staleness after a lost hint: visible again and the periodic pass re-read", async () => {
    vi.useFakeTimers();
    track();
    open();
    await answer(snapshot());

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(MEETING_REVALIDATE_INTERVAL_MS);
    expect(reads).toHaveLength(0);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(reads).toHaveLength(1);
    await answer(snapshot({ version: 2 }));

    await vi.advanceTimersByTimeAsync(MEETING_REVALIDATE_INTERVAL_MS);
    expect(reads).toHaveLength(1);
    await answer(snapshot({ version: 3 }));
    expect(getMeetingView(MEETING).meeting?.version).toBe(3);
  });

  it("never shows one identity's read to the next", async () => {
    track();
    open();
    const first = reads.shift()!;
    setTokens("other-account-token");

    expect(getMeetingView(MEETING)).toEqual({ state: "loading", meeting: null });
    expect(first.signal.aborted).toBe(true);
    first.resolve(snapshot({ title: "Da conta anterior" }));
    await Promise.resolve();
    expect(getMeetingView(MEETING).meeting).toBeNull();

    await answer(snapshot({ title: "Da conta atual" }));
    expect(getMeetingView(MEETING).meeting?.title).toBe("Da conta atual");
  });

  it("rides the tab's one socket and releases its interest with the last view", async () => {
    const other = acquireChatSocket({});
    const a = track();
    const b = track(OTHER_MEETING);
    expect(FakeWebSocket.instances).toHaveLength(1);
    open();
    await answer(snapshot());
    await answer(snapshot({ id: OTHER_MEETING }));

    a.release();
    a.release();
    expect(socket().sent.filter((frame) => frame["type"] === "unsubscribe")).toHaveLength(0);
    b.release();
    expect(socket().sent).toContainEqual({
      type: "unsubscribe",
      target_type: "channel",
      target_id: CHANNEL,
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    other.release();
  });

  it("aborts the read of a meeting nobody shows any more", () => {
    const view = track();
    const pending = reads[0];
    view.release();
    expect(pending.signal.aborted).toBe(true);
    expect(getMeetingView(MEETING)).toEqual({ state: "loading", meeting: null });
  });

  it("shares one read between views of the same meeting", async () => {
    const first = track();
    const second = track();
    expect(reads).toHaveLength(1);
    await answer(snapshot());
    expect(first.listener).toHaveBeenCalled();
    expect(second.listener).toHaveBeenCalled();
    first.release();
    socket().push({ type: "meeting.updated", meeting_id: MEETING });
    expect(reads).toHaveLength(1);
  });

  // Issue #1057: a card the virtualizer unmounts and mounts again.
  describe("remount", () => {
    it("shows the last confirmed view at once and revalidates it", async () => {
      const first = track();
      open();
      await answer(snapshot({ title: "Confirmada" }));
      first.release();

      track();
      expect(getMeetingView(MEETING)).toEqual({
        state: "ready",
        meeting: snapshot({ title: "Confirmada" }),
      });
      expect(reads).toHaveLength(1);
      await answer(snapshot({ title: "Editada", version: 2 }));
      expect(getMeetingView(MEETING).meeting?.title).toBe("Editada");
    });

    it("remembers that a meeting is unavailable, but never a loading or failed read", async () => {
      const hidden = track();
      open();
      await answer(new ApiRequestError(404, "not_found", "not found"));
      hidden.release();
      track();
      expect(getMeetingView(MEETING).state).toBe("unavailable");

      const pending = track(OTHER_MEETING);
      pending.release();
      track(OTHER_MEETING);
      expect(getMeetingView(OTHER_MEETING)).toEqual({ state: "loading", meeting: null });
    });

    it("does not carry a view across identities", async () => {
      const first = track();
      open();
      await answer(snapshot({ title: "Da conta anterior" }));
      first.release();
      setTokens("other-account-token");

      track();
      expect(getMeetingView(MEETING)).toEqual({ state: "loading", meeting: null });
    });

    it("is bounded: the view released longest ago is forgotten first", async () => {
      const ids = Array.from(
        { length: MEETING_VIEW_MEMORY_LIMIT + 1 },
        (_, index) => `${index.toString(16).padStart(8, "0")}-4e5f-4a6b-8c7d-0e1f2a3b4c5d`,
      );
      for (const id of ids) {
        const view = track(id);
        await answer(snapshot({ id }));
        view.release();
      }

      track(ids[0]);
      expect(getMeetingView(ids[0]).state).toBe("loading");
      track(ids[1]);
      expect(getMeetingView(ids[1]).state).toBe("ready");
    });
  });

  it("tracks nothing for an empty id", () => {
    const release = subscribeMeeting("  ", vi.fn());
    expect(reads).toHaveLength(0);
    expect(FakeWebSocket.instances).toHaveLength(0);
    release();
  });
});
