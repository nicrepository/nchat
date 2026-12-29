import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConversationReadState } from "./chatApi";
import {
  createReadCursorWriter,
  READ_CURSOR_DEBOUNCE_MS,
  READ_TRANSIENT_RETRIES,
  readTargetFromKey,
  readTargetKey,
  type PendingRead,
  type ReadCursorWriter,
  type ReadTarget,
} from "./readCursorWriter";

const A: ReadTarget = { kind: "channel", targetId: "a" };
const B: ReadTarget = { kind: "dm", targetId: "b" };
const at = (n: number) => ({
  id: `m${n}`,
  createdAt: `2026-07-15T10:00:${String(n).padStart(2, "0")}Z`,
});

interface Call {
  target: ReadTarget;
  id: string | undefined;
  keepalive: boolean;
  resolve: (state?: ConversationReadState) => void;
  reject: (reason: unknown) => void;
}

function controlledSend() {
  const calls: Call[] = [];
  const send = vi.fn(
    (target: ReadTarget, id: string | undefined, options: { keepalive: boolean }) =>
      new Promise<ConversationReadState | undefined>((resolve, reject) => {
        calls.push({ target, id, keepalive: options.keepalive, resolve, reject });
      }),
  );
  return { send, calls };
}

function writerWith(send: ReturnType<typeof controlledSend>["send"]) {
  const onSettled = vi.fn();
  return { writer: createReadCursorWriter(send, onSettled), onSettled };
}

async function elapse(ms = READ_CURSOR_DEBOUNCE_MS) {
  await vi.advanceTimersByTimeAsync(ms);
}

const ids = (calls: Call[]) => calls.map((call) => call.id);

/** The server's read state after a write that read through m{n}. */
const answer = (n: number, unreadCount = 0): ConversationReadState => ({
  unreadCount,
  readThrough: at(n),
});

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createReadCursorWriter — the explicit cursor", () => {
  it("coalesces a burst into one write of the greatest position", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);

    for (const n of [1, 2, 3, 6]) writer.advance(A, at(n));
    expect(send).not.toHaveBeenCalled();
    await elapse();

    expect(ids(calls)).toEqual(["m6"]);
  });

  it("drops duplicates and positions the server already holds", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.advance(A, at(5));
    await elapse();
    calls[0].resolve(answer(5, 0));
    await elapse(0);

    writer.advance(A, at(5));
    writer.advance(A, at(3));
    await elapse();

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps one write in flight and sends the greatest pending one when it settles", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.advance(A, at(3));
    await elapse();
    writer.advance(A, at(4));
    writer.advance(A, at(6));
    await elapse();
    expect(send).toHaveBeenCalledTimes(1);

    calls[0].resolve(answer(3, 2));
    await elapse(0);
    // One window after the write settles, never at once.
    expect(ids(calls)).toEqual(["m3"]);
    await elapse(READ_CURSOR_DEBOUNCE_MS - 1);
    expect(ids(calls)).toEqual(["m3"]);
    await elapse(1);
    expect(ids(calls)).toEqual(["m3", "m6"]);
  });

  it("does not send a pending position the answer shows the server already passed", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.advance(A, at(3));
    await elapse();
    writer.advance(A, at(5));
    // Another device read further meanwhile: the answer is already past 5.
    calls[0].resolve(answer(8, 0));
    await elapse();

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("lets a later advance go out after a failed write, without retrying the failure", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.advance(A, at(3));
    await elapse();
    calls[0].reject(new Error("offline"));
    await elapse();
    expect(send).toHaveBeenCalledTimes(1);

    writer.advance(A, at(4));
    await elapse();

    expect(ids(calls)).toEqual(["m3", "m4"]);
  });

  it("survives a send that throws synchronously", async () => {
    const send = vi.fn(() => {
      throw new Error("boom");
    });
    const writer = createReadCursorWriter(send, vi.fn());
    writer.advance(A, at(1));
    await elapse();
    writer.advance(A, at(2));
    await elapse();

    expect(send).toHaveBeenCalledTimes(2);
  });

  it("keeps every conversation's writes to its own target", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.advance(A, at(7));
    writer.advance(B, at(2));
    await elapse();

    expect(calls.map(({ target, id }) => [readTargetKey(target), id])).toEqual([
      ["channel:a", "m7"],
      ["dm:b", "m2"],
    ]);
  });

  it("hands every outcome to its owner, failures included", async () => {
    const { send, calls } = controlledSend();
    const { writer, onSettled } = writerWith(send);
    writer.advance(A, at(3));
    await elapse();
    writer.advance(A, at(6));
    calls[0].resolve(answer(3, 2));
    await elapse(0);
    expect(onSettled).toHaveBeenLastCalledWith(A, {
      request: at(3),
      ok: true,
      state: answer(3, 2),
    });

    await elapse();
    calls[1].reject(new Error("offline"));
    await elapse(0);
    expect(onSettled).toHaveBeenLastCalledWith(A, { request: at(6), ok: false });
  });

  // R8 (#1082 review): acknowledgement only moves forward, whichever request
  // brought it.
  it("ignores an answer older than one already acknowledged", async () => {
    const { send, calls } = controlledSend();
    const { writer, onSettled } = writerWith(send);
    writer.advance(A, at(3));
    await elapse();
    writer.advance(A, at(9));
    // The page is hidden away: m9 goes out beside the m3 still in flight.
    writer.flushOnUnload();
    await Promise.resolve();
    expect(ids(calls)).toEqual(["m3", "m9"]);

    // The terminal m9 answers first (the page lived on), then the old m3.
    calls[1].resolve(answer(9, 0));
    await elapse(0);
    calls[0].resolve(answer(3, 6));
    await elapse(0);

    expect(onSettled).toHaveBeenNthCalledWith(1, A, {
      request: at(9),
      ok: true,
      state: answer(9, 0),
    });
    // The late, lower answer carries nothing: no state for the owner to take.
    expect(onSettled).toHaveBeenNthCalledWith(2, A, { request: at(3), ok: true, state: undefined });
  });
});

describe("createReadCursorWriter — mark the whole conversation read", () => {
  it("keeps a cursor observed while the mark-all is in flight, and sends it after", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.markAll(A);
    await elapse();
    expect(ids(calls)).toEqual([undefined]);

    // m9 arrives and is read while the mark-all is on the wire.
    writer.advance(A, at(9));
    // The server resolved "everything" to m8, the newest it held then.
    calls[0].resolve(answer(8, 1));
    await elapse();

    expect(ids(calls)).toEqual([undefined, "m9"]);
  });

  it("sends only the mark-all when nothing new is read", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.markAll(A);
    await elapse();
    calls[0].resolve(answer(8, 0));
    await elapse();

    expect(ids(calls)).toEqual([undefined]);
  });

  it("does not send a cursor the mark-all already covered", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.markAll(A);
    await elapse();
    writer.advance(A, at(8));
    writer.advance(A, at(7));
    calls[0].resolve(answer(8, 0));
    await elapse();

    expect(ids(calls)).toEqual([undefined]);
  });

  it("lets a later mark-all go out again", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.markAll(A);
    await elapse();
    calls[0].resolve(answer(8, 0));
    await elapse(0);
    writer.markAll(A);
    await elapse();

    expect(ids(calls)).toEqual([undefined, undefined]);
  });
});

describe("createReadCursorWriter — the session it belongs to", () => {
  it("does not schedule more work when an in-flight request settles after disposal", async () => {
    const { send, calls } = controlledSend();
    const { writer, onSettled } = writerWith(send);
    writer.advance(A, at(1));
    await elapse();
    writer.advance(A, at(2));
    writer.dispose();
    calls[0].resolve(answer(1, 1));
    await elapse(0);
    expect(onSettled).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not start a flushed request if the session ends before its microtask runs", async () => {
    const { send } = controlledSend();
    const { writer, onSettled } = writerWith(send);
    writer.advance(A, at(3));
    writer.flush();
    writer.dispose();
    await elapse(0);

    expect(send).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
  });

  it("drops a debounced write when the session ends before it goes out", async () => {
    const { send } = controlledSend();
    const { writer } = writerWith(send);
    writer.advance(A, at(4));
    writer.dispose();
    await elapse();

    expect(send).not.toHaveBeenCalled();
  });

  it("ignores the late answer of a write from an ended session, and sends nothing after it", async () => {
    const { send, calls } = controlledSend();
    const { writer, onSettled } = writerWith(send);
    writer.advance(A, at(4));
    await elapse();
    writer.advance(A, at(5));
    writer.dispose();

    calls[0].resolve(answer(4, 0));
    await elapse();

    expect(onSettled).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    writer.advance(A, at(6));
    await elapse();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("leaves the next session's writer free to write", async () => {
    const { send, calls } = controlledSend();
    const first = writerWith(send).writer;
    first.advance(A, at(4));
    first.dispose();

    const second = writerWith(send).writer;
    second.advance(A, at(2));
    await elapse();

    expect(ids(calls)).toEqual(["m2"]);
  });
});

describe("createReadCursorWriter — the page going away", () => {
  it("sends the pending cursor at once, as keepalive", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.advance(A, at(3));
    writer.advance(A, at(4));

    writer.flushOnUnload();
    // Microtasks only: no timer is allowed to stand between the page and it.
    await Promise.resolve();

    expect(calls.map(({ id, keepalive }) => [id, keepalive])).toEqual([["m4", true]]);
  });

  it("does not lose a greater pending cursor behind a write already in flight", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.advance(A, at(3));
    await elapse();
    writer.advance(A, at(6));

    writer.flushOnUnload();
    await Promise.resolve();

    // The terminal exception to "one in flight": 6 goes out beside 3, and the
    // server keeps the greater whichever lands last.
    expect(calls.map(({ id, keepalive }) => [id, keepalive])).toEqual([
      ["m3", false],
      ["m6", true],
    ]);
  });

  it("sends nothing when nothing is pending", async () => {
    const { send } = controlledSend();
    const { writer } = writerWith(send);
    writer.flushOnUnload();
    await elapse();

    expect(send).not.toHaveBeenCalled();
  });

  it("sends a debounced write early as keepalive when the tab is hidden, still one in flight", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.advance(A, at(3));
    writer.flush();
    await Promise.resolve();
    writer.advance(A, at(5));
    writer.flush();
    await Promise.resolve();

    expect(calls.map(({ id, keepalive }) => [id, keepalive])).toEqual([["m3", true]]);
  });

  it("is not what ending a session does: a disposed writer sends nothing on unload", async () => {
    const { send } = controlledSend();
    const { writer } = writerWith(send);
    writer.advance(A, at(3));
    writer.dispose();
    writer.flushOnUnload();
    await elapse();

    expect(send).not.toHaveBeenCalled();
  });
});

describe("createReadCursorWriter — a page restored from the back/forward cache", () => {
  // R8 (#1082 review): pagehide with `persisted` may come back. The writer is
  // not ended by it: it keeps acknowledging and writing as before.
  it("keeps writing normally after the page-hide flush", async () => {
    const { send, calls } = controlledSend();
    const { writer, onSettled } = writerWith(send);
    writer.advance(A, at(3));
    writer.flushOnUnload();
    await Promise.resolve();
    calls[0].resolve(answer(3, 2));
    await elapse(0);
    expect(onSettled).toHaveBeenLastCalledWith(A, {
      request: at(3),
      ok: true,
      state: answer(3, 2),
    });

    // pageshow: the reader goes on reading.
    writer.advance(A, at(5));
    await elapse();
    expect(calls.map(({ id, keepalive }) => [id, keepalive])).toEqual([
      ["m3", true],
      ["m5", false],
    ]);
  });
});

describe("readTargetFromKey", () => {
  it("inverts readTargetKey and refuses anything else", () => {
    expect(readTargetFromKey(readTargetKey(A))).toEqual(A);
    expect(readTargetFromKey("dm:x:y")).toEqual({ kind: "dm", targetId: "x:y" });
    expect(readTargetFromKey("")).toBeUndefined();
    expect(readTargetFromKey("channel:")).toBeUndefined();
    expect(readTargetFromKey("group:x")).toBeUndefined();
  });
});

// #1082 fourth review (HIGH 5 / K): whether the server takes positions can
// change while a write waits; it is asked when the write is sent.
describe("createReadCursorWriter — a server that stops taking positions", () => {
  function writerAccepting(send: ReturnType<typeof controlledSend>["send"]) {
    const capability = { current: true };
    const writer = createReadCursorWriter(send, vi.fn(), {
      acceptsPositions: () => capability.current,
    });
    return { writer, capability };
  }

  it("drops a queued position when the capability goes away during the debounce", async () => {
    const { send } = controlledSend();
    const { writer, capability } = writerAccepting(send);
    writer.advance(A, at(3));
    capability.current = false;
    await elapse();

    expect(send).not.toHaveBeenCalled();
  });

  it("drops a position held behind a write in flight, but still sends a mark-all", async () => {
    const { send, calls } = controlledSend();
    const { writer, capability } = writerAccepting(send);
    writer.markAll(A);
    await elapse();
    writer.advance(A, at(4));
    capability.current = false;
    calls[0].resolve(answer(2, 1));
    await elapse();

    expect(ids(calls)).toEqual([undefined]);
  });

  it("sends nothing positional as the page goes away", async () => {
    const { send, calls } = controlledSend();
    const { writer, capability } = writerAccepting(send);
    writer.advance(A, at(3));
    writer.markAll(B);
    capability.current = false;
    writer.flushOnUnload();
    await elapse(0);

    expect(calls.map((call) => [call.target, call.id])).toEqual([[B, undefined]]);
  });

  it("sends positions again once the capability is back", async () => {
    const { send, calls } = controlledSend();
    const { writer, capability } = writerAccepting(send);
    capability.current = false;
    writer.advance(A, at(3));
    await elapse();
    capability.current = true;
    writer.advance(A, at(4));
    await elapse();

    expect(ids(calls)).toEqual(["m4"]);
  });
});

// #1082 seventh review: with the badge following the server's answers, the
// writes must keep pace with a reader who never stops — and never flood.
describe("createReadCursorWriter — a reader scrolling without pause", () => {
  it("writes once per window, whatever the network's speed, and ends on the last position", async () => {
    // A server that answers in 60ms — as fast as the reader reads: every
    // answer finds a newer position waiting.
    const sent: string[] = [];
    const send = vi.fn(
      (_target: ReadTarget, id: string | undefined) =>
        new Promise<ConversationReadState>((resolve) => {
          sent.push(id ?? "all");
          setTimeout(() => resolve(answer(Number(id?.slice(1) ?? 0))), 60);
        }),
    );
    const writer = createReadCursorWriter(send, vi.fn());

    // A new message read every 60ms for three seconds: 50 positions.
    for (let n = 1; n <= 50; n++) {
      writer.advance(A, at(n));
      await elapse(60);
      if (n === 7) expect(sent).toEqual(["m7"]); // the first window was not pushed back
    }
    await elapse();

    expect(sent.length).toBeLessThanOrEqual(Math.ceil(3000 / (READ_CURSOR_DEBOUNCE_MS + 60)) + 1);
    expect(sent.at(-1)).toBe("m50");
    const order = sent.map((id) => Number(id.slice(1)));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

// #1082 security review SR-002: a write the server refuses for now — a rate
// limit — is kept, not acknowledged, and not retried in a loop.
describe("createReadCursorWriter — a server that rate-limits", () => {
  const BACKOFF = 60_000;
  const limited = new Error("rate limited");

  function limitedWriter() {
    const { send, calls } = controlledSend();
    const onSettled = vi.fn();
    const writer = createReadCursorWriter(send, onSettled, {
      backoffAfter: (error) => (error === limited ? BACKOFF : undefined),
    });
    return { writer, send, calls, onSettled };
  }

  it("does not acknowledge the refused position, and keeps the greatest pending", async () => {
    const { writer, calls, onSettled } = limitedWriter();
    writer.advance(A, at(3));
    await elapse();
    writer.advance(A, at(5));
    calls[0].reject(limited);
    await elapse(0);
    expect(onSettled).toHaveBeenLastCalledWith(A, { request: at(3), ok: false });

    // Nothing is sent inside the server's window, however much is read.
    writer.advance(A, at(6));
    await elapse(BACKOFF - 1000);
    expect(ids(calls)).toEqual(["m3"]);
    // Once it passes, the greatest position goes out — once.
    await elapse(1000 + READ_CURSOR_DEBOUNCE_MS);
    expect(ids(calls)).toEqual(["m3", "m6"]);
  });

  it("re-sends the refused position by itself once the window passes, when the reader went idle", async () => {
    const { writer, calls } = limitedWriter();
    writer.advance(A, at(3));
    await elapse();
    calls[0].reject(limited);
    await elapse(BACKOFF - 1000);
    expect(ids(calls)).toEqual(["m3"]);
    // The window passes with nothing read since: the cursor still gets saved.
    await elapse(1000);
    expect(calls.map((call) => [call.id, call.keepalive])).toEqual([
      ["m3", false],
      ["m3", false],
    ]);
  });

  it("retries by itself only once: a refused retry waits for the reader", async () => {
    const { writer, calls } = limitedWriter();
    writer.advance(A, at(3));
    await elapse();
    calls[0].reject(limited);
    await elapse(BACKOFF);
    calls[1].reject(limited);
    await elapse(10 * BACKOFF);
    expect(ids(calls)).toEqual(["m3", "m3"]);
    // A flush (the tab hidden) is the reader's trigger, past the window.
    writer.flush();
    await elapse(0);
    expect(calls.map((call) => [call.id, call.keepalive])).toEqual([
      ["m3", false],
      ["m3", false],
      ["m3", true],
    ]);
  });

  it("earns its one automatic retry again after a write succeeds", async () => {
    const { writer, calls } = limitedWriter();
    writer.advance(A, at(3));
    await elapse();
    calls[0].reject(limited);
    await elapse(BACKOFF);
    calls[1].resolve(answer(3));
    await elapse(0);
    writer.advance(A, at(4));
    await elapse();
    calls[2].reject(limited);
    await elapse(BACKOFF);
    expect(ids(calls)).toEqual(["m3", "m3", "m4", "m4"]);
  });

  it("never retries in a loop while the server keeps refusing", async () => {
    const { writer, calls } = limitedWriter();
    writer.advance(A, at(3));
    await elapse();
    calls[0].reject(limited);
    await elapse(0);
    writer.advance(A, at(4));
    await elapse(BACKOFF + READ_CURSOR_DEBOUNCE_MS);
    calls[1].reject(limited);
    // Ten minutes of nothing: no request storm, no retry at all.
    await elapse(10 * BACKOFF);
    expect(ids(calls)).toEqual(["m3", "m4"]);
  });

  it("does not flush inside the window, and drops everything on dispose", async () => {
    const { writer, calls } = limitedWriter();
    writer.advance(A, at(3));
    await elapse();
    calls[0].reject(limited);
    await elapse(0);
    writer.flush();
    await elapse(0);
    expect(ids(calls)).toEqual(["m3"]);
    writer.advance(A, at(4));
    writer.dispose();
    await elapse(2 * BACKOFF);
    expect(ids(calls)).toEqual(["m3"]);
  });

  it("keeps a refused mark-all, and sends it once the window passes and the reader acts", async () => {
    const { writer, calls } = limitedWriter();
    writer.markAll(A);
    await elapse();
    calls[0].reject(limited);
    await elapse(BACKOFF);
    writer.flush();
    await elapse(0);
    expect(ids(calls)).toEqual([undefined, undefined]);
  });

  it("treats any other failure as before: dropped, not held", async () => {
    const { writer, calls } = limitedWriter();
    writer.advance(A, at(3));
    await elapse();
    calls[0].reject(new Error("offline"));
    await elapse(0);
    writer.advance(A, at(4));
    await elapse();
    expect(ids(calls)).toEqual(["m3", "m4"]);
  });
});

// The cadence the server's read budget is sized from (security review SR-002).
describe("createReadCursorWriter — throughput", () => {
  it("writes about forty times in twenty seconds of continuous reading at a 100ms round trip", async () => {
    const sent: string[] = [];
    const send = vi.fn(
      (_target: ReadTarget, id: string | undefined) =>
        new Promise<ConversationReadState>((resolve) => {
          sent.push(id ?? "all");
          setTimeout(() => resolve(answer(0)), 100);
        }),
    );
    const writer = createReadCursorWriter(send, vi.fn());
    // A new row read every 200ms for twenty seconds.
    for (let n = 0; n < 100; n++) {
      writer.advance(A, {
        id: `r${n}`,
        createdAt: new Date(Date.UTC(2026, 6, 15, 10, 0, n)).toISOString(),
      });
      await elapse(200);
    }
    await elapse(1000);
    // One write per 400ms window plus the round trip: 20s / 0.5s = 40.
    expect(sent.length).toBeGreaterThanOrEqual(38);
    expect(sent.length).toBeLessThanOrEqual(41);
  });
});

describe("createReadCursorWriter — unreadEpoch (#1316)", () => {
  it("cancels pending writes and syncs epoch on mark-as-unread", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);

    writer.advance(A, at(5));
    writer.cancelPending(A);
    await elapse();
    expect(send).not.toHaveBeenCalled();

    writer.advance(A, at(6));
    writer.syncEpoch(A, 2, at(2));
    await elapse();
    expect(send).not.toHaveBeenCalled();

    writer.advance(A, at(3));
    await elapse();
    expect(calls).toHaveLength(1);
    expect(send).toHaveBeenCalledWith(
      A,
      "m3",
      { keepalive: false, unreadEpoch: 2 },
      expect.any(Function),
    );
  });

  it("ignores stale ack from an older epoch and adopts a newer epoch from the server", async () => {
    const { send, calls } = controlledSend();
    const { writer, onSettled } = writerWith(send);

    writer.advance(A, at(5));
    await elapse();
    writer.syncEpoch(A, 1, at(2));
    calls[0].resolve({ ...answer(5, 0), unreadEpoch: 0 });
    await elapse(0);
    expect(onSettled).toHaveBeenCalledWith(A, { request: at(5), ok: true, state: undefined });

    writer.advance(A, at(4));
    await elapse();
    calls[1].resolve({ ...answer(1, 3), unreadEpoch: 2 });
    await elapse(0);
    expect(onSettled).toHaveBeenLastCalledWith(A, {
      request: at(4),
      ok: true,
      state: { ...answer(1, 3), unreadEpoch: 2 },
    });
  });
});

// #1220: a write that failed for a passing reason keeps its position, and is
// retried a bounded number of times, ever further apart, until a reconnect.
describe("createReadCursorWriter — transient failures (#1220)", () => {
  const RATE_LIMIT = 60_000;
  const limited = new Error("rate limited");
  const offline = new Error("offline");
  /** 1s, 2s, 4s… — the hook's own schedule without its jitter. */
  const wait = (failures: number) => 1000 * 2 ** failures;

  function flakyWriter() {
    const { send, calls } = controlledSend();
    const capability = { current: true };
    const writer = createReadCursorWriter(send, vi.fn(), {
      acceptsPositions: () => capability.current,
      backoffAfter: (error) => (error === limited ? RATE_LIMIT : undefined),
      transientBackoffAfter: (error, failures) => (error === offline ? wait(failures) : undefined),
    });
    return { writer, send, calls, capability };
  }

  /** Fails every write as it goes out, until nothing more goes out by itself. */
  async function exhaust(calls: Call[]) {
    for (let n = 0; n <= READ_TRANSIENT_RETRIES; n++) {
      calls[n].reject(offline);
      await elapse(wait(n));
    }
    expect(calls).toHaveLength(READ_TRANSIENT_RETRIES + 1);
  }

  it("keeps the failed position and sends it again by itself after the backoff", async () => {
    const { writer, calls } = flakyWriter();
    writer.advance(A, at(3));
    await elapse();
    calls[0].reject(offline);
    await elapse(wait(0) - 1);
    expect(ids(calls)).toEqual(["m3"]);
    await elapse(1);
    expect(ids(calls)).toEqual(["m3", "m3"]);
    calls[1].resolve(answer(3));
    await elapse(10 * RATE_LIMIT);
    expect(ids(calls)).toEqual(["m3", "m3"]);
  });

  it("sends only the greatest position after the backoff, which reading does not shorten", async () => {
    const { writer, calls } = flakyWriter();
    writer.advance(A, at(3));
    await elapse();
    writer.advance(A, at(4));
    calls[0].reject(offline);
    await elapse(0);
    for (const n of [5, 6, 7]) {
      writer.advance(A, at(n));
      await elapse(300);
    }
    expect(ids(calls)).toEqual(["m3"]);
    await elapse(100);
    expect(ids(calls)).toEqual(["m3", "m7"]);
  });

  it("stops by itself after its retries, then follows only the reader, one write per backoff", async () => {
    const { writer, calls } = flakyWriter();
    writer.advance(A, at(1));
    await elapse();
    await exhaust(calls);
    await elapse(10 * RATE_LIMIT);
    const spent = calls.length;
    expect(calls).toHaveLength(READ_TRANSIENT_RETRIES + 1);

    writer.advance(A, at(2));
    await elapse();
    calls[spent].reject(offline);
    await elapse(0);
    writer.advance(A, at(3));
    await elapse(wait(spent) - 1);
    expect(calls).toHaveLength(spent + 1);
    await elapse(1);
    expect(calls.at(-1)?.id).toBe("m3");
  });

  it("starts the backoff over after a write succeeds", async () => {
    const { writer, calls } = flakyWriter();
    writer.advance(A, at(1));
    await elapse();
    calls[0].reject(offline);
    await elapse(wait(0));
    calls[1].reject(offline);
    await elapse(wait(1));
    calls[2].resolve(answer(1));
    await elapse(0);
    writer.advance(A, at(2));
    await elapse();
    calls[3].reject(offline);
    await elapse(wait(0));
    expect(ids(calls)).toEqual(["m1", "m1", "m1", "m2", "m2"]);
  });

  it("does not resend a mark-all that failed ambiguously, but keeps the cursor beside it", async () => {
    const { writer, calls } = flakyWriter();
    writer.markAll(A);
    await elapse();
    writer.advance(A, at(9));
    calls[0].reject(offline);
    await elapse(10 * RATE_LIMIT);
    expect(ids(calls)).toEqual([undefined, "m9"]);
  });

  // Held back, it would mark read whatever arrives in the meantime.
  it("sends an explicit mark-all at once, not after a position's backoff", async () => {
    const { writer, calls } = flakyWriter();
    writer.advance(A, at(3));
    await elapse();
    calls[0].reject(offline);
    await elapse(0);
    writer.markAll(A);
    await elapse();
    expect(ids(calls)).toEqual(["m3", undefined]);
  });

  describe("resume, on reconnect", () => {
    it("sends the greatest held position once, however many signals arrive", async () => {
      const { writer, calls } = flakyWriter();
      writer.advance(A, at(3));
      await elapse();
      await exhaust(calls);
      await elapse(RATE_LIMIT);
      const spent = calls.length;
      writer.resume();
      writer.resume();
      await elapse();
      writer.resume();
      await elapse(RATE_LIMIT);
      expect(calls.slice(spent).map((call) => call.id)).toEqual(["m3"]);
    });

    it("waits out the backoff still running", async () => {
      const { writer, calls } = flakyWriter();
      writer.advance(A, at(3));
      await elapse();
      calls[0].reject(limited);
      await elapse(0);
      writer.resume();
      await elapse(RATE_LIMIT - 1);
      expect(ids(calls)).toEqual(["m3"]);
      await elapse(1);
      expect(ids(calls)).toEqual(["m3", "m3"]);
    });

    it("retries a last attempt that fails only after the reconnect", async () => {
      const { writer, calls } = flakyWriter();
      writer.advance(A, at(3));
      await elapse();
      for (let n = 0; n < READ_TRANSIENT_RETRIES; n++) {
        calls[n].reject(offline);
        await elapse(wait(n));
      }
      writer.resume();
      calls[READ_TRANSIENT_RETRIES].reject(offline);
      await elapse(wait(0));
      expect(calls).toHaveLength(READ_TRANSIENT_RETRIES + 2);
    });

    it("does not replay a refused mark-all", async () => {
      const { writer, calls } = flakyWriter();
      writer.markAll(A);
      await elapse();
      calls[0].reject(limited);
      await elapse(RATE_LIMIT);
      calls[1].reject(limited);
      await elapse(RATE_LIMIT);
      writer.resume();
      await elapse(RATE_LIMIT);
      expect(ids(calls)).toEqual([undefined, undefined]);
    });

    it("sends nothing when nothing is owed, or once disposed", async () => {
      const { writer, calls } = flakyWriter();
      writer.advance(A, at(3));
      await elapse();
      await exhaust(calls);
      const spent = calls.length;
      writer.dispose();
      writer.resume();
      await elapse(RATE_LIMIT);
      expect(calls).toHaveLength(spent);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("the page going away", () => {
    it.each([
      ["a rate limit", limited, RATE_LIMIT],
      ["a transient failure", offline, wait(0)],
    ])("does not get past the backoff of %s, and still sends after it", async (_n, error, ms) => {
      const { writer, calls } = flakyWriter();
      writer.advance(A, at(3));
      await elapse();
      calls[0].reject(error);
      await elapse(0);
      writer.flush();
      writer.flushOnUnload();
      await elapse(ms - 1);
      expect(ids(calls)).toEqual(["m3"]);
      await elapse(1);
      expect(ids(calls)).toEqual(["m3", "m3"]);
    });

    it("retries the terminal write that failed, if the page lives on", async () => {
      const { writer, calls } = flakyWriter();
      writer.advance(A, at(3));
      writer.flushOnUnload();
      await elapse(0);
      calls[0].reject(offline);
      await elapse(wait(0));
      expect(ids(calls)).toEqual(["m3", "m3"]);
    });
  });

  describe("a write that fails after its position was dropped", () => {
    it.each([
      ["a cancel", offline, (w: ReadCursorWriter) => w.cancelPending(A)],
      ["a cancel, rate-limited", limited, (w: ReadCursorWriter) => w.cancelPending(A)],
      ["a newer unread epoch", offline, (w: ReadCursorWriter) => w.syncEpoch(A, 1, at(1))],
    ])("stays dropped after %s", async (_name, error, drop) => {
      const { writer, calls } = flakyWriter();
      writer.advance(A, at(5));
      await elapse();
      drop(writer);
      calls[0].reject(error);
      await elapse(0);
      writer.resume();
      writer.flushOnUnload();
      await elapse(2 * RATE_LIMIT);
      expect(ids(calls)).toEqual(["m5"]);
    });

    it("does not come back with the capability", async () => {
      const { writer, calls, capability } = flakyWriter();
      writer.advance(A, at(5));
      await elapse();
      writer.advance(B, at(2));
      capability.current = false;
      writer.dropPositions();
      calls[0].reject(offline);
      await elapse(0);
      capability.current = true;
      writer.resume();
      await elapse(RATE_LIMIT);
      expect(ids(calls)).toEqual(["m5"]);
    });
  });

  it("keeps one conversation's backoff out of another's writes", async () => {
    const { writer, calls } = flakyWriter();
    writer.advance(A, at(3));
    await elapse();
    calls[0].reject(offline);
    await elapse(0);
    writer.advance(B, at(2));
    await elapse();
    expect(calls.map(({ target, id }) => [target, id])).toEqual([
      [A, "m3"],
      [B, "m2"],
    ]);
  });
});

describe("createReadCursorWriter — what outlives the page (#1220)", () => {
  const limited = new Error("rate limited");
  const offline = new Error("offline");

  function mirroredWriter() {
    const { send, calls } = controlledSend();
    const mirror: { current: PendingRead[] } = { current: [] };
    const capability = { current: true };
    const writer = createReadCursorWriter(send, vi.fn(), {
      acceptsPositions: () => capability.current,
      backoffAfter: (error) => (error === limited ? 60_000 : undefined),
      transientBackoffAfter: (error, failures) =>
        error === offline ? 1000 * 2 ** failures : undefined,
      onPendingChange: (pending) => {
        mirror.current = pending;
      },
    });
    const kept = () => mirror.current.map(({ position }) => position?.id ?? null);
    return { writer, calls, mirror, kept, capability };
  }

  const saved = (over: Partial<PendingRead> = {}): PendingRead => ({
    target: A,
    position: at(3),
    epoch: 0,
    blockedUntil: 0,
    retryAt: 0,
    failures: 0,
    retried: false,
    ...over,
  });

  it("holds the greatest position from the moment it is read until the server has it", async () => {
    const { writer, calls, kept } = mirroredWriter();
    writer.advance(A, at(3));
    writer.advance(A, at(5));
    writer.advance(A, at(4));
    expect(kept()).toEqual(["m5"]);
    await elapse();
    expect(kept()).toEqual(["m5"]);
    calls[0].resolve(answer(5));
    await elapse(0);
    expect(kept()).toEqual([]);
  });

  it("keeps what is read during a write that lands", async () => {
    const { writer, calls, kept } = mirroredWriter();
    writer.advance(A, at(3));
    await elapse();
    writer.advance(A, at(4));
    calls[0].resolve(answer(3));
    await elapse(0);
    expect(kept()).toEqual(["m4"]);
  });

  it("keeps the last write of a page going away until it is answered", async () => {
    const { writer, calls, kept } = mirroredWriter();
    writer.advance(A, at(3));
    writer.flushOnUnload();
    await elapse(0);
    expect(ids(calls)).toEqual(["m3"]);
    expect(kept()).toEqual(["m3"]);
    calls[0].resolve(answer(3));
    await elapse(0);
    expect(kept()).toEqual([]);
  });

  it("keeps a failed position with its backoff", async () => {
    const { writer, calls, mirror } = mirroredWriter();
    writer.advance(A, at(3));
    writer.advance(B, at(2));
    await elapse();
    const now = Date.now();
    calls[0].reject(offline);
    calls[1].reject(limited);
    await elapse(0);
    expect(mirror.current).toEqual([
      saved({ retryAt: now + 1000, failures: 1 }),
      saved({ target: B, position: at(2), blockedUntil: now + 60_000, retried: true }),
    ]);
  });

  it.each([
    ["a refusal for good", async ({ calls }) => calls[0].reject(new Error("404"))],
    ["a manual mark-as-unread", async ({ writer }) => writer.cancelPending(A)],
    ["a newer epoch", async ({ writer }) => writer.syncEpoch(A, 1, at(1))],
    [
      "a newer epoch in an answer",
      async ({ calls }) => calls[0].resolve({ ...answer(1), unreadEpoch: 1 }),
    ],
    ["the capability going away", async ({ writer }) => writer.dropPositions()],
  ] satisfies [string, (w: ReturnType<typeof mirroredWriter>) => Promise<void>][])(
    "forgets it after %s",
    async (_name, invalidate) => {
      const setup = mirroredWriter();
      setup.writer.advance(A, at(3));
      await elapse();
      expect(setup.kept()).toEqual(["m3"]);
      await invalidate(setup);
      await elapse(0);
      expect(setup.kept()).toEqual([]);
    },
  );

  it("does not take back a dropped position when its write then fails", async () => {
    const { writer, calls, kept } = mirroredWriter();
    writer.advance(A, at(3));
    await elapse();
    writer.cancelPending(A);
    calls[0].reject(offline);
    await elapse(0);
    expect(kept()).toEqual([]);
  });

  it("forgets a position the server no longer takes when its turn comes", async () => {
    const { writer, calls, kept, capability } = mirroredWriter();
    writer.advance(A, at(3));
    capability.current = false;
    await elapse();
    expect(calls).toEqual([]);
    expect(kept()).toEqual([]);
  });

  it.each([
    ["transient", offline],
    ["rate limited", limited],
  ])("a %s failure after the capability came back revives nothing", async (_name, error) => {
    const { writer, calls, kept, capability } = mirroredWriter();
    writer.advance(A, at(3));
    await elapse();
    capability.current = false;
    writer.dropPositions();
    capability.current = true;
    calls[0].reject(error);
    await elapse(0);
    expect(kept()).toEqual([]);
    writer.resume();
    writer.flush();
    await elapse(600_000);
    expect(ids(calls)).toEqual(["m3"]);
  });

  it("dropping positions leaves a mark-all alone, queued or refused for now", async () => {
    const { writer, calls } = mirroredWriter();
    writer.markAll(A);
    await elapse();
    writer.markAll(B);
    writer.dropPositions();
    calls[0].reject(limited);
    await elapse();
    expect(calls.map(({ target, id }) => [target, id])).toEqual([
      [A, undefined],
      [B, undefined],
    ]);
    await elapse(60_000);
    expect(calls.map(({ target }) => target)).toEqual([A, B, A]);
  });

  it("never holds a mark-all, only the backoff it met", async () => {
    const { writer, calls, mirror } = mirroredWriter();
    writer.markAll(A);
    expect(mirror.current).toEqual([]);
    await elapse();
    calls[0].reject(limited);
    await elapse(0);
    expect(mirror.current).toMatchObject([{ target: A, position: null, retried: true }]);
  });

  it("says nothing once disposed: what the page leaves behind stays", async () => {
    const { writer, calls, kept } = mirroredWriter();
    writer.advance(A, at(3));
    await elapse();
    writer.dispose();
    calls[0].reject(new Error("404"));
    await elapse(0);
    expect(kept()).toEqual(["m3"]);
  });

  describe("restored", () => {
    it("sends the position once", async () => {
      const { writer, calls, kept } = mirroredWriter();
      writer.restore([saved()]);
      expect(kept()).toEqual(["m3"]);
      await elapse();
      expect(ids(calls)).toEqual(["m3"]);
      calls[0].resolve(answer(3));
      await elapse(600_000);
      expect(ids(calls)).toEqual(["m3"]);
      expect(kept()).toEqual([]);
    });

    it.each(["retryAt", "blockedUntil"] as const)("waits out %s first", async (window) => {
      const { writer, calls } = mirroredWriter();
      writer.restore([saved({ [window]: Date.now() + 20_000 })]);
      writer.advance(A, at(4));
      writer.flush();
      writer.flushOnUnload();
      await elapse(19_999);
      expect(calls).toEqual([]);
      await elapse(1);
      expect(ids(calls)).toEqual(["m4"]);
    });

    it("keeps new reading inside a window that held no position", async () => {
      const { writer, calls } = mirroredWriter();
      writer.restore([saved({ position: null, blockedUntil: Date.now() + 20_000 })]);
      await elapse(10_000);
      writer.advance(A, at(4));
      await elapse(9_999);
      expect(calls).toEqual([]);
      await elapse(1);
      expect(ids(calls)).toEqual(["m4"]);
    });

    it.each([
      ["transient", offline, { failures: READ_TRANSIENT_RETRIES }],
      ["rate limited", limited, { retried: true }],
    ])(
      "gives a spent %s position one attempt per reload, not a new loop",
      async (_n, error, over) => {
        const { writer, calls } = mirroredWriter();
        writer.restore([saved(over)]);
        await elapse();
        calls[0].reject(error);
        await elapse(3_600_000);
        expect(ids(calls)).toEqual(["m3"]);
      },
    );

    it("takes only the fields it knows, whatever else the record carries", async () => {
      const { writer, calls } = mirroredWriter();
      const tampered = { inFlight: "all", markAllPending: true, held: true, acknowledged: at(9) };
      writer.restore([{ ...saved(), ...tampered }]);
      await elapse(600_000);
      expect(ids(calls)).toEqual(["m3"]);
    });

    it("is dropped when the entry is already under another epoch", async () => {
      const { writer, calls, kept } = mirroredWriter();
      writer.syncEpoch(A, 2, at(1));
      writer.restore([saved({ epoch: 1 })]);
      await elapse(600_000);
      expect(calls).toEqual([]);
      expect(kept()).toEqual([]);
    });
  });
});

describe("the order a position is sent in (#1221)", () => {
  const optionsOf = (send: ReturnType<typeof controlledSend>["send"], n: number) =>
    send.mock.calls[n][2] as { sequenceOrder?: boolean };

  it("says when it is by message_seq, and sends a later one whatever its date", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.advance(A, { ...at(9), messageSeq: "11" });
    await elapse();
    calls[0].resolve();
    await elapse(0);
    writer.advance(A, { ...at(1), messageSeq: "12" });
    await elapse();
    expect(ids(calls)).toEqual(["m9", "m1"]);
    expect(optionsOf(send, 0).sequenceOrder).toBe(true);
  });

  it("does not for one without", async () => {
    const { send } = controlledSend();
    writerWith(send).writer.advance(A, at(1));
    await elapse();
    expect(optionsOf(send, 0).sequenceOrder).toBeUndefined();
  });
});

// #1223: another session of this reader wrote it, and the server said so.
describe("createReadCursorWriter — a point confirmed elsewhere in the same epoch", () => {
  it("drops the queued position it covers, and never writes for it", async () => {
    const { send } = controlledSend();
    const onPendingChange = vi.fn();
    const writer = createReadCursorWriter(send, vi.fn(), { onPendingChange });
    writer.advance(A, at(3));
    writer.syncEpoch(A, 0, at(5));
    expect(onPendingChange).toHaveBeenLastCalledWith([]);
    writer.advance(A, at(4));
    await elapse(10_000);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the progress past it", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.advance(A, at(6));
    writer.syncEpoch(A, 0, at(5));
    await elapse();
    expect(ids(calls)).toEqual(["m6"]);
  });

  it("is not moved back by an older point or none", async () => {
    const { send } = controlledSend();
    const { writer } = writerWith(send);
    writer.syncEpoch(A, 0, at(5));
    writer.syncEpoch(A, 0, at(2));
    writer.syncEpoch(A, 0, null);
    writer.advance(A, at(4));
    await elapse(10_000);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not requeue a write that failed after the point it carried was confirmed", async () => {
    const { send, calls } = controlledSend();
    const writer = createReadCursorWriter(send, vi.fn(), { transientBackoffAfter: () => 1_000 });
    writer.advance(A, at(3));
    await elapse();
    writer.syncEpoch(A, 0, at(3));
    calls[0].reject(new Error("offline"));
    await elapse(60_000);
    expect(ids(calls)).toEqual(["m3"]);
  });

  it("leaves a mark-all waiting: it is not a position", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.markAll(A);
    writer.syncEpoch(A, 0, at(5));
    await elapse();
    expect(ids(calls)).toEqual([undefined]);
  });

  it("does not drop a position in the other order", async () => {
    const { send, calls } = controlledSend();
    const { writer } = writerWith(send);
    writer.advance(A, at(3));
    writer.syncEpoch(A, 0, { ...at(5), messageSeq: "5" });
    await elapse();
    expect(ids(calls)).toEqual(["m3"]);
  });
});
