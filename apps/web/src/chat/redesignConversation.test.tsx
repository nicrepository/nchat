/**
 * What the redesign changes in the markup of the sidebar, the header and the
 * messages (issue #1384), and that none of it exists with the switch off.
 */

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setRedesign } from "../redesign/appearance";
import ChatSidebar from "./ChatSidebar";
import type { Message } from "./chatTypes";
import { emptyEmojiUsage } from "./emoji/emojiUsage";
import MessageBubble, { type MessageBubbleProps } from "./MessageBubble";
import { HeaderChannel, HeaderDM } from "./message-area/ConversationHeader";
import type { PresenceState } from "./presence";

const presence = vi.hoisted(() => ({ state: "unknown" as PresenceState }));

vi.mock("./presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./presence")>()),
  usePresence: () => presence.state,
  usePresenceDetail: () => ({ state: presence.state }),
}));

beforeEach(() => setRedesign(true));
afterEach(() => {
  setRedesign(false);
  presence.state = "unknown";
});

const message: Message = {
  id: "msg-1",
  senderId: "me",
  senderDisplayName: "Marina",
  senderEmail: "marina@example.test",
  kind: "user",
  bodyText: "vou ajustar",
  bodyFormat: "v2",
  isRemoved: false,
  status: "active",
  linkSafetyState: "",
  deletedAt: null,
  createdAt: "2026-09-15T12:00:00Z",
  updatedAt: "2026-09-15T12:00:00Z",
  isEdited: false,
  editCount: 0,
  reactions: [],
  isFavorited: false,
  isForwarded: false,
};

function propsFor(overrides: Partial<MessageBubbleProps> = {}): MessageBubbleProps {
  return {
    message,
    currentUserId: "me",
    workspaceId: "ws",
    onToggleReaction: vi.fn(),
    onReplyMessage: vi.fn(),
    onReferenceMessage: vi.fn(),
    onToggleFavorite: vi.fn(),
    onEditMessage: vi.fn(),
    onEditForbidden: vi.fn(),
    onDeleteMessage: vi.fn(),
    onOpenAuthorDM: vi.fn(),
    emojiUsage: emptyEmojiUsage,
    onEmojiToneChange: vi.fn(),
    recentReactionEmojis: [],
    reactionMenuVisible: false,
    onReactionMenuVisibleChange: vi.fn(),
    pickerOpen: false,
    onPickerOpenChange: vi.fn(),
    ...overrides,
  };
}

function renderBubble(overrides: Partial<MessageBubbleProps> = {}) {
  render(<MessageBubble {...propsFor(overrides)} />);
  return screen.getByTestId("chat-msg-bubble");
}

describe("messages", () => {
  it("says the reader's own message is theirs to who cannot see the side it is on", () => {
    presence.state = "online";
    const row = renderBubble({ isMine: true });
    expect(within(row).getByText("Você")).toHaveClass("sr-only");
    expect(within(row).queryByTestId("chat-msg-sender")).not.toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: /Abrir conversa/ })).not.toBeInTheDocument();
    expect(within(row).queryByTestId("chat-msg-sender-presence")).not.toBeInTheDocument();
    expect(row.querySelector(".chat-msg-area__msg-avatar")).toBeNull();
  });

  it("does not repeat it on a grouped message", () => {
    const row = renderBubble({ isMine: true, isGrouped: true });
    expect(within(row).queryByText("Você")).not.toBeInTheDocument();
  });

  it("keeps the way to someone else's conversation", () => {
    const row = renderBubble();
    expect(
      within(row).getByRole("button", { name: "Abrir conversa com Marina" }),
    ).toBeInTheDocument();
  });

  it("leaves the reader's own message unsigned with the switch off", () => {
    setRedesign(false);
    const row = renderBubble({ isMine: true });
    expect(within(row).queryByText("Você")).not.toBeInTheDocument();
    expect(within(row).queryByTestId("chat-msg-sender")).not.toBeInTheDocument();
    expect(row.querySelector(".chat-msg-area__msg-avatar")).toBeNull();
  });
});

describe("header", () => {
  it.each([
    [false, "Canal público"],
    [true, "Canal privado"],
  ])("says what kind of channel it is (private: %s)", (isPrivate, kind) => {
    render(<HeaderChannel name="geral" isPrivate={isPrivate} />);
    expect(screen.getByText(kind)).toBeInTheDocument();
  });

  it("calls a group a group", () => {
    render(<HeaderDM name="Lançamento" conversation={{ type: "group" }} />);
    expect(screen.getByText("Grupo")).toBeInTheDocument();
  });

  it("says how the other person is once, with a shape and a word", () => {
    presence.state = "dnd";
    render(<HeaderDM name="Rafael" counterpart={{ userId: "u-2", displayName: "Rafael" }} />);
    const status = screen.getByTestId("chat-msg-header-presence");
    expect(status).toHaveTextContent("Não perturbe");
    expect(within(status).getByTestId("presence-dot")).toHaveAttribute("data-presence", "dnd");
  });

  it("claims nothing before the server has answered", () => {
    render(<HeaderDM name="Rafael" counterpart={{ userId: "u-2", displayName: "Rafael" }} />);
    expect(screen.queryByTestId("chat-msg-header-presence")).not.toBeInTheDocument();
  });

  it("has no second line with the switch off", () => {
    setRedesign(false);
    render(<HeaderChannel name="geral" isPrivate={false} />);
    expect(screen.queryByText("Canal público")).not.toBeInTheDocument();
  });
});

describe("sidebar", () => {
  function renderSidebar(onOpenSearch = vi.fn()) {
    render(
      <MemoryRouter>
        <ChatSidebar
          state={{ status: "loading" }}
          retry={vi.fn()}
          onOpenSearch={onOpenSearch}
          draftSummaries={new Map()}
        />
      </MemoryRouter>,
    );
    return onOpenSearch;
  }

  it("shows the product's name alone, and names both global actions", async () => {
    const onOpenSearch = renderSidebar();
    expect(screen.getByRole("link", { name: "Nchat" })).toBeInTheDocument();
    expect(screen.queryByText("Workspace Nic-Labs")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Nova conversa" })).toBeDisabled();
    const search = screen.getByRole("button", { name: "Buscar no NChat" });
    expect(search).toHaveTextContent("Buscar");
    await userEvent.click(search);
    expect(onOpenSearch).toHaveBeenCalledOnce();
  });

  it("reaches them in the order they are drawn", () => {
    renderSidebar();
    const [create, search] = [/Nova conversa/, /Buscar/].map((name) =>
      screen.getByRole("button", { name }),
    );
    expect(create.compareDocumentPosition(search)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });
});

describe("message toolbar", () => {
  const box = (left: number, top: number, width: number, height: number) =>
    new DOMRect(left, top, width, height);
  let bubble: DOMRect;

  beforeEach(() => {
    bubble = box(100, 200, 300, 20);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      if (this.classList.contains("chat-msg-area__list")) return box(0, 60, 1000, 540);
      if (this.classList.contains("chat-msg-area__msg-bubble")) return bubble;
      if (this.getAttribute("role") === "toolbar") return box(0, 0, 300, 36);
      return box(0, 0, 0, 0);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function show(overrides: Partial<MessageBubbleProps> = {}) {
    const onReactionMenuVisibleChange = vi.fn();
    render(
      <div className="chat-msg-area__list">
        <MessageBubble
          {...propsFor({ reactionMenuVisible: true, onReactionMenuVisibleChange, ...overrides })}
        />
      </div>,
    );
    return onReactionMenuVisibleChange;
  }

  const toolbar = () => screen.getByRole("toolbar", { name: "Reagir à mensagem" });

  it.each([
    [true, "97px"],
    [false, "603px"],
  ])("opens on the side the message leaves free (own: %s)", (isMine, left) => {
    bubble = box(400, 200, 200, 20);
    show({ isMine });
    expect(toolbar()).toHaveStyle({ left, top: "192px", visibility: "visible" });
  });

  it("rests on the end of a line that leaves no room beside it", () => {
    bubble = box(100, 200, 890, 60);
    const onVisibleChange = show();
    expect(toolbar()).toHaveStyle({ left: "690px", top: "167px", visibility: "visible" });
    expect(onVisibleChange).not.toHaveBeenCalledWith("msg-1", false);
  });

  it("rests on the start of the reader's own", () => {
    bubble = box(100, 200, 890, 60);
    show({ isMine: true });
    expect(toolbar()).toHaveStyle({ left: "100px", top: "167px", visibility: "visible" });
  });

  it("closes once its line has left the reader's view", () => {
    bubble = box(100, 700, 890, 60);
    expect(show()).toHaveBeenCalledWith("msg-1", false);
  });

  describe("under a finger", () => {
    beforeEach(() => {
      vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") }));
      bubble = box(100, 200, 890, 60);
    });

    it("does not cover the line it would be tapped on", () => {
      expect(show()).toHaveBeenCalledWith("msg-1", false);
    });

    it("may, once a long press opened it in a wide column", () => {
      expect(show({ reactionMenuTouch: true })).not.toHaveBeenCalledWith("msg-1", false);
      expect(toolbar()).toHaveStyle({ left: "690px", visibility: "visible" });
      expect(toolbar()).not.toHaveClass("chat-msg-area__reaction-menu--sheet");
    });
  });
});
