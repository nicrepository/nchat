import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { Message } from "./chatTypes";
import type { TimelinePosition } from "./messages/messageOrder";
import MessageMoreActionsMenu from "./MessageMoreActionsMenu";
import { useReadCursor } from "./message-area/read/useReadCursor";
import type { ViewportCore } from "./message-area/viewport/useViewportCore";

function makeMsg(id: string, minute: number, senderId = "other", status = "active"): Message {
  return {
    id,
    senderId,
    senderDisplayName: "Alice",
    senderEmail: "alice@example.test",
    kind: "user",
    bodyText: `Msg ${id}`,
    bodyFormat: "v1",
    status: status as Message["status"],
    isRemoved: false,
    isEdited: false,
    editCount: 0,
    isForwarded: false,
    isFavorited: false,
    reactions: [],
    createdAt: `2026-07-15T10:${String(minute).padStart(2, "0")}:00Z`,
    updatedAt: `2026-07-15T10:${String(minute).padStart(2, "0")}:00Z`,
  };
}

describe("MessageMoreActionsMenu (#1316)", () => {
  it("opens, focuses the menu item, invokes onMarkUnread, and closes", () => {
    const message = makeMsg("m-1", 1);
    const onMarkUnread = vi.fn();
    const onOpenChange = vi.fn();
    const onActionTaken = vi.fn();

    render(
      <MessageMoreActionsMenu
        message={message}
        onMarkUnread={onMarkUnread}
        onOpenChange={onOpenChange}
        onActionTaken={onActionTaken}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Mais ações" });
    fireEvent.click(trigger);

    const menuItem = screen.getByRole("menuitem", { name: /Marcar como não lida/i });
    expect(menuItem).toHaveFocus();
    expect(onOpenChange).toHaveBeenCalledWith(true);

    fireEvent.click(menuItem);
    expect(onMarkUnread).toHaveBeenCalledWith(message);
    expect(onActionTaken).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("closes on Escape and returns focus to trigger", () => {
    render(<MessageMoreActionsMenu message={makeMsg("m-1", 1)} onMarkUnread={vi.fn()} />);

    const trigger = screen.getByRole("button", { name: "Mais ações" });
    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("renders nothing when onMarkUnread is absent", () => {
    const { container } = render(<MessageMoreActionsMenu message={makeMsg("m-1", 1)} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("handles keyboard navigation keys and ignores unrelated keys", () => {
    render(<MessageMoreActionsMenu message={makeMsg("m-1", 1)} onMarkUnread={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Mais ações" }));
    const item = screen.getByRole("menuitem", { name: /Marcar como não lida/i });

    for (const key of ["ArrowDown", "ArrowUp", "Home", "End", "Tab"]) {
      fireEvent.keyDown(document, { key });
      expect(item).toHaveFocus();
    }
  });

  it("dismisses on outside pointerdown but stays open on inside or trigger pointerdown", () => {
    const onOpenChange = vi.fn();
    render(
      <div>
        <span data-testid="outside">outside</span>
        <MessageMoreActionsMenu
          message={makeMsg("m-1", 1)}
          onMarkUnread={vi.fn()}
          onOpenChange={onOpenChange}
        />
      </div>,
    );

    const trigger = screen.getByRole("button", { name: "Mais ações" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu");

    fireEvent.pointerDown(menu);
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.pointerDown(trigger);
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.pointerDown(screen.getByTestId("outside"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("positions menu above trigger when there is no space below", () => {
    const prevHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { value: 200, configurable: true });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("role") === "menu") {
          return {
            top: 0,
            bottom: 48,
            left: 0,
            right: 210,
            width: 210,
            height: 48,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          };
        }
        return {
          top: 165,
          bottom: 190,
          left: 300,
          right: 330,
          width: 30,
          height: 25,
          x: 300,
          y: 165,
          toJSON: () => ({}),
        };
      });
    try {
      render(<MessageMoreActionsMenu message={makeMsg("m-1", 1)} onMarkUnread={vi.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: "Mais ações" }));
      const menu = screen.getByRole("menu");
      expect(menu.style.visibility).toBe("visible");
      expect(menu.style.top).toBe("113px");
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, "innerHeight", { value: prevHeight, configurable: true });
    }
  });
});

function fakeViewportCore(list: HTMLDivElement, refs: Map<string, HTMLElement>): ViewportCore {
  return {
    listRef: { current: list },
    messageRefs: { current: refs },
    ownsScrollport: () => false,
  } as unknown as ViewportCore;
}

describe("useReadCursor suspension after mark-as-unread (#1316)", () => {
  it("suspends auto-read while marked unread and resumes on scroll or interaction", () => {
    const list = document.createElement("div");
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 200,
      left: 0,
      right: 400,
      width: 400,
      height: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const row = document.createElement("div");
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue({
      top: 10,
      bottom: 60,
      left: 0,
      right: 400,
      width: 400,
      height: 50,
      x: 0,
      y: 10,
      toJSON: () => ({}),
    });
    const refs = new Map<string, HTMLElement>([["m-2", row]]);
    const core = fakeViewportCore(list, refs);
    const messages = [makeMsg("m-1", 1), makeMsg("m-2", 2)];
    const onReadProgress = vi.fn();
    const onResumeAutoRead = vi.fn();

    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });

    const { rerender } = renderHook(
      (props: {
        suspended: boolean;
        epoch: number;
        interaction: number;
        readThrough: { createdAt: string; id: string | null } | null;
      }) =>
        useReadCursor({
          core,
          messages,
          currentUserId: "me",
          unreadCountAtOpen: 1,
          serverReadThrough: props.readThrough,
          serverUnreadEpoch: props.epoch,
          serverUnreadCount: 1,
          autoReadSuspended: props.suspended,
          interactionSignal: props.interaction,
          onResumeAutoRead,
          resolved: true,
          conversationKey: "channel:c-1",
          onReadProgress,
        }),
      {
        initialProps: {
          suspended: true,
          epoch: 1,
          interaction: 0,
          readThrough: { createdAt: messages[0].createdAt, id: "m-1" },
        },
      },
    );

    // Suspended: even with window focus / visibilitychange, nothing is published.
    act(() => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(onReadProgress).not.toHaveBeenCalled();

    // User interaction (typing/sending) resumes auto-read.
    rerender({
      suspended: true,
      epoch: 1,
      interaction: 1,
      readThrough: { createdAt: messages[0].createdAt, id: "m-1" },
    });
    expect(onResumeAutoRead).toHaveBeenCalledTimes(1);

    // Once resumed, exposed row advances the cursor.
    rerender({
      suspended: false,
      epoch: 1,
      interaction: 1,
      readThrough: { createdAt: messages[0].createdAt, id: "m-1" },
    });
    expect(onReadProgress).toHaveBeenCalledWith("channel:c-1", { readThrough: messages[1] });

    // A remote mark-as-unread (epoch bump) suspends again until user scrolls.
    onReadProgress.mockClear();
    onResumeAutoRead.mockClear();
    rerender({
      suspended: false,
      epoch: 2,
      interaction: 1,
      readThrough: { createdAt: messages[0].createdAt, id: "m-1" },
    });
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(onReadProgress).not.toHaveBeenCalled();

    act(() => {
      list.dispatchEvent(new Event("scroll"));
    });
    expect(onResumeAutoRead).toHaveBeenCalledTimes(1);
    expect(onReadProgress).toHaveBeenCalledWith("channel:c-1", { readThrough: messages[1] });

    // A second remote mark-as-unread (epoch bump) can also be resumed by interactionSignal.
    onReadProgress.mockClear();
    rerender({
      suspended: false,
      epoch: 3,
      interaction: 1,
      readThrough: { createdAt: messages[0].createdAt, id: "m-1" },
    });
    expect(onReadProgress).not.toHaveBeenCalled();

    rerender({
      suspended: false,
      epoch: 3,
      interaction: 2,
      readThrough: { createdAt: messages[0].createdAt, id: "m-1" },
    });
    expect(onReadProgress).toHaveBeenCalledWith("channel:c-1", { readThrough: messages[1] });
  });

  it("does not take back as read what was on screen when another device marked it unread (#1416)", () => {
    const rect = (top: number, bottom: number) =>
      ({ top, bottom, height: bottom - top }) as DOMRect;
    const list = document.createElement("div");
    const row = document.createElement("div");
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(rect(0, 200));
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(rect(10, 60));
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const core = fakeViewportCore(list, new Map([["m-2", row]]));
    const messages = [makeMsg("m-1", 1), makeMsg("m-2", 2)];
    const at = (message: Message) => ({ createdAt: message.createdAt, id: message.id });
    const onReadProgress = vi.fn();
    const { rerender } = renderHook(
      (props: { epoch: number; readThrough: TimelinePosition; unread: number }) =>
        useReadCursor({
          core,
          messages,
          currentUserId: "me",
          unreadCountAtOpen: 1,
          serverReadThrough: props.readThrough,
          serverUnreadEpoch: props.epoch,
          serverUnreadCount: props.unread,
          resolved: true,
          conversationKey: "channel:c-1",
          onReadProgress,
        }),
      { initialProps: { epoch: 0, readThrough: at(messages[0]), unread: 1 } },
    );
    expect(onReadProgress).toHaveBeenCalledTimes(1);
    rerender({ epoch: 0, readThrough: at(messages[1]), unread: 0 });

    // The other device rewinds it, and this one renders again on its own.
    const rewound = { epoch: 1, readThrough: at(messages[0]), unread: 1 };
    rerender(rewound);
    rerender({ ...rewound });
    expect(onReadProgress).toHaveBeenCalledTimes(1);

    // Scrolling is the reader reading here again.
    act(() => list.dispatchEvent(new Event("scroll")));
    expect(onReadProgress).toHaveBeenCalledTimes(2);
  });
});

describe("useReadCursor — a point confirmed before its count (#1223)", () => {
  const rect = (top: number, bottom: number) => ({ top, bottom, height: bottom - top }) as DOMRect;
  const messages = [makeMsg("m-2", 2), makeMsg("m-3", 3), makeMsg("m-4", 4)];
  const point = (minute: number) => ({
    id: `m-${minute}`,
    createdAt: `2026-07-15T10:${String(minute).padStart(2, "0")}:00Z`,
  });

  /** A timeline of m-2..m-4 with m-4 on screen and somebody looking. */
  function openTimeline(initialProps: {
    epoch: number;
    readThrough: TimelinePosition | null;
    unread: number | undefined;
    unreadAtOpen?: number;
  }) {
    const list = document.createElement("div");
    const row = document.createElement("div");
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(rect(0, 200));
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(rect(10, 60));
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const core = fakeViewportCore(list, new Map([["m-4", row]]));
    const onReadProgress = vi.fn();
    const hook = renderHook(
      (props: typeof initialProps) =>
        useReadCursor({
          core,
          messages,
          currentUserId: "me",
          unreadCountAtOpen: props.unreadAtOpen ?? 0,
          serverReadThrough: props.readThrough,
          serverUnreadEpoch: props.epoch,
          serverUnreadCount: props.unread,
          resolved: true,
          conversationKey: "channel:c-1",
          onReadProgress,
        }),
      { initialProps },
    );
    return { ...hook, onReadProgress };
  }

  it("stops reading at once, shows what it holds, then takes the server's count", () => {
    const { result, rerender, onReadProgress } = openTimeline({
      epoch: 0,
      readThrough: point(4),
      unread: 0,
    });
    expect(result.current.unreadCount).toBe(0);

    // Marked unread elsewhere from before the loaded window: no count yet.
    rerender({ epoch: 1, readThrough: point(1), unread: undefined });
    expect(result.current.unreadCount).toBe(3);
    rerender({ epoch: 1, readThrough: point(1), unread: 9 });
    expect(result.current.unreadCount).toBe(9);
    // Taken once: later counts of the same epoch are the sidebar's.
    rerender({ epoch: 1, readThrough: point(1), unread: 12 });
    expect(result.current.unreadCount).toBe(9);
    expect(onReadProgress).not.toHaveBeenCalled();
  });

  it("does not take an opening count from before the epoch as everything read", () => {
    const { result, rerender, onReadProgress } = openTimeline({
      epoch: 1,
      readThrough: point(2),
      unread: undefined,
    });
    expect(result.current.unreadCount).toBe(2);
    rerender({ epoch: 1, readThrough: point(2), unread: 2 });
    expect(result.current.unreadCount).toBe(2);
    expect(onReadProgress).not.toHaveBeenCalled();
  });
});
