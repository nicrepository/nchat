/**
 * olderPagesSettled — the "an older page came back" signal (#1088).
 *
 * The opening position's bounded search waits on it, so it has to move for
 * every page that comes back, including the ones that change nothing else.
 */

import { describe, expect, it } from "vitest";

import type { Message } from "../chatTypes";
import { reducer } from "./reducer";
import { initialState, type MessagesState } from "./types";

function message(id: string): Message {
  return { id } as unknown as Message;
}

function loaded(...messages: Message[]): MessagesState {
  return reducer(initialState, { type: "loaded", page: { messages, nextCursor: "c1" } });
}

describe("olderPagesSettled", () => {
  it("starts from zero on every load", () => {
    const paged = reducer(loaded(message("m2")), {
      type: "prepended",
      cursor: "c1",
      page: { messages: [message("m1")], nextCursor: "c2" },
    });
    expect(paged.olderPagesSettled).toBe(1);

    expect(
      reducer(paged, { type: "loaded", page: { messages: [], nextCursor: "" } }),
    ).toMatchObject({ olderPagesSettled: 0 });
  });

  it("counts a page that only repeated loaded messages, though the array is unchanged", () => {
    const before = loaded(message("m1"), message("m2"));
    const after = reducer(before, {
      type: "prepended",
      cursor: "c1",
      page: { messages: [message("m1")], nextCursor: "c2" },
    });

    expect(after.messages).toBe(before.messages);
    expect(after).toMatchObject({ nextCursor: "c2", olderPagesSettled: 1 });
  });

  it("counts an empty page, and one that left the cursor where it was", () => {
    const after = reducer(loaded(message("m2")), {
      type: "prepended",
      cursor: "c1",
      page: { messages: [], nextCursor: "c1" },
    });
    expect(after).toMatchObject({ nextCursor: "c1", olderPagesSettled: 1 });
  });

  it("ignores a request that starts from a cursor the timeline has moved past", () => {
    // Batched with it, "none" would erase the "prepend" the viewport restores from.
    const paged = reducer(loaded(message("m2")), {
      type: "prepended",
      cursor: "c1",
      page: { messages: [message("m1")], nextCursor: "c2" },
    });
    expect(reducer(paged, { type: "prepending", cursor: "c1" })).toBe(paged);
  });

  it("counts a page that failed, so nothing waits on it forever", () => {
    const after = reducer(loaded(message("m2")), { type: "prepend_error", cursor: "c1" });
    expect(after).toMatchObject({ loadingMore: false, olderPagesSettled: 1 });
  });

  it("does not count a page that is merely on its way", () => {
    expect(reducer(loaded(message("m2")), { type: "prepending", cursor: "c1" })).toMatchObject({
      loadingMore: true,
      olderPagesSettled: 0,
    });
  });
});

// Issue #1099: following a quote reloads the same conversation toward its
// original; the reply being composed is the reader's, and only leaving the
// conversation discards it.
describe("the reply across a reload", () => {
  const replying = (): MessagesState => ({ ...loaded(message("m1")), replyTo: message("m1") });

  it("survives a reload of the same conversation", () => {
    const reloading = reducer(replying(), { type: "loading", keepReply: true });
    expect(reloading.replyTo?.id).toBe("m1");
    const reloaded = reducer(reloading, {
      type: "loaded",
      page: { messages: [message("m9")], nextCursor: "" },
    });
    expect(reloaded.replyTo?.id).toBe("m1");
  });

  it("is discarded when another conversation loads", () => {
    const reloading = reducer(replying(), { type: "loading" });
    expect(reloading.replyTo).toBeNull();
    expect(
      reducer(reloading, { type: "loaded", page: { messages: [], nextCursor: "" } }).replyTo,
    ).toBeNull();
  });
});
