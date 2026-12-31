import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../lib/api";
import {
  createExposureWriter,
  EXPOSURE_BATCH_MAX,
  EXPOSURE_FLUSH_MAX,
  EXPOSURE_PENDING_MAX,
  EXPOSURE_PENDING_TOTAL_MAX,
  EXPOSURE_RETRIES_MAX,
  EXPOSURE_WINDOW_MS,
  type ExposureBatch,
} from "./exposureWriter";
import type { ReadTarget } from "./readCursorWriter";

const KEY = "nchat.chat.pending-exposures.v1";
const OWNER = "user-a:workspace-1";
const A: ReadTarget = { kind: "channel", targetId: "a" };
const B: ReadTarget = { kind: "dm", targetId: "b" };
const ids = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => `m-${from + i}`);

interface Sent extends ExposureBatch {
  resolve: () => void;
  reject: (status: number, retryAfterMs?: number) => void;
}

function setup() {
  const sent: Sent[] = [];
  const onContexts = vi.fn();
  const requestSidebar = vi.fn();
  const writer = createExposureWriter({
    send: (batch) =>
      new Promise<void>((resolve, reject) => {
        sent.push({
          ...batch,
          resolve,
          reject: (status, retryAfterMs) =>
            reject(new ApiRequestError(status, "x", "x", retryAfterMs)),
        });
      }),
    onContexts,
    requestSidebar,
  });
  let clock = 0;
  /** A sidebar answer, asked for now, listing these contexts. */
  const adopt = (contexts: Record<string, string>, over: { owner?: string; at?: number } = {}) =>
    writer.adopt({
      owner: over.owner ?? OWNER,
      contexts: new Map(Object.entries(contexts)),
      startedAt: over.at ?? ++clock,
    });
  const hold = () => writer.hold(++clock);
  const published = () => Object.fromEntries(onContexts.mock.lastCall?.[0] ?? []);
  return { writer, sent, adopt, hold, published, onContexts, requestSidebar, tick: () => ++clock };
}

const pass = (ms = EXPOSURE_WINDOW_MS) => vi.advanceTimersByTimeAsync(ms);
const settle = () => vi.advanceTimersByTimeAsync(0);
const stored = () => JSON.parse(sessionStorage.getItem(KEY) ?? "null");

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("exposureWriter — batches (#1364)", () => {
  it("sends what a window gathered in one request, each id once", async () => {
    const { writer, sent, adopt } = setup();
    adopt({ "channel:a": "ctx" });
    writer.add(A, "ctx", ["m-1", "m-2"]);
    await pass(EXPOSURE_WINDOW_MS - 1);
    expect(sent).toHaveLength(0);
    writer.add(A, "ctx", ["m-2", "m-3"]);
    await pass(1);
    expect(sent).toMatchObject([
      { target: A, context: "ctx", messageIds: ["m-1", "m-2", "m-3"], keepalive: false },
    ]);
    sent[0].resolve();
    await pass(60_000);
    expect(sent).toHaveLength(1);
    expect(stored()).toBeNull();
  });

  it("splits a backlog, one request at a time and one per window", async () => {
    const { writer, sent, adopt } = setup();
    adopt({ "channel:a": "ctx" });
    writer.add(A, "ctx", ids(0, 250));
    await pass();
    expect(sent.map((s) => s.messageIds.length)).toEqual([EXPOSURE_BATCH_MAX]);
    await pass(10_000);
    expect(sent).toHaveLength(1);
    sent[0].resolve();
    await settle();
    sent[1].resolve();
    await settle();
    expect(sent).toHaveLength(2);
    await pass();
    expect(sent.map((s) => s.messageIds.length)).toEqual([100, 100, 50]);
    expect(new Set(sent.flatMap((s) => s.messageIds)).size).toBe(250);
  });

  it("keeps what appeared during a request for the next one", async () => {
    const { writer, sent, adopt } = setup();
    adopt({ "channel:a": "ctx" });
    writer.add(A, "ctx", ["m-1"]);
    await pass();
    writer.add(A, "ctx", ["m-1", "m-2"]);
    sent[0].resolve();
    await pass();
    expect(sent[1].messageIds).toEqual(["m-2"]);
  });

  it("does not let one conversation wait for another", async () => {
    const { writer, sent, adopt } = setup();
    adopt({ "channel:a": "ctx-a", "dm:b": "ctx-b" });
    writer.add(A, "ctx-a", ["m-1"]);
    writer.add(B, "ctx-b", ["m-2"]);
    await pass();
    expect(sent.map((s) => [s.target, s.context])).toEqual([
      [A, "ctx-a"],
      [B, "ctx-b"],
    ]);
  });
});

describe("exposureWriter — contexts", () => {
  it("collects nothing without a context, and nothing under another", async () => {
    const { writer, sent, adopt } = setup();
    writer.add(A, "ctx", ["m-1"]);
    adopt({});
    writer.add(A, "ctx", ["m-1"]);
    adopt({ "channel:a": "new" });
    writer.add(A, "old", ["m-1"]);
    await pass(10_000);
    expect(sent).toEqual([]);
    expect(sessionStorage).toHaveLength(0);
  });

  it.each([
    ["another context", { "channel:a": "new" }],
    ["no context", {}],
  ])("drops what was pending when the sidebar brings %s", async (_name, next) => {
    const { writer, sent, adopt, published } = setup();
    adopt({ "channel:a": "old" });
    writer.add(A, "old", ["m-1"]);
    adopt(next as Record<string, string>);
    await pass(10_000);
    expect(sent).toEqual([]);
    expect(stored()).toBeNull();
    expect(published()).toEqual(next);
  });

  it("publishes only what changed", () => {
    const { adopt, onContexts } = setup();
    adopt({ "channel:a": "ctx" });
    adopt({ "channel:a": "ctx" });
    expect(onContexts).toHaveBeenCalledTimes(1);
  });

  it("ignores a sidebar asked for before the last one adopted", async () => {
    const { writer, sent, adopt, published, tick } = setup();
    const late = tick();
    adopt({ "channel:a": "new" });
    writer.add(A, "new", ["m-1"]);
    adopt({ "channel:a": "old" }, { at: late });
    expect(published()).toEqual({ "channel:a": "new" });
    await pass();
    expect(sent).toMatchObject([{ context: "new", messageIds: ["m-1"] }]);
  });

  it.each([204, 400, 404, 409, 429, 500])(
    "lets the old context's %i settle nothing of the new one's",
    async (status) => {
      const { writer, sent, adopt, published, requestSidebar } = setup();
      adopt({ "channel:a": "old" });
      writer.add(A, "old", ["m-1"]);
      await pass();
      adopt({ "channel:a": "new" });
      writer.add(A, "new", ["m-1", "m-2"]);
      // One request per conversation, whatever its context.
      await pass(10_000);
      expect(sent).toHaveLength(1);
      if (status === 204) sent[0].resolve();
      else sent[0].reject(status, 0);
      // The budget is the reader's: a 429 holds the new context too.
      await pass(status === 429 ? 10_000 : EXPOSURE_WINDOW_MS);
      expect(sent[1]).toMatchObject({ context: "new", messageIds: ["m-1", "m-2"] });
      expect(published()).toEqual({ "channel:a": "new" });
      expect(requestSidebar).not.toHaveBeenCalled();
    },
  );

  it("starts over when the answers become another user's or workspace's", async () => {
    const { writer, sent, adopt } = setup();
    adopt({ "channel:a": "ctx" });
    writer.add(A, "ctx", ["m-1"]);
    adopt({ "channel:a": "ctx" }, { owner: "user-b:workspace-1" });
    await pass(10_000);
    expect(sent).toEqual([]);
    expect(stored()).toBeNull();
  });

  it("does nothing more once disposed, answers included", async () => {
    const { writer, sent, adopt, requestSidebar } = setup();
    adopt({ "channel:a": "ctx" });
    writer.add(A, "ctx", ids(0, 150));
    await pass();
    writer.dispose();
    sent[0].reject(409);
    writer.add(A, "ctx", ["m-900"]);
    writer.flush();
    adopt({ "channel:a": "ctx" });
    await pass(60_000);
    expect(sent).toHaveLength(1);
    expect(requestSidebar).not.toHaveBeenCalled();
  });
});

describe("exposureWriter — answers", () => {
  async function refused(status: number, retryAfterMs?: number) {
    const all = setup();
    all.adopt({ "channel:a": "ctx", "dm:b": "ctx-b" });
    all.writer.add(A, "ctx", ids(0, 101));
    await pass();
    all.sent[0].reject(status, retryAfterMs);
    await settle();
    return all;
  }

  it.each([400, 403, 413])("drops the batch of a %i, says so without data, goes on", async (s) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sent } = await refused(s);
    await pass();
    expect(sent.map((b) => b.messageIds.length)).toEqual([100, 1]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/m-\d|ctx|channel:/);
  });

  it.each([404, 409])("%i: drops the conversation, asks the sidebar once", async (status) => {
    const { writer, sent, adopt, published, requestSidebar } = await refused(status);
    expect(published()).toEqual({ "dm:b": "ctx-b" });
    expect(stored()).toBeNull();
    expect(requestSidebar).toHaveBeenCalledTimes(1);
    // The same context again is still refused: no loop of refusals.
    adopt({ "channel:a": "ctx", "dm:b": "ctx-b" });
    writer.add(A, "ctx", ["m-1"]);
    await pass(60_000);
    expect(sent).toHaveLength(1);
    expect(requestSidebar).toHaveBeenCalledTimes(1);
    adopt({ "channel:a": "renewed" });
    writer.add(A, "renewed", ["m-1"]);
    await pass();
    expect(sent[1]).toMatchObject({ context: "renewed", messageIds: ["m-1"] });
  });

  it("429: every conversation waits Retry-After, across a reload too", async () => {
    const { writer, sent } = await refused(429, 30_000);
    writer.add(B, "ctx-b", ["m-500"]);
    await pass(30_000);
    expect(sent).toHaveLength(1);
    expect(stored().blockedUntil).toBeGreaterThan(Date.now());
    writer.dispose();
    const next = setup();
    next.adopt({ "channel:a": "ctx" });
    await pass(0);
    expect(next.sent).toHaveLength(0);
    await pass(5_000);
    expect(next.sent).toHaveLength(1);
  });

  it("429 without Retry-After waits the server's minute", async () => {
    const { sent } = await refused(429);
    await pass(60_000);
    expect(sent).toHaveLength(1);
    await pass(5_000);
    expect(sent).toHaveLength(2);
  });

  it.each([0, 401, 408, 500, 503])("retries a %i, backing off, a bounded number", async (s) => {
    const { writer, sent, adopt } = await refused(s);
    const at: number[] = [];
    for (let i = 1; i <= EXPOSURE_RETRIES_MAX; i += 1) {
      const before = Date.now();
      while (sent.length === i) await pass(100);
      at.push(Date.now() - before);
      expect(sent[i].messageIds).toEqual(sent[0].messageIds);
      sent[i].reject(s);
      await settle();
    }
    expect(at.at(-1)).toBeGreaterThan(at[0]);
    await pass(600_000);
    expect(sent).toHaveLength(1 + EXPOSURE_RETRIES_MAX);
    // Kept, and tried again when there is something new to go on.
    adopt({ "channel:a": "ctx" });
    await pass();
    expect(sent).toHaveLength(2 + EXPOSURE_RETRIES_MAX);
    sent.at(-1)!.resolve();
    writer.add(A, "ctx", ["m-900"]);
    await pass();
    expect(sent.at(-1)!.messageIds).toEqual(["m-100", "m-900"]);
  });
});

describe("exposureWriter — reconnection", () => {
  it("holds everything until a sidebar asked for afterwards confirms it", async () => {
    const { writer, sent, adopt, hold, tick } = setup();
    adopt({ "channel:a": "ctx" });
    writer.add(A, "ctx", ["m-1"]);
    const before = tick();
    hold();
    await pass();
    adopt({ "channel:a": "ctx" }, { at: before });
    writer.flush();
    await pass();
    expect(sent).toEqual([]);
    adopt({ "channel:a": "ctx" });
    await pass();
    expect(sent).toMatchObject([{ messageIds: ["m-1"] }]);
  });

  it("asks for that sidebar itself while something waits, a bounded number of times", async () => {
    const { writer, sent, adopt, hold, requestSidebar } = setup();
    adopt({ "channel:a": "ctx" });
    hold();
    await pass(600_000);
    expect(requestSidebar).not.toHaveBeenCalled();
    writer.add(A, "ctx", ["m-1"]);
    await pass(600_000);
    expect(requestSidebar).toHaveBeenCalledTimes(EXPOSURE_RETRIES_MAX + 1);
    expect(sent).toEqual([]);
  });

  it("sends nothing of an offline reader whose access was revoked and given back", async () => {
    const { writer, sent, adopt, hold } = setup();
    adopt({ "channel:a": "before" });
    writer.add(A, "before", ["m-1"]);
    await pass();
    sent[0].reject(0);
    await settle();
    hold();
    adopt({ "channel:a": "after" });
    await pass(600_000);
    expect(sent).toHaveLength(1);
    expect(stored()).toBeNull();
  });
});

describe("exposureWriter — the page going away and coming back", () => {
  it("flushes with keepalive what may go now, one batch each and few in all", async () => {
    const { writer, sent, adopt } = setup();
    const targets = Array.from({ length: 12 }, (_, i) => `t${i}`);
    adopt(Object.fromEntries(targets.map((id) => [`dm:${id}`, id])));
    for (const id of targets) writer.add({ kind: "dm", targetId: id }, id, ids(0, 150));
    writer.flush();
    writer.flush();
    expect(sent.map((s) => [s.messageIds.length, s.keepalive])).toEqual(
      Array.from({ length: EXPOSURE_FLUSH_MAX }, () => [100, true]),
    );
    expect(stored().entries).toHaveLength(12);
  });

  it("does not flush what is backing off", async () => {
    const { writer, sent, adopt } = setup();
    adopt({ "channel:a": "ctx" });
    writer.add(A, "ctx", ["m-1"]);
    await pass();
    sent[0].reject(503);
    await settle();
    writer.flush();
    expect(sent).toHaveLength(1);
  });

  it("sends after a reload what the sidebar confirms, and only that", async () => {
    const before = setup();
    before.adopt({ "channel:a": "ctx", "dm:b": "old" });
    before.writer.add(A, "ctx", ["m-1"]);
    before.writer.add(B, "old", ["m-2"]);
    const after = setup();
    await pass(10_000);
    expect(after.sent).toEqual([]);
    after.adopt({ "channel:a": "ctx", "dm:b": "new" });
    await pass();
    expect(after.sent).toMatchObject([{ target: A, context: "ctx", messageIds: ["m-1"] }]);
  });

  it("restores nothing of another user or workspace", async () => {
    const before = setup();
    before.adopt({ "channel:a": "ctx" });
    before.writer.add(A, "ctx", ["m-1"]);
    before.writer.dispose();
    const after = setup();
    after.adopt({ "channel:a": "ctx" }, { owner: "user-a:workspace-2" });
    await pass(10_000);
    expect(after.sent).toEqual([]);
    expect(stored()).toBeNull();
  });
});

describe("exposureWriter — limits", () => {
  it("gives back what does not fit, keeps what it has, and says so once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { writer, sent, adopt } = setup();
    adopt({ "channel:a": "ctx" });
    expect(writer.add(A, "ctx", ids(0, EXPOSURE_PENDING_MAX - 1))).toEqual([]);
    expect(writer.add(A, "ctx", ["m-1", "x-1", "x-2"])).toEqual(["x-2"]);
    expect(writer.add(A, "ctx", ["x-2"])).toEqual(["x-2"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(stored().entries[0].ids).toHaveLength(EXPOSURE_PENDING_MAX);
    // Room again once a batch is confirmed.
    await pass();
    sent[0].resolve();
    await settle();
    expect(writer.add(A, "ctx", ["x-2"])).toEqual([]);
  });

  it("bounds the total over conversations", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { writer, adopt } = setup();
    adopt(Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`dm:${i}`, `c${i}`])));
    const refused = Array.from({ length: 6 }, (_, i) =>
      writer.add({ kind: "dm", targetId: `${i}` }, `c${i}`, ids(0, EXPOSURE_PENDING_MAX)),
    );
    expect(refused.map((r) => r.length)).toEqual([0, 0, 0, 0, 0, EXPOSURE_PENDING_MAX]);
    expect(EXPOSURE_PENDING_TOTAL_MAX).toBe(5 * EXPOSURE_PENDING_MAX);
  });

  it("works from memory when storage is unavailable or full", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("no", "SecurityError");
    });
    const { writer, sent, adopt } = setup();
    adopt({ "channel:a": "ctx" });
    writer.add(A, "ctx", ["m-1"]);
    await pass();
    expect(sent).toMatchObject([{ messageIds: ["m-1"] }]);
  });
});
