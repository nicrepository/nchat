import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearTokens, setTokens } from "../lib/authSession";
import { loadPendingReads, savePendingReads } from "./pendingReadPersistence";
import type { PendingRead } from "./readCursorWriter";

const KEY = "nchat.chat.pending-reads.v1";
const OWNER = "user-a:workspace-1";
const pending = (over: Partial<PendingRead> = {}): PendingRead => ({
  target: { kind: "channel", targetId: "a" },
  position: { id: "m3", createdAt: "2026-07-15T10:00:03Z" },
  epoch: 1,
  blockedUntil: 0,
  retryAt: 1000,
  failures: 1,
  retried: false,
  ...over,
});

beforeEach(() => sessionStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("pendingReadPersistence (#1220)", () => {
  it("gives back what was saved, in this tab's storage only", () => {
    savePendingReads(OWNER, [pending()]);
    expect(loadPendingReads(OWNER)).toEqual([pending()]);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("stores the cursor and its backoff, and nothing else it was handed", () => {
    const position = { ...pending().position!, bodyText: "segredo", senderId: "u-9" };
    savePendingReads(OWNER, [pending({ position })]);
    expect(JSON.parse(sessionStorage.getItem(KEY)!)).toEqual({
      owner: OWNER,
      reads: [pending()],
    });
  });

  it.each(["user-b:workspace-1", "user-a:workspace-2"])("gives %s nothing", (other) => {
    savePendingReads(OWNER, [pending()]);
    expect(loadPendingReads(other)).toEqual([]);
  });

  it("leaves nothing behind once nothing is pending", () => {
    savePendingReads(OWNER, [pending()]);
    savePendingReads(OWNER, []);
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it.each([
    ["not JSON", "{"],
    ["another shape", JSON.stringify([pending()])],
    ["no list", JSON.stringify({ owner: OWNER, reads: null })],
  ])("reads %s as nothing", (_name, raw) => {
    sessionStorage.setItem(KEY, raw);
    expect(loadPendingReads(OWNER)).toEqual([]);
  });

  it("drops only the malformed entries", () => {
    const bad = [
      null,
      pending({ target: { kind: "group" as "dm", targetId: "a" } }),
      pending({ target: { kind: "dm", targetId: "" } }),
      pending({ position: { id: "x".repeat(300), createdAt: "2026-07-15T10:00:03Z" } }),
      pending({ position: { id: "m1", createdAt: "ontem" } }),
      pending({ epoch: -1 }),
      pending({ retryAt: "soon" as unknown as number }),
      pending({ failures: 1.5 }),
      pending({ retried: 1 as unknown as boolean }),
    ];
    const backoffOnly = pending({ position: null });
    sessionStorage.setItem(KEY, JSON.stringify({ owner: OWNER, reads: [...bad, backoffOnly] }));
    expect(loadPendingReads(OWNER)).toEqual([backoffOnly]);
  });

  it("gives back only the fields it knows", () => {
    const read = {
      ...pending({ position: { ...pending().position!, bodyText: "x" } as never }),
      target: { ...pending().target, label: "x" },
      markAllPending: true,
      inFlight: "all",
    };
    sessionStorage.setItem(KEY, JSON.stringify({ owner: OWNER, reads: [read] }));
    expect(loadPendingReads(OWNER)).toEqual([pending()]);
  });

  // #1221: a position keeps the order it was read in across a reload.
  it("gives a message_seq back as it was, and refuses a malformed one", () => {
    const seq = (messageSeq: unknown) =>
      pending({ position: { ...pending().position!, messageSeq } as never });
    savePendingReads(OWNER, [seq("-9007199254740993"), seq("1e3"), seq(7)]);
    expect(loadPendingReads(OWNER)).toEqual([seq("-9007199254740993")]);
  });

  it("never throws when storage is unavailable", () => {
    for (const method of ["getItem", "setItem", "removeItem"] as const) {
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new Error("denied");
      });
    }
    expect(() => savePendingReads(OWNER, [pending()])).not.toThrow();
    expect(() => savePendingReads(OWNER, [])).not.toThrow();
    expect(loadPendingReads(OWNER)).toEqual([]);
  });

  // No chat needs to be mounted: a logout from any page ends it.
  it("ends with the auth session, and outlives a token refresh", () => {
    setTokens("a");
    savePendingReads(OWNER, [pending()]);
    setTokens("a-rotated", "refresh");
    expect(loadPendingReads(OWNER)).toHaveLength(1);
    clearTokens();
    expect(sessionStorage.getItem(KEY)).toBeNull();

    savePendingReads(OWNER, [pending()]);
    setTokens("b");
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });
});
