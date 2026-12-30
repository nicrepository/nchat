import { describe, expect, it } from "vitest";

import {
  isReadStateAhead,
  isReadStateBehind,
  isReadThrough,
  laterReadPosition,
  openingReadCursor,
  parseReadCursor,
  pointInWindow,
  projectUnread,
  readEpochOf,
  unreadAfter,
} from "./readCursor";

const ME = "me";
const THEM = "them";

function msg(n: number, senderId = THEM, status = "active") {
  return {
    id: `m${String(n).padStart(3, "0")}`,
    createdAt: `2026-07-15T10:00:${String(n % 60).padStart(2, "0")}.${String(n).padStart(6, "0")}Z`,
    senderId,
    status,
  };
}

const p = (n: number) => msg(n);

describe("laterReadPosition — the cursor never regresses", () => {
  it.each([
    [100, 101, 101],
    [101, 105, 105],
    [105, 103, 105],
    [105, 105, 105],
  ])("%i then %i keeps %i", (current, incoming, expected) => {
    expect(laterReadPosition(p(current), p(incoming)).id).toBe(p(expected).id);
  });

  it("keeps the current object itself when nothing advanced", () => {
    const current = p(105);
    expect(laterReadPosition(current, p(103))).toBe(current);
    expect(laterReadPosition(current, p(105))).toBe(current);
  });

  it("takes any position over no cursor at all", () => {
    expect(laterReadPosition(null, p(3)).id).toBe(p(3).id);
  });

  it("converges on the greatest whatever order positions arrive in", () => {
    const orders = [
      [120, 150, 130],
      [150, 120, 130],
      [130, 150, 120],
    ];
    for (const order of orders) {
      const cursor = order.reduce<ReturnType<typeof p> | null>(
        (current, n) => laterReadPosition(current, p(n)),
        null,
      );
      expect(cursor?.id).toBe(p(150).id);
    }
  });
});

describe("isReadThrough", () => {
  it("is true at and before the cursor, false after it and without one", () => {
    expect(isReadThrough(p(5), p(4))).toBe(true);
    expect(isReadThrough(p(5), p(5))).toBe(true);
    expect(isReadThrough(p(5), p(6))).toBe(false);
    expect(isReadThrough(undefined, p(1))).toBe(false);
  });
});

describe("unreadAfter", () => {
  const messages = [msg(1), msg(2), msg(3, ME), msg(4), msg(5, THEM, "removed"), msg(6)];

  it("counts eligible messages after the cursor only", () => {
    expect(unreadAfter(messages, p(1), ME)).toBe(3);
    expect(unreadAfter(messages, p(2), ME)).toBe(2);
    expect(unreadAfter(messages, p(4), ME)).toBe(1);
    expect(unreadAfter(messages, p(6), ME)).toBe(0);
  });

  it("never counts the reader's own messages, nor removed ones", () => {
    expect(unreadAfter([msg(1), msg(2, ME), msg(3, THEM, "removed")], p(1), ME)).toBe(0);
  });

  it("does not stop at an own message stamped earlier than the cursor", () => {
    // An optimistic send carries the browser's clock; it is not a position.
    const skewed = { ...msg(9, ME), createdAt: "2026-07-15T09:00:00Z" };
    expect(unreadAfter([msg(1), msg(2), skewed, msg(3)], p(1), ME)).toBe(2);
  });

  it("measures by position when the cursor message is not in the window", () => {
    expect(unreadAfter([msg(10), msg(11), msg(12)], p(10), ME)).toBe(2);
    // Same instant as m010, later id: m010 is behind it, m011 and m012 after.
    expect(unreadAfter([msg(10), msg(11), msg(12)], { ...p(10), id: "m010z" }, ME)).toBe(2);
  });
});

describe("unreadAfter from a server read point", () => {
  it("counts from the end of an instant when the point carries no message", () => {
    const messages = [msg(1), msg(2), msg(3)];
    // A legacy point at m2's instant: m2 and everything at that instant is read.
    expect(unreadAfter(messages, { createdAt: msg(2).createdAt, id: null }, ME)).toBe(1);
  });
});

describe("pointInWindow", () => {
  const messages = [msg(10), msg(11), msg(12)];

  it("accepts a point at or after the first loaded message", () => {
    expect(pointInWindow(p(10), messages)).toBe(true);
    expect(pointInWindow(p(12), messages)).toBe(true);
    expect(pointInWindow({ createdAt: msg(13).createdAt, id: null }, messages)).toBe(true);
  });

  it("refuses a point older than the window, no point, and an empty window", () => {
    expect(pointInWindow(p(9), messages)).toBe(false);
    expect(pointInWindow(null, messages)).toBe(false);
    expect(pointInWindow(undefined, messages)).toBe(false);
    expect(pointInWindow(p(10), [])).toBe(false);
  });
});

describe("openingReadCursor", () => {
  const messages = [msg(1), msg(2), msg(3), msg(4)];

  it("is the newest message when nothing was unread", () => {
    expect(openingReadCursor(messages, ME, 0)?.id).toBe(p(4).id);
  });

  it("is the message just before the first unread", () => {
    expect(openingReadCursor(messages, ME, 2)?.id).toBe(p(2).id);
  });

  it("is null when the boundary is older than the loaded window", () => {
    expect(openingReadCursor(messages, ME, 4)).toBeNull();
    expect(openingReadCursor(messages, ME, 9)).toBeNull();
    expect(openingReadCursor([], ME, 3)).toBeNull();
  });
});

describe("projectUnread", () => {
  const messages = [msg(1), msg(2), msg(3), msg(4), msg(5)];

  it("projects the remaining unread from the cursor once it is inside the window", () => {
    const base = { messages, currentUserId: ME, unreadCountAtOpen: 5, openTail: p(5) };
    expect(projectUnread({ ...base, cursor: p(2) })).toBe(3);
    expect(projectUnread({ ...base, cursor: p(4) })).toBe(1);
    expect(projectUnread({ ...base, cursor: p(5) })).toBe(0);
  });

  it("keeps the opening count, plus arrivals, while the cursor is before the window", () => {
    const withArrivals = [...messages, msg(6), msg(7, ME)];
    expect(
      projectUnread({
        messages: withArrivals,
        currentUserId: ME,
        cursor: null,
        unreadCountAtOpen: 30,
        openTail: p(5),
      }),
    ).toBe(31);
  });

  it("does not count history the reader scrolls back to", () => {
    // read cursor 1000, viewport at 700: the cursor is what counts.
    expect(
      projectUnread({
        messages,
        currentUserId: ME,
        cursor: p(5),
        unreadCountAtOpen: 0,
        openTail: p(5),
      }),
    ).toBe(0);
  });
});

describe("unreadEpoch ordering (#1316)", () => {
  it("normalizes missing epoch to 0", () => {
    expect(readEpochOf(undefined)).toBe(0);
    expect(readEpochOf(null)).toBe(0);
    expect(readEpochOf({})).toBe(0);
    expect(readEpochOf({ unreadEpoch: 3 })).toBe(3);
  });

  it("orders higher epoch ahead even when its read cursor is earlier", () => {
    const olderEpochLaterCursor = { readThrough: p(10), unreadEpoch: 0 };
    const newerEpochEarlierCursor = { readThrough: p(2), unreadEpoch: 1 };
    expect(isReadStateBehind(olderEpochLaterCursor, newerEpochEarlierCursor)).toBe(true);
    expect(isReadStateAhead(newerEpochEarlierCursor, olderEpochLaterCursor)).toBe(true);
    expect(isReadStateBehind(newerEpochEarlierCursor, olderEpochLaterCursor)).toBe(false);
  });

  it("falls back to readThrough comparison within the same epoch", () => {
    expect(
      isReadStateBehind(
        { readThrough: p(2), unreadEpoch: 2 },
        { readThrough: p(5), unreadEpoch: 2 },
      ),
    ).toBe(true);
    expect(
      isReadStateAhead(
        { readThrough: p(5), unreadEpoch: 2 },
        { readThrough: p(2), unreadEpoch: 2 },
      ),
    ).toBe(true);
    expect(
      isReadStateBehind(
        { readThrough: p(5), unreadEpoch: 2 },
        { readThrough: p(5), unreadEpoch: 2 },
      ),
    ).toBe(false);
  });
});

describe("positions by message_seq (#1221)", () => {
  const seq = (n: number, messageSeq: string) => ({ ...msg(n), messageSeq });

  it("does not take a late commit for read because it is older than the cursor", () => {
    const late = seq(1, "12");
    const cursor = seq(2, "11");
    expect(isReadThrough(cursor, late)).toBe(false);
    expect(unreadAfter([cursor, late], cursor, ME)).toBe(1);
  });

  it("does not know read a position without one", () => {
    expect(isReadThrough(seq(2, "11"), msg(1))).toBe(false);
    expect(isReadThrough(msg(2), seq(1, "12"))).toBe(true);
  });

  it("opens just before the first unread the server names, not the counted one", () => {
    const messages = Array.from({ length: 150 }, (_, i) => seq(i + 1, String(i + 1)));
    expect(openingReadCursor(messages, ME, 100, "5")?.messageSeq).toBe("4");
  });
});

describe("parseReadCursor — the read_cursor block of read_cursor.updated (#1223)", () => {
  const point = { created_at: "2026-07-15T10:03:00.123456Z", message_id: "m-1" };

  it("reads a point, and keeps its sequences as the strings they are", () => {
    expect(
      parseReadCursor({
        unread_epoch: 3,
        read_through: { ...point, message_seq: "9007199254740993" },
        read_seq: "9007199254740995",
      }),
    ).toEqual({
      unreadEpoch: 3,
      readThrough: {
        createdAt: point.created_at,
        id: "m-1",
        messageSeq: "9007199254740993",
      },
      readSeq: "9007199254740995",
    });
  });

  it("reads nothing read, an instant without a message, and an absent read_seq", () => {
    expect(parseReadCursor({ unread_epoch: 0, read_through: null })).toEqual({
      unreadEpoch: 0,
      readThrough: null,
    });
    expect(
      parseReadCursor({ unread_epoch: 0, read_through: { ...point, message_id: null } }),
    ).toEqual({ unreadEpoch: 0, readThrough: { createdAt: point.created_at, id: null } });
  });

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["text", "cursor"],
    ["no epoch", { read_through: point }],
    ["a negative epoch", { unread_epoch: -1, read_through: point }],
    ["an epoch in text", { unread_epoch: "3", read_through: point }],
    ["a fractional epoch", { unread_epoch: 1.5, read_through: point }],
    ["no point at all", { unread_epoch: 1 }],
    ["a point without an instant", { unread_epoch: 1, read_through: { message_id: "m-1" } }],
    [
      "an instant that is none",
      { unread_epoch: 1, read_through: { ...point, created_at: "yesterday" } },
    ],
    ["a numeric id", { unread_epoch: 1, read_through: { ...point, message_id: 7 } }],
    // Half of a position is another position, so it is no position.
    ["a numeric message_seq", { unread_epoch: 1, read_through: { ...point, message_seq: 7 } }],
    ["a numeric read_seq", { unread_epoch: 1, read_through: point, read_seq: 7 }],
    ["a read_seq that is no number", { unread_epoch: 1, read_through: point, read_seq: "7.0" }],
  ])("refuses %s whole", (_name, raw) => {
    expect(parseReadCursor(raw)).toBeUndefined();
  });
});
