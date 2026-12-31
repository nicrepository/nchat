import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { flushResizeObservers, observedElements } from "../../../setupTests";
import type { Message } from "../../chatTypes";
import type { ViewportCore } from "../viewport/useViewportCore";
import { EXPOSURE_MS, useExposureDetection } from "./useExposureDetection";
import { useReadCursor } from "./useReadCursor";

const VIEWPORT = 200;

let refs: Map<string, HTMLElement>;
let list: HTMLDivElement;
let content: HTMLDivElement;
let owned: boolean;
let focused: boolean;
let visibility: DocumentVisibilityState;
let onExposed: ReturnType<typeof vi.fn<(ids: string[]) => string[] | void>>;

function message(n: number, overrides: Partial<Message> = {}): Message {
  return {
    id: `m-${n}`,
    senderId: "other",
    kind: "user",
    status: "active",
    bodyText: "x",
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(),
    ...overrides,
  } as Message;
}

const messages = [1, 2, 3, 4].map((n) => message(n));

function box(element: HTMLElement, top: number, height: number) {
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, top, 100, height));
}

/** Mounts a row, as a new element: what a remount does. */
function mount(id: string, top: number, height = 50): HTMLElement {
  const row = document.createElement("div");
  box(row, top, height);
  refs.set(id, row);
  return row;
}

function core(): ViewportCore {
  return {
    listRef: { current: list },
    contentRef: { current: content },
    messageRefs: { current: refs },
    ownsScrollport: () => owned,
  } as unknown as ViewportCore;
}

function detect(initial: { contextKey?: string; enabled?: boolean; messages?: Message[] } = {}) {
  const viewport = core();
  return renderHook(
    (props: typeof initial) =>
      useExposureDetection({
        core: viewport,
        messages: props.messages ?? messages,
        currentUserId: "me",
        enabled: props.enabled ?? true,
        exposure: { contextKey: props.contextKey ?? "s1:channel:c-1", onExposed },
      }),
    { initialProps: initial },
  );
}

const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const scroll = () => act(() => void list.dispatchEvent(new Event("scroll")));
const exposed = () => onExposed.mock.calls.flatMap(([ids]) => ids);

beforeEach(() => {
  vi.useFakeTimers();
  refs = new Map();
  list = document.createElement("div");
  content = document.createElement("div");
  box(list, 0, VIEWPORT);
  owned = false;
  focused = true;
  visibility = "visible";
  onExposed = vi.fn();
  // A frame comes at once, except where a test is about its delay.
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((look) => {
    look(performance.now());
    return 0;
  });
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("useExposureDetection (#1364)", () => {
  it("reports a row after 500 ms on screen, not before, and once", () => {
    mount("m-1", 0);
    detect();
    pass(EXPOSURE_MS - 1);
    expect(onExposed).not.toHaveBeenCalled();
    pass(1);
    expect(onExposed.mock.calls).toEqual([[["m-1"]]]);
    scroll();
    pass(5000);
    expect(onExposed).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts from the frame that shows the row, not from its commit", () => {
    const frames: FrameRequestCallback[] = [];
    vi.mocked(window.requestAnimationFrame).mockImplementation((look) => frames.push(look));
    mount("m-1", 0);
    detect();
    pass(400); // The page is busy: committed, not painted.
    act(() => frames.at(-1)?.(performance.now()));
    pass(EXPOSURE_MS - 1);
    expect(onExposed).not.toHaveBeenCalled();
    pass(1);
    expect(exposed()).toEqual(["m-1"]);
  });

  it("times each row from its own arrival, with one timer", () => {
    mount("m-1", 0);
    detect();
    pass(300);
    mount("m-2", 60);
    scroll();
    expect(vi.getTimerCount()).toBe(1);
    pass(200);
    expect(exposed()).toEqual(["m-1"]);
    pass(299);
    expect(exposed()).toEqual(["m-1"]);
    pass(1);
    expect(exposed()).toEqual(["m-1", "m-2"]);
  });

  it("starts again after a break and never adds the pieces up", () => {
    const row = mount("m-1", 0);
    detect();
    for (let i = 0; i < 3; i++) {
      pass(400);
      box(row, VIEWPORT + 10, 50);
      scroll();
      pass(100);
      box(row, 0, 50);
      scroll();
    }
    pass(EXPOSURE_MS - 1);
    expect(onExposed).not.toHaveBeenCalled();
    pass(1);
    expect(exposed()).toEqual(["m-1"]);
  });

  it("credits nothing passed over by a fast scroll or a jump to the end", () => {
    const rows = messages.map((m, i) => mount(m.id, i * 210));
    detect();
    for (let step = 1; step < rows.length; step++) {
      pass(100);
      rows.forEach((row, i) => box(row, (i - step) * 210, 50));
      scroll();
    }
    pass(EXPOSURE_MS);
    expect(exposed()).toEqual(["m-4"]);
  });

  it.each([
    [
      "the window loses focus",
      () => void (focused = false),
      () => void (focused = true),
      window,
      "blur",
      "focus",
    ],
    [
      "the tab is hidden",
      () => void (visibility = "hidden"),
      () => void (visibility = "visible"),
      document,
      "visibilitychange",
      "visibilitychange",
    ],
    // The page may still claim focus while it handles the blur.
    ["a blur the page does not admit to", () => {}, () => {}, window, "blur", "focus"],
  ])("starts again when %s", (_, lose, regain, target, lost, regained) => {
    mount("m-1", 0);
    detect();
    pass(400);
    lose();
    act(() => void target.dispatchEvent(new Event(lost)));
    pass(200);
    regain();
    act(() => void target.dispatchEvent(new Event(regained)));
    pass(EXPOSURE_MS - 1);
    expect(onExposed).not.toHaveBeenCalled();
    pass(1);
    expect(exposed()).toEqual(["m-1"]);
  });

  it("asks a row taller than the viewport for half the viewport", () => {
    const row = mount("m-1", VIEWPORT - 99, 1000);
    detect();
    pass(1000);
    expect(onExposed).not.toHaveBeenCalled();
    box(row, VIEWPORT - 100, 1000);
    scroll();
    // Reading down inside it is one continuous exposure.
    pass(300);
    box(row, -600, 1000);
    scroll();
    pass(200);
    expect(exposed()).toEqual(["m-1"]);
  });

  // The queue was full (E5): not lost, and not asked about twice a second either.
  it.each([
    ["scrolled away and back", (row: HTMLElement) => box(row, VIEWPORT + 10, 50)],
    ["unmounted and mounted again", () => void refs.delete("m-1")],
  ])("offers a refused row again only once it was %s", (_, leave) => {
    const row = mount("m-1", 0);
    mount("m-2", 60);
    onExposed.mockReturnValueOnce(["m-1"]);
    detect();
    pass(EXPOSURE_MS);
    scroll();
    pass(5000);
    expect(onExposed.mock.calls).toEqual([[["m-1", "m-2"]]]);
    leave(row);
    scroll();
    mount("m-1", 0);
    scroll();
    pass(EXPOSURE_MS - 1);
    expect(onExposed).toHaveBeenCalledTimes(1);
    pass(1);
    expect(onExposed.mock.calls[1]).toEqual([["m-1"]]);
  });

  it("restarts a remounted row and drops one that was unmounted", () => {
    mount("m-1", 0);
    mount("m-2", 60);
    const { rerender } = detect();
    pass(400);
    mount("m-1", 0);
    refs.delete("m-2");
    rerender({});
    pass(400);
    expect(onExposed).not.toHaveBeenCalled();
    pass(100);
    expect(exposed()).toEqual(["m-1"]);
  });

  it("credits a reused element to the message it shows now", () => {
    const row = mount("m-1", 0);
    const { rerender } = detect();
    pass(400);
    refs.delete("m-1");
    refs.set("m-2", row);
    rerender({});
    pass(400);
    expect(onExposed).not.toHaveBeenCalled();
    pass(100);
    expect(exposed()).toEqual(["m-2"]);
  });

  it("notices a reflow that moves a row off the screen without a scroll", () => {
    const row = mount("m-1", 0);
    detect();
    pass(300);
    box(row, VIEWPORT, 50);
    act(() => flushResizeObservers());
    pass(100);
    box(row, 0, 50);
    act(() => flushResizeObservers());
    pass(400);
    expect(onExposed).not.toHaveBeenCalled();
    pass(100);
    expect(exposed()).toEqual(["m-1"]);
  });

  it("reads nothing off a deep link, a navigation or a prepend, then counts from its end", () => {
    mount("m-1", 0);
    detect();
    pass(400);
    owned = true;
    scroll();
    pass(3000);
    expect(onExposed).not.toHaveBeenCalled();
    // The trip ends with no scroll event and no commit.
    owned = false;
    pass(EXPOSURE_MS);
    expect(onExposed).not.toHaveBeenCalled();
    pass(EXPOSURE_MS);
    expect(exposed()).toEqual(["m-1"]);
  });

  it("waits for the opening position, and forgets what a suspension interrupted", () => {
    mount("m-1", 0);
    const { rerender } = detect({ enabled: false });
    pass(5000);
    rerender({ enabled: true });
    pass(400);
    rerender({ enabled: false });
    rerender({ enabled: true });
    pass(499);
    expect(onExposed).not.toHaveBeenCalled();
    pass(1);
    expect(exposed()).toEqual(["m-1"]);
  });

  it("keeps no state across a conversation or session change", () => {
    mount("m-1", 0);
    const { rerender, unmount } = detect();
    pass(400);
    rerender({ contextKey: "s1:channel:c-2" });
    pass(499);
    expect(onExposed).not.toHaveBeenCalled();
    pass(1);
    expect(exposed()).toEqual(["m-1"]);
    rerender({ contextKey: "s2:channel:c-2" });
    pass(EXPOSURE_MS);
    expect(exposed()).toEqual(["m-1", "m-1"]);

    mount("m-2", 60);
    rerender({ contextKey: "s2:channel:c-2" });
    unmount();
    pass(EXPOSURE_MS);
    expect(exposed()).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(observedElements()).toEqual([]);
  });

  it("ignores the reader's own, system and removed messages, even removed meanwhile", () => {
    const all = [
      message(1, { senderId: "me" }),
      message(2, { kind: "system" }),
      message(3, { status: "deleted" }),
      message(4),
    ];
    all.forEach((m, i) => mount(m.id, i * 50));
    const { rerender } = detect({ messages: all });
    pass(400);
    rerender({ messages: [...all.slice(0, 3), message(4, { status: "deleted" })] });
    pass(5000);
    expect(onExposed).not.toHaveBeenCalled();
  });
});

describe("exposure inside the read cursor", () => {
  function read(exposure: boolean) {
    const viewport = core();
    const onReadProgress = vi.fn();
    const hook = renderHook(
      (props: { epoch: number; interaction: number; suspended: boolean }) =>
        useReadCursor({
          core: viewport,
          messages,
          currentUserId: "me",
          unreadCountAtOpen: 1,
          serverReadThrough: { createdAt: messages[2].createdAt, id: "m-3" },
          serverUnreadEpoch: props.epoch,
          serverUnreadCount: 1,
          autoReadSuspended: props.suspended,
          interactionSignal: props.interaction,
          resolved: true,
          conversationKey: "channel:c-1",
          onReadProgress,
          exposure: exposure ? { contextKey: "s1:channel:c-1", onExposed } : undefined,
        }),
      { initialProps: { epoch: 0, interaction: 0, suspended: false } },
    );
    return { ...hook, onReadProgress };
  }

  it("reports a message behind the cursor, which does not move", () => {
    mount("m-1", 0);
    const { onReadProgress } = read(true);
    pass(EXPOSURE_MS);
    expect(exposed()).toEqual(["m-1"]);
    expect(onReadProgress).not.toHaveBeenCalled();
  });

  it("does not take the cursor passing a message for an exposure", () => {
    mount("m-4", 0);
    const { onReadProgress } = read(true);
    expect(onReadProgress).toHaveBeenCalledTimes(1);
    expect(onExposed).not.toHaveBeenCalled();
    pass(EXPOSURE_MS);
    expect(exposed()).toEqual(["m-4"]);
  });

  it("stops while the conversation is marked unread, here or elsewhere", () => {
    mount("m-1", 0);
    const { rerender } = read(true);
    pass(400);
    rerender({ epoch: 1, interaction: 0, suspended: false });
    pass(5000);
    rerender({ epoch: 1, interaction: 1, suspended: true });
    pass(5000);
    expect(onExposed).not.toHaveBeenCalled();
    rerender({ epoch: 1, interaction: 1, suspended: false });
    pass(EXPOSURE_MS);
    expect(exposed()).toEqual(["m-1"]);
  });

  it("does nothing at all without the capability", () => {
    const fetching = vi.spyOn(globalThis, "fetch");
    const storing = vi.spyOn(Storage.prototype, "setItem");
    const listening = vi.spyOn(window, "addEventListener");
    const measured = mount("m-1", 0);
    mount("m-4", 60);
    const { onReadProgress } = read(false);
    scroll();
    pass(5000);
    // The cursor works as before, and nothing was added beside it.
    expect(onReadProgress).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(observedElements()).toEqual([]);
    expect(listening.mock.calls.map(([type]) => type)).not.toContain("blur");
    // One measure per look of the cursor's own: the two commits and the scroll.
    const withoutCapability = vi.mocked(measured.getBoundingClientRect).mock.calls.length;
    expect(withoutCapability).toBeLessThanOrEqual(3);
    expect(fetching).not.toHaveBeenCalled();
    expect(storing).not.toHaveBeenCalled();
  });
});
