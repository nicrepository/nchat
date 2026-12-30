import { describe, expect, it } from "vitest";

import type { ConversationReadState } from "./chatTypes";
import {
  acceptServerRead,
  acceptSidebarAnswer,
  applyArrival,
  applyCursorUpdate,
  applyMarkAllRequested,
  applyReadProgress,
  confirmedRead,
  firstUnreadSeq,
  rememberRead,
  type ReadRow,
} from "./sidebarReadState";

const at = (minute: number) => `2026-07-28T12:${String(minute).padStart(2, "0")}:00Z`;
const p = (minute: number) => ({
  id: `m-${String(minute).padStart(2, "0")}`,
  createdAt: at(minute),
});

function state(unreadCount: number, point: number | null): ConversationReadState {
  return { unreadCount, readThrough: point === null ? null : p(point) };
}

/** A server answer: request started at `startedAt`, answer received at `receivedAt`. */
function answer<T extends ReadRow>(
  row: T,
  unread: number,
  point: number | null,
  startedAt: number,
  receivedAt = startedAt + 0.5,
  endsMarkAll = false,
): T {
  return acceptServerRead(row, state(unread, point), { startedAt, receivedAt }, { endsMarkAll });
}

const base = (unread: number, point: number | null, startedAt = 1) =>
  answer({ id: "c" } as ReadRow, unread, point, startedAt);

/** The open timeline reached m{through}. */
const read = <T extends ReadRow>(row: T, through: number) =>
  applyReadProgress(row, { readThrough: p(through) });

const unread = { eligible: true, counts: true, isMention: false };

describe("the count is the server's: reading moves the cursor, the answer moves the count", () => {
  it("takes nothing off the count for a read, and shows the write's answer", () => {
    let row = read(base(5, 0), 3);
    expect(row).toMatchObject({ unreadCount: 5, readThrough: p(3) });
    row = answer(row, 2, 3, 2);
    expect(row.unreadCount).toBe(2);
  });

  it("the heart of #1082: 5 → 3 → 1 → 0 as the server acknowledges each read", () => {
    let row = base(5, 0);
    row = answer(read(row, 2), 3, 2, 2);
    expect(row.unreadCount).toBe(3);
    row = answer(read(row, 4), 1, 4, 3);
    expect(row.unreadCount).toBe(1);
    row = answer(read(row, 5), 0, 5, 4);
    expect(row.unreadCount).toBe(0);
  });

  it("follows each write's answer while the reader is already further ahead", () => {
    let row = read(base(5, 0), 4);
    row = answer(row, 3, 2, 2);
    expect(row).toMatchObject({ unreadCount: 3, readThrough: p(4) });
    row = answer(row, 1, 4, 3);
    expect(row.unreadCount).toBe(1);
  });
});

describe("seventh review — a message held here is no proof the count included it", () => {
  it("m1 deleted without an event, a refetch says 4, m1..m3 read → 4 until the write says 2; never 1", () => {
    let row = base(5, 0);
    row = answer(row, 4, 0, 2);
    row = read(row, 3);
    expect(row.unreadCount).toBe(4);
    row = answer(row, 2, 3, 3);
    expect(row.unreadCount).toBe(2);
  });

  it("H3: base 3 (m3b, m4, m5), m3 read across a gap → 3 before and after the write", () => {
    let row = read(base(3, 2), 3);
    expect(row.unreadCount).toBe(3);
    row = answer(row, 3, 3, 2);
    expect(row.unreadCount).toBe(3);
  });

  it("H2: A=5, 3 read, m1 deleted, B=4 → 4, then the write's 2; never 1", () => {
    let row = read(base(5, 0), 3);
    expect(row.unreadCount).toBe(5);
    row = answer(row, 4, 0, 3);
    expect(row.unreadCount).toBe(4);
    row = answer(row, 2, 3, 4);
    expect(row.unreadCount).toBe(2);
  });
});

describe("deletions lower the count only as the server states it", () => {
  // [scenario, row before, answer after the deletion, expected count]
  const cases: [string, () => ReadRow, (row: ReadRow) => ReadRow, number][] = [
    // The sidebar is not told of deletions: the next answer brings them.
    [
      "A. delete seen in realtime by the timeline, then a refetch",
      () => base(3, 0),
      (row) => answer(row, 2, 0, 2),
      2,
    ],
    [
      "B. delete never delivered, reads made meanwhile",
      () => read(base(4, 0), 3),
      (row) => answer(row, 2, 3, 2),
      2,
    ],
    [
      "C. the reader's own message deleted: the count never had it",
      () => base(3, 0),
      (row) => answer(row, 3, 0, 2),
      3,
    ],
    ["D. the newest message deleted", () => base(2, 3), (row) => answer(row, 1, 3, 2), 1],
    [
      "E. deleted while a write was out: its answer is newer",
      () => read(base(4, 1), 3),
      (row) => answer(row, 1, 3, 2),
      1,
    ],
    ["F. deleted before a refetch started", () => base(5, 0), (row) => answer(row, 4, 0, 2), 4],
    [
      "G. deleted after a refetch started, before its count ran",
      () => base(5, 0),
      (row) => answer(row, 4, 0, 2, 3),
      4,
    ],
    [
      "H. a later refetch at the same read point, after a deletion",
      () => base(4, 2),
      (row) => answer(row, 3, 2, 5),
      3,
    ],
  ];

  it.each(cases)("%s", (_scenario, before, after, expected) => {
    const row = before();
    // Nothing the reader did lowered the server's count before it answered.
    expect(row.unreadCount).toBe(row.serverRead?.unreadCount);
    expect(after(row).unreadCount).toBe(expected);
  });
});

describe("H1 — the confirmed read frontier never moves back", () => {
  it("a refetch computed before a confirmed write does not undo it, and one refetch settles", () => {
    let row = applyMarkAllRequested(base(2, 3), 2);
    row = answer(row, 0, 5, 3, 5, true);
    expect(row).toMatchObject({ unreadCount: 0, confirmedAt: 5 });

    // Asked at 4, before the confirmation at 5, read before the commit: m3 / 2.
    row = answer(row, 2, 3, 4, 6);
    expect(row).toMatchObject({ unreadCount: 0, reconcileAfter: 6 });
    expect(row.serverRead?.readThrough).toEqual(p(5));

    row = answer(row, 0, 5, 7);
    expect(row).toMatchObject({ unreadCount: 0, reconcileAfter: undefined });
  });

  it("does not ask again for an answer asked after the confirmation and still behind", () => {
    let row = answer(base(2, 3), 0, 5, 2, 3);
    row = answer(row, 2, 3, 4);
    expect(row).toMatchObject({ unreadCount: 0, reconcileAfter: undefined });
  });

  it("takes an answer from further ahead — another device read further", () => {
    expect(answer(read(base(5, 0), 3), 0, 9, 5).unreadCount).toBe(0);
  });

  it("takes a newer request's count at the same point, up or down", () => {
    expect(answer(base(1, 4), 3, 4, 2).unreadCount).toBe(3);
    expect(answer(base(2, 3), 1, 3, 2).unreadCount).toBe(1);
  });
});

describe("reconciliation of upper bounds", () => {
  it("two concurrent answers at one point → the higher (2 → 4), and one refetch settles it (→ 2)", () => {
    let row = answer(base(2, 3), 4, 3, 1.2, 2);
    expect(row).toMatchObject({ unreadCount: 4, reconcileAfter: 2 });
    row = answer(row, 2, 3, 3);
    expect(row).toMatchObject({ unreadCount: 2, reconcileAfter: undefined });
  });

  it("keeps the higher base against a lower concurrent answer, and asks once", () => {
    let row = answer(base(3, 4), 1, 4, 1.2, 2);
    expect(row).toMatchObject({ unreadCount: 3, reconcileAfter: 2 });
    row = answer(row, 1, 4, 3);
    expect(row).toMatchObject({ unreadCount: 1, reconcileAfter: undefined });
  });

  it("an arrival seen while a refetch was out → counted on top (3 → 4), and one refetch settles it (→ 3)", () => {
    let row = applyArrival(base(2, 3), unread, p(6), 2.2);
    row = answer(row, 3, 3, 2, 2.5);
    expect(row).toMatchObject({ unreadCount: 4, reconcileAfter: 2.5 });
    row = answer(row, 3, 3, 3);
    expect(row).toMatchObject({ unreadCount: 3, reconcileAfter: undefined, arrivals: [] });
  });

  it("asks again only for something new while the reconciling refetch was out", () => {
    let row = answer(base(2, 3), 4, 3, 1.2, 2);
    row = applyArrival(row, unread, p(7), 3.2);
    row = answer(row, 3, 3, 3, 3.5);
    expect(row.reconcileAfter).toBe(3.5);
    row = answer(row, 3, 3, 4);
    expect(row.reconcileAfter).toBeUndefined();
  });
});

describe("arrivals", () => {
  it("adds an arrival past the base, once", () => {
    let row = applyArrival(base(2, 3), unread, p(6), 2);
    row = applyArrival(row, unread, p(6), 3);
    expect(row.unreadCount).toBe(3);
  });

  it("drops it under a base whose request started after it arrived", () => {
    let row = applyArrival(base(2, 3), unread, p(6), 2);
    row = answer(row, 3, 3, 3);
    expect(row).toMatchObject({ unreadCount: 3, arrivals: [] });
  });

  it("stops counting it once the reader's cursor passes it", () => {
    const openHere = { eligible: true, counts: false, isMention: false };
    let row = applyArrival(base(0, 5), openHere, p(6), 2);
    expect(row.unreadCount).toBe(1);
    row = read(row, 6);
    expect(row.unreadCount).toBe(0);
  });

  it("ignores the reader's own message", () => {
    const own = { eligible: false, counts: false, isMention: false };
    const row = base(2, 3);
    expect(applyArrival(row, own, p(6), 2)).toBe(row);
  });

  it("counts by the old rule against a server without the cursor", () => {
    expect(applyArrival({ id: "c", unreadCount: 1 }, unread, p(6), 2).unreadCount).toBe(2);
    const notCounted = { eligible: true, counts: false, isMention: false };
    expect(applyArrival({ id: "c", unreadCount: 1 }, notCounted, p(6), 2).unreadCount).toBe(1);
  });
});

describe("a server without the precise cursor", () => {
  const legacy = <T extends ReadRow>(row: T, unreadCount: number | undefined) =>
    acceptSidebarAnswer(row, { unreadCount, precise: false }, { startedAt: 9, receivedAt: 10 });

  it("replaces the precise state with its count — nothing precise is inherited", () => {
    const row = legacy(applyArrival(base(5, 0), unread, p(6), 2), 9);
    expect(row).toMatchObject({ unreadCount: 9, arrivals: undefined });
    expect(row.serverRead).toBeUndefined();
  });

  it("ignores read state a payload carries when it does not declare the cursor", () => {
    const row = acceptSidebarAnswer(
      base(5, 0),
      { readState: state(5, 0), unreadCount: 9, precise: false },
      { startedAt: 5, receivedAt: 6 },
    );
    expect(row.unreadCount).toBe(9);
    expect(row.serverRead).toBeUndefined();
  });

  it("keeps the live count when an older server omits it", () => {
    expect(legacy({ id: "c", unreadCount: 4 }, undefined).unreadCount).toBe(4);
  });

  it("adopts the precise server back from scratch", () => {
    const row = acceptSidebarAnswer(
      legacy(base(5, 0), 9),
      { readState: state(6, 3), unreadCount: 6, precise: true },
      { startedAt: 11, receivedAt: 12 },
    );
    expect(row).toMatchObject({ unreadCount: 6, serverRead: { readThrough: p(3) } });
  });

  it("keeps the server count when the legacy timeline may contain gaps", () => {
    const row = { id: "c", unreadCount: 5 } as ReadRow;
    expect(read(row, 3)).toBe(row);
  });
});

describe("mark-all without an invented cursor (R7)", () => {
  it("shows zero until answered, then the server's own point", () => {
    let row = applyMarkAllRequested(base(4, 1), 5);
    expect(row).toMatchObject({ unreadCount: 0, markAllSince: 5 });
    expect(row.readThrough).toBeUndefined();
    row = answer(row, 0, 5, 6, 7, true);
    expect(row).toMatchObject({ unreadCount: 0, markAllSince: undefined });
    expect(row.serverRead?.readThrough).toEqual(p(5));
  });

  it("keeps a mention arriving meanwhile at the same instant with a later id", () => {
    let row = applyMarkAllRequested(base(4, 1), 5);
    const late = { id: "m-05-late", createdAt: p(5).createdAt };
    row = applyArrival(row, { eligible: true, counts: true, isMention: true }, late, 7);
    expect(row).toMatchObject({ unreadCount: 1, hasMentionUnread: true });
    row = answer(row, 1, 5, 8, 9, true);
    expect(row).toMatchObject({ unreadCount: 1, hasMentionUnread: true, unreadMention: late });
  });

  it("ends the optimistic zero when the mark-all fails", () => {
    const row = acceptServerRead(applyMarkAllRequested(base(4, 1), 5), undefined, undefined, {
      endsMarkAll: true,
    });
    expect(row).toMatchObject({ unreadCount: 4, markAllSince: undefined });
  });

  it("zeroes the count against a server without the cursor", () => {
    expect(applyMarkAllRequested({ id: "c", unreadCount: 3 }, 1).unreadCount).toBe(0);
  });
});

describe("mentions — known and unknown are two facts", () => {
  const mention = { eligible: true, counts: false, isMention: true };

  it("restores a cached mention as unknown, never as no mention", () => {
    const row = rememberRead({ id: "c" }, undefined, { unreadCount: 3, hasMentionUnread: true });
    expect(row).toMatchObject({ unknownMention: true, hasMentionUnread: true, unreadCount: 3 });
  });

  it("keeps an unknown mention through reads and nonzero answers, and clears it on the server's zero", () => {
    let row = rememberRead({ id: "c" } as ReadRow, undefined, {
      unreadCount: 4,
      hasMentionUnread: true,
    });
    row = read(answer(row, 4, 0, 1), 3);
    expect(row).toMatchObject({ unreadCount: 4, unknownMention: true });
    row = answer(row, 2, 3, 2);
    expect(row).toMatchObject({ unreadCount: 2, unknownMention: true });
    row = answer(read(row, 5), 0, 5, 3);
    expect(row).toMatchObject({ unreadCount: 0, unknownMention: false, hasMentionUnread: false });
  });

  it("clears a known mention the cursor passes", () => {
    let row = applyArrival(base(0, 0), mention, p(2), 2);
    expect(row.hasMentionUnread).toBe(true);
    row = read(row, 3);
    expect(row.hasMentionUnread).toBe(false);
  });

  it("ignores a mention already read, locally or by the server", () => {
    const readLocally: ReadRow = { id: "c", readThrough: p(5) };
    expect(applyArrival(readLocally, mention, p(4), 2).hasMentionUnread).toBe(false);
    expect(applyArrival(base(0, 5), mention, p(4), 2).hasMentionUnread).toBe(false);
  });
});

describe("rows", () => {
  it("returns the very same row for a report that changes nothing", () => {
    const row = read(base(2, 3), 4);
    expect(read(row, 4)).toBe(row);
  });

  it("never moves the local cursor backwards", () => {
    expect(read(read(base(0, 0), 5), 2).readThrough).toEqual(p(5));
  });

  it("carries what a row knows across a refetch, before the answer is offered", () => {
    const before = applyArrival(read(base(5, 0), 3), unread, p(6), 2);
    const remembered = rememberRead({ id: "c", unreadCount: 9 }, before, undefined);
    expect(remembered).toMatchObject({
      unreadCount: 6,
      serverRead: before.serverRead,
      arrivals: before.arrivals,
      readThrough: p(3),
    });
  });

  it("resets readThrough and markAllSince when a higher unreadEpoch arrives (#1316)", () => {
    const row = applyMarkAllRequested(read(base(0, 5, 1), 5), 2);
    const rewound = acceptServerRead(
      row,
      { unreadCount: 3, readThrough: p(2), unreadEpoch: 1 },
      { startedAt: 3, receivedAt: 3.5 },
    );
    expect(rewound.unreadCount).toBe(3);
    expect(rewound.readThrough).toEqual(p(2));
    expect(rewound.markAllSince).toBeUndefined();
    expect(rewound.serverRead?.unreadEpoch).toBe(1);

    // A stale response from epoch 0 arriving late must be ignored.
    const afterStale = acceptServerRead(
      rewound,
      { unreadCount: 0, readThrough: p(5), unreadEpoch: 0 },
      { startedAt: 2.5, receivedAt: 4 },
    );
    expect(afterStale.unreadCount).toBe(3);
    expect(afterStale.readThrough).toEqual(p(2));
    expect(afterStale.serverRead?.unreadEpoch).toBe(1);
  });
});

describe("where the unread begins, by message_seq (#1221)", () => {
  const seqBase = (count: number, first?: string): ReadRow =>
    acceptServerRead(
      { id: "c" } as ReadRow,
      {
        unreadCount: count,
        readThrough: { ...p(3), messageSeq: "3" },
        ...(first === undefined ? {} : { firstUnreadSeq: first }),
      },
      { startedAt: 1, receivedAt: 1.5 },
    );
  const arrival = (minute: number, messageSeq?: string) => ({ ...p(minute), messageSeq });

  it("is the server's while it has any", () => {
    expect(firstUnreadSeq(applyArrival(seqBase(2, "4"), unread, arrival(6, "6"), 2))).toBe("4");
  });

  it("is the earliest arrival when it has none", () => {
    const one = applyArrival(seqBase(0), unread, arrival(6, "10"), 2);
    expect(firstUnreadSeq(applyArrival(one, unread, arrival(7, "9"), 3))).toBe("9");
  });

  it("is unknown when an arrival does not say, and when nothing is unread", () => {
    expect(firstUnreadSeq(applyArrival(seqBase(0), unread, arrival(6), 2))).toBeUndefined();
    expect(firstUnreadSeq(seqBase(0))).toBeUndefined();
  });

  it("counts a late commit the read point's date would have hidden", () => {
    const row = applyArrival(seqBase(0), unread, arrival(1, "4"), 2);
    expect(row.unreadCount).toBe(1);
  });

  it("counts the mention of that late commit by the same rule (#1393)", () => {
    const mention = { eligible: true, counts: true, isMention: true };
    const counting = acceptServerRead(
      { id: "c" } as ReadRow,
      { unreadCount: 0, unreadMentionCount: 0, readThrough: { ...p(3), messageSeq: "3" } },
      { startedAt: 1, receivedAt: 1.5 },
    );
    const row = applyArrival(counting, mention, arrival(1, "4"), 2);
    expect(row).toMatchObject({ unreadCount: 1, unreadMentionCount: 1, hasMentionUnread: true });
    expect(firstUnreadSeq(row)).toBe("4");
    // Dated after the read point, but numbered below it: read, and no mention.
    expect(applyArrival(counting, mention, arrival(9, "2"), 2)).toMatchObject({
      unreadCount: 0,
      unreadMentionCount: 0,
    });
  });
});

describe("the server's mention count (#1393)", () => {
  const mention = { eligible: true, counts: true, isMention: true };
  const counted = (
    row: ReadRow,
    unreadCount: number,
    mentions: number,
    point: number,
    at: number,
  ) =>
    acceptServerRead(
      row,
      { ...state(unreadCount, point), unreadMentionCount: mentions },
      { startedAt: at, receivedAt: at + 0.5 },
    );
  const row0 = () => counted({ id: "c" }, 5, 2, 0, 1);

  it("shows the server's count, and nothing on a server that sends none", () => {
    expect(row0()).toMatchObject({ unreadMentionCount: 2, hasMentionUnread: true });
    expect(base(5, 0).unreadMentionCount).toBeUndefined();
  });

  it("adds a mention that arrives, but not a plain message", () => {
    let row = applyArrival(row0(), mention, p(6), 2);
    expect(row).toMatchObject({ unreadCount: 6, unreadMentionCount: 3 });
    row = applyArrival(row, unread, p(7), 3);
    expect(row).toMatchObject({ unreadCount: 7, unreadMentionCount: 3 });
    // The answer that already holds both replaces them.
    expect(counted(row, 7, 3, 0, 4)).toMatchObject({ unreadCount: 7, unreadMentionCount: 3 });
  });

  it("moves with the answers to reading and to marking unread", () => {
    let row = counted(read(row0(), 3), 2, 1, 3, 2);
    expect(row).toMatchObject({ unreadCount: 2, unreadMentionCount: 1 });
    row = counted(row, 0, 0, 5, 3);
    expect(row).toMatchObject({ unreadMentionCount: 0, hasMentionUnread: false });
    row = acceptServerRead(
      row,
      { ...state(4, 1), unreadMentionCount: 2, unreadEpoch: 1 },
      { startedAt: 4, receivedAt: 5 },
    );
    expect(row).toMatchObject({ unreadCount: 4, unreadMentionCount: 2, hasMentionUnread: true });
  });

  it("shows only the mentions after an explicit read of everything", () => {
    let row = applyMarkAllRequested(row0(), 2);
    expect(row).toMatchObject({ unreadCount: 0, unreadMentionCount: 0, hasMentionUnread: false });
    row = applyArrival(row, mention, p(6), 3);
    expect(row).toMatchObject({ unreadCount: 1, unreadMentionCount: 1 });
  });

  it("overrules a mention only this browser remembers", () => {
    const cached = rememberRead({ id: "c" } as ReadRow, undefined, {
      unreadCount: 3,
      hasMentionUnread: true,
    });
    expect(counted(cached, 3, 0, 0, 1)).toMatchObject({ hasMentionUnread: false });
  });

  it("falls back to what it remembers when the next answer comes from an older server", () => {
    const row = applyArrival(row0(), mention, p(6), 2);
    const older = answer(row, 6, 0, 3);
    expect(older.unreadMentionCount).toBeUndefined();
    expect(older.hasMentionUnread).toBe(true);
  });
});

describe("read_cursor.updated moves the confirmed point, never the count (#1223)", () => {
  const cursor = (point: number | null, unreadEpoch = 0, readSeq?: string) => ({
    unreadEpoch,
    readThrough: point === null ? null : p(point),
    ...(readSeq === undefined ? {} : { readSeq }),
  });
  const seqAt = (minute: number, messageSeq: string) => ({ ...p(minute), messageSeq });
  /** An answer under an epoch, started at `startedAt`. */
  const answered = (
    row: ReadRow,
    unread: number,
    point: number,
    epoch: number,
    startedAt: number,
  ) =>
    acceptServerRead(
      row,
      { ...state(unread, point), unreadEpoch: epoch },
      { startedAt, receivedAt: startedAt + 0.5 },
    );

  it("adopts a later point and leaves the count and its base as they were", () => {
    const before = base(5, 0);
    const row = applyCursorUpdate(before, cursor(3), 2);
    expect(row.unreadCount).toBe(5);
    expect(row.serverRead).toBe(before.serverRead);
    expect(confirmedRead(row)).toEqual({ unreadEpoch: 0, readThrough: p(3) });
    expect(row.readThrough).toBeUndefined();
  });

  it.each([
    ["a duplicate", cursor(3)],
    ["a late one of the same epoch", cursor(2)],
    ["one that says nothing is read", cursor(null)],
  ])("changes nothing for %s", (_name, late) => {
    const row = applyCursorUpdate(base(5, 0), cursor(3), 2);
    expect(applyCursorUpdate(row, late, 3)).toBe(row);
  });

  it("changes nothing for the point the base already has, or on a row without a base", () => {
    const row = base(2, 3);
    expect(applyCursorUpdate(row, cursor(3), 2)).toBe(row);
    const legacy: ReadRow = { id: "c", unreadCount: 4 };
    expect(applyCursorUpdate(legacy, cursor(3), 2)).toBe(legacy);
  });

  it("follows a newer epoch back, and refuses the older one from then on", () => {
    const row = applyCursorUpdate(base(0, 5), cursor(1, 1), 2);
    expect(confirmedRead(row)).toEqual({ unreadEpoch: 1, readThrough: p(1) });
    expect(row.unreadCount).toBe(0);
    expect(applyCursorUpdate(row, cursor(9, 0), 3)).toBe(row);
    const nothingRead = applyCursorUpdate(row, cursor(null, 2), 4);
    expect(confirmedRead(nothingRead)).toEqual({ unreadEpoch: 2, readThrough: null });
  });

  it("ends an optimistic zero a newer epoch overtook, back to the server's own count", () => {
    const row = applyMarkAllRequested(base(4, 0), 2);
    expect(row.unreadCount).toBe(0);
    expect(applyCursorUpdate(row, cursor(2), 3).unreadCount).toBe(0);
    expect(applyCursorUpdate(row, cursor(0, 1), 3).unreadCount).toBe(4);
  });

  it("keeps read_seq by itself: exact past 2^53, never back, untouched when absent", () => {
    let row = applyCursorUpdate(base(5, 0), cursor(1, 0, "9007199254740993"), 2);
    row = applyCursorUpdate(row, cursor(1, 0, "9007199254740992"), 3);
    expect(row.readSeq).toBe("9007199254740993");
    row = applyCursorUpdate(row, cursor(0, 1), 4);
    expect(row.readSeq).toBe("9007199254740993");
    row = applyCursorUpdate(row, cursor(0, 1, "9007199254740994"), 5);
    expect(row.readSeq).toBe("9007199254740994");
  });

  it("compares points by message_seq past 2^53", () => {
    const at53 = { unreadCount: 3, readThrough: seqAt(5, "9007199254740992") };
    const row = acceptServerRead({ id: "c" } as ReadRow, at53, { startedAt: 1, receivedAt: 2 });
    const next = { unreadEpoch: 0, readThrough: seqAt(1, "9007199254740993") };
    const moved = applyCursorUpdate(row, next, 3);
    expect(confirmedRead(moved)?.readThrough).toEqual(next.readThrough);
    expect(applyCursorUpdate(moved, { ...next, readThrough: at53.readThrough }, 4)).toBe(moved);
  });

  describe("an answer beside an event", () => {
    it("takes the one at the event's point as the new base", () => {
      let row = applyCursorUpdate(base(5, 0), cursor(3), 5);
      // Asked before the event arrived, answered with the point it announced.
      row = answer(row, 2, 3, 4, 6);
      expect(row).toMatchObject({ unreadCount: 2, confirmed: undefined });
      expect(row.reconcileAfter).toBeUndefined();
    });

    it("refuses one computed before the event, and asks for a refetch", () => {
      let row = applyCursorUpdate(base(5, 0), cursor(3), 5);
      row = answer(row, 4, 1, 4, 6);
      expect(row).toMatchObject({ unreadCount: 5, reconcileAfter: 6 });
      expect(confirmedRead(row)?.readThrough).toEqual(p(3));
      row = answer(row, 2, 3, 7);
      expect(row).toMatchObject({ unreadCount: 2, reconcileAfter: undefined });
    });

    it("lets a late event after the answer change nothing", () => {
      const row = answer(base(5, 0), 2, 3, 2);
      expect(applyCursorUpdate(row, cursor(3), 4)).toBe(row);
      expect(applyCursorUpdate(row, cursor(1), 4)).toBe(row);
    });

    it("refuses the older epoch's answer and takes a count that goes up with the new one", () => {
      let row = applyCursorUpdate(base(0, 5), cursor(1, 1), 3);
      row = answered(row, 0, 9, 0, 2);
      expect(row.unreadCount).toBe(0);
      expect(confirmedRead(row)?.unreadEpoch).toBe(1);
      row = answered(row, 4, 1, 1, 4);
      expect(row).toMatchObject({ unreadCount: 4, confirmed: undefined });
    });
  });

  it("keeps arrivals and mentions until the server counts them", () => {
    let row = applyArrival(base(0, 1), { ...unread, isMention: true }, p(2), 2);
    row = applyCursorUpdate(row, cursor(2), 3);
    expect(row).toMatchObject({ unreadCount: 1, hasMentionUnread: true });
    row = answer(row, 0, 2, 4);
    expect(row).toMatchObject({ unreadCount: 0, hasMentionUnread: false });
  });

  it("survives a refetch that has not seen it, and dies with a server without the cursor", () => {
    const row = applyCursorUpdate(base(5, 0), cursor(3, 0, "7"), 5);
    const kept = rememberRead({ id: "c" } as ReadRow, row, undefined);
    expect(kept).toMatchObject({ confirmed: row.confirmed, readSeq: "7" });
    const old = acceptSidebarAnswer(
      kept,
      { unreadCount: 4, precise: false },
      { startedAt: 6, receivedAt: 7 },
    );
    expect(confirmedRead(old)).toBeUndefined();
  });

  describe("points in different orders do not compare", () => {
    const sequenced = { unreadEpoch: 0, readThrough: seqAt(9, "40") };

    it("keeps what it has and asks the server, whichever side has the sequence", () => {
      const row = applyCursorUpdate(base(5, 0), sequenced, 2);
      expect(row).toMatchObject({ unreadCount: 5, reconcileAfter: 2 });
      expect(confirmedRead(row)?.readThrough).toEqual(p(0));

      const bySeq = acceptServerRead(
        { id: "c" } as ReadRow,
        { unreadCount: 1, readThrough: seqAt(3, "3") },
        { startedAt: 1, receivedAt: 2 },
      );
      expect(applyCursorUpdate(bySeq, cursor(9), 3)).toMatchObject({ reconcileAfter: 3 });
    });

    it("takes the other order from a request sent afterwards, even when it looks older", () => {
      let row = applyCursorUpdate(base(5, 8), sequenced, 2);
      const inSequence = { unreadCount: 7, readThrough: seqAt(1, "40") };
      row = acceptServerRead(row, inSequence, { startedAt: 3, receivedAt: 4 });
      expect(row).toMatchObject({ unreadCount: 7, reconcileAfter: undefined });
      expect(confirmedRead(row)?.readThrough).toEqual(inSequence.readThrough);
    });

    it("does not take it from a request sent before the point it has was confirmed", () => {
      let row = applyCursorUpdate(base(5, 0), cursor(3), 5);
      const early = { unreadCount: 7, readThrough: seqAt(9, "2") };
      row = acceptServerRead(row, early, { startedAt: 4, receivedAt: 6 });
      expect(row).toMatchObject({ unreadCount: 5, reconcileAfter: 6 });
      expect(confirmedRead(row)?.readThrough).toEqual(p(3));
    });
  });
});
