import { beforeEach, describe, expect, it } from "vitest";

import {
  clearPendingExposures,
  loadPendingExposures,
  savePendingExposures,
  type PendingExposures,
} from "./pendingExposurePersistence";

const KEY = "nchat.chat.pending-exposures.v1";
const OWNER = "user-a:workspace-1";
const pending = (over: Partial<PendingExposures["entries"][number]> = {}): PendingExposures => ({
  blockedUntil: 0,
  entries: [{ target: { kind: "dm", targetId: "a" }, context: "ctx", ids: ["m-1"], ...over }],
});
const NOTHING: PendingExposures = { blockedUntil: 0, entries: [] };

beforeEach(() => sessionStorage.clear());

describe("pendingExposurePersistence (#1364)", () => {
  it("gives its owner back what was saved, in this tab only, and nobody else", () => {
    savePendingExposures(OWNER, pending());
    expect(loadPendingExposures(OWNER)).toEqual(pending());
    expect(loadPendingExposures("user-b:workspace-1")).toEqual(NOTHING);
    expect(localStorage).toHaveLength(0);
  });

  it("stores ids and contexts, and nothing else it was handed", () => {
    const target = { kind: "dm" as const, targetId: "a", name: "segredo" };
    savePendingExposures(OWNER, pending({ target }));
    expect(JSON.parse(sessionStorage.getItem(KEY)!)).toEqual({ owner: OWNER, ...pending() });
  });

  it("leaves nothing once nothing is pending, unless a wait is", () => {
    savePendingExposures(OWNER, pending());
    savePendingExposures(OWNER, NOTHING);
    expect(sessionStorage.getItem(KEY)).toBeNull();
    savePendingExposures(OWNER, { blockedUntil: 5, entries: [] });
    expect(loadPendingExposures(OWNER)).toEqual({ blockedUntil: 5, entries: [] });
    clearPendingExposures();
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it.each([
    ["not JSON", "{"],
    ["another shape", "[]"],
    ["no list", JSON.stringify({ owner: OWNER, blockedUntil: 0, entries: null })],
  ])("reads %s as nothing", (_name, raw) => {
    sessionStorage.setItem(KEY, raw);
    expect(loadPendingExposures(OWNER)).toEqual(NOTHING);
  });

  it("drops only the malformed entries", () => {
    const good = pending().entries[0];
    const entries = [
      good,
      null,
      { ...good, target: { kind: "x", targetId: "a" } },
      { ...good, context: "" },
      { ...good, context: "c".repeat(257) },
      { ...good, ids: [] },
      { ...good, ids: ["m-1", 7] },
      { ...good, ids: Array.from({ length: 1001 }, (_, i) => `m-${i}`) },
    ];
    sessionStorage.setItem(KEY, JSON.stringify({ owner: OWNER, blockedUntil: "x", entries }));
    expect(loadPendingExposures(OWNER)).toEqual({ blockedUntil: 0, entries: [good] });
  });
});
