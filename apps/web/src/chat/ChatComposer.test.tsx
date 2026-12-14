import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockFetchMentionCandidates } = vi.hoisted(() => ({
  mockFetchMentionCandidates: vi.fn(),
}));

vi.mock("./chatApi", () => ({
  fetchMentionCandidates: (...args: unknown[]) => mockFetchMentionCandidates(...args),
}));

import ChatComposer from "./ChatComposer";
import RichTextRenderer from "./RichTextRenderer";
import type { SendResult } from "./useMessages";
import { useConversationDrafts } from "./useConversationDrafts";
import type { ConversationDraftsApi } from "./useConversationDrafts";
import { loadDraftPersistence } from "./chatDraftPersistence";
import type { AttachmentUploadItem } from "./useAttachmentUpload";

function clipboardData(html: string, plain: string): DataTransfer {
  return {
    files: [] as unknown as FileList,
    getData: vi.fn((type: string) => {
      if (type === "text/html") return html;
      if (type === "text/plain") return plain;
      return "";
    }),
    setData: vi.fn(),
    clearData: vi.fn(),
    items: [] as unknown as DataTransferItemList,
    types: html ? ["text/html", "text/plain"] : ["text/plain"],
    dropEffect: "none",
    effectAllowed: "all",
    setDragImage: vi.fn(),
  };
}

async function paste(html: string, plain: string): Promise<HTMLElement> {
  const input = await screen.findByTestId("chat-composer-input");
  fireEvent.paste(input, { clipboardData: clipboardData(html, plain) });
  await waitFor(() => {
    for (const word of plain.split(/\s+/)) expect(input).toHaveTextContent(word);
  });
  return input;
}

function setup() {
  const onSend = vi.fn<(body: string) => Promise<SendResult>>();
  onSend.mockResolvedValue({ status: "sent" });
  render(<ChatComposer bodyFormat="v2" placeholder="Mensagem..." onSend={onSend} />);
  return onSend;
}

/**
 * jsdom lays nothing out, and a picker is only placed against a button the
 * reader can see (issue #839): the emoji button gets a box inside the window
 * here, and nothing else changes.
 */
const emojiButtonBox = {
  x: 300,
  y: 500,
  left: 300,
  right: 330,
  top: 500,
  bottom: 530,
  width: 30,
  height: 30,
  toJSON: () => ({}),
} as DOMRect;
const realGetBoundingClientRect = Element.prototype.getBoundingClientRect;
let anchorBoxSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  anchorBoxSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
    this: Element,
  ) {
    if (this.getAttribute("aria-label") === "Inserir emoji") return emojiButtonBox;
    return realGetBoundingClientRect.call(this);
  });
});

afterEach(() => {
  anchorBoxSpy.mockRestore();
});

describe("ChatComposer focus", () => {
  it("focuses once when a desktop composer becomes writable without scrolling", async () => {
    const { rerender } = render(
      <ChatComposer bodyFormat="v2" placeholder="Mensagem..." disabled onSend={vi.fn()} />,
    );

    const input = await screen.findByTestId("chat-composer-input");
    const focus = vi.spyOn(input, "focus");
    expect(input).not.toHaveFocus();
    rerender(<ChatComposer bodyFormat="v2" placeholder="Mensagem..." onSend={vi.fn()} />);

    await waitFor(() => expect(input).toHaveFocus());
    expect(focus).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });

    const other = document.createElement("button");
    document.body.append(other);
    other.focus();
    rerender(<ChatComposer bodyFormat="v2" placeholder="Nova" onSend={vi.fn()} />);
    expect(other).toHaveFocus();
    expect(focus).toHaveBeenCalledOnce();
    other.remove();
  });

  it("does not autofocus read-only or mobile composers", async () => {
    const originalMatchMedia = window.matchMedia;
    let matches = true;
    let onChange!: () => void;
    window.matchMedia = vi.fn().mockReturnValue({
      get matches() {
        return matches;
      },
      addEventListener: vi.fn((_, listener) => (onChange = listener)),
      removeEventListener: vi.fn(),
    });
    const { rerender } = render(
      <ChatComposer bodyFormat="v2" placeholder="Mensagem..." disabled onSend={vi.fn()} />,
    );
    const input = await screen.findByTestId("chat-composer-input");
    expect(input).not.toHaveFocus();

    rerender(<ChatComposer bodyFormat="v2" placeholder="Mensagem..." onSend={vi.fn()} />);
    await waitFor(() => expect(input).not.toHaveFocus());
    matches = false;
    act(() => onChange());
    await waitFor(() => expect(input).not.toHaveFocus());
    window.matchMedia = originalMatchMedia;
  });

  it("respects focus moved to another control while loading", async () => {
    const { rerender } = render(
      <ChatComposer bodyFormat="v2" placeholder="Mensagem..." disabled onSend={vi.fn()} />,
    );
    const other = document.createElement("button");
    document.body.append(other);
    other.focus();

    rerender(<ChatComposer bodyFormat="v2" placeholder="Mensagem..." onSend={vi.fn()} />);
    await waitFor(() => expect(other).toHaveFocus());
    other.remove();
  });

  /**
   * The composer's opening focus is a convenience, and it must never be worth
   * dismissing something the reader deliberately opened.
   *
   * The menu is focused *before* the composer mounts, which is the case the
   * "focus moved while loading" guard above cannot see: the composer adopts
   * whatever holds focus when it arrives as its baseline, so "focus has not
   * moved since I mounted" reads as "nobody wants it" — and it is wrong,
   * because a menu closes when focus leaves it. On a slow first paint the
   * editor is not ready for a second or more, which is long enough for a
   * reader to open a sidebar row's menu and have it shut under their cursor.
   */
  it("never takes the opening focus from a menu that already owns it", async () => {
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    const item = document.createElement("button");
    item.setAttribute("role", "menuitem");
    menu.append(item);
    document.body.append(menu);
    item.focus();

    render(<ChatComposer bodyFormat="v2" placeholder="Mensagem..." onSend={vi.fn()} />);
    const input = await screen.findByTestId("chat-composer-input");
    // The opening focus is scheduled on a frame. Queueing one behind it is what
    // makes this an assertion about the decision rather than about the clock:
    // callbacks run in order, so by the time this one resolves the composer's
    // has already either taken focus or declined to.
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });

    expect(item).toHaveFocus();
    expect(input).not.toHaveFocus();
    menu.remove();
  });

  it("keeps focus after Enter and preserves it with the draft on failure", async () => {
    let rejectSend!: (error: Error) => void;
    const onSend = vi.fn().mockReturnValue(new Promise((_, reject) => (rejectSend = reject)));
    render(<ChatComposer bodyFormat="v2" placeholder="Mensagem..." onSend={onSend} />);
    const input = await paste("", "tentar novamente");
    input.focus();

    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    await waitFor(() => expect(input).toHaveAttribute("aria-disabled", "true"));
    await act(async () => rejectSend(new Error("offline")));
    await waitFor(() => expect(input).toHaveAttribute("aria-disabled", "false"));

    expect(input).toHaveFocus();
    expect(input).toHaveTextContent("tentar novamente");
  });

  it("keeps focus after a successful Enter send", async () => {
    const onSend = setup();
    const input = await paste("", "enviar");
    input.focus();

    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(input).toHaveFocus();
    await waitFor(() => expect(input.textContent?.trim()).toBe(""));
  });

  it("blocks edits during a pending send, then clears and restores focus", async () => {
    let resolveSend!: (result: SendResult) => void;
    const onSend = vi.fn().mockReturnValue(new Promise((resolve) => (resolveSend = resolve)));
    render(<ChatComposer bodyFormat="v2" placeholder="Mensagem..." onSend={onSend} />);
    const input = await paste("", "sent");
    input.focus();

    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(input).toHaveAttribute("aria-disabled", "true"));
    await userEvent.type(input, " later", { skipClick: true });
    expect(input).toHaveTextContent("sent");

    await act(async () => resolveSend({ status: "sent" }));
    await waitFor(() => expect(input).toHaveAttribute("aria-disabled", "false"));
    expect(input.textContent?.trim()).toBe("");
    expect(input).toHaveFocus();
  });

  it("does not restore focus over a control chosen during a pending send", async () => {
    let resolveSend!: (result: SendResult) => void;
    const onSend = vi.fn().mockReturnValue(new Promise((resolve) => (resolveSend = resolve)));
    render(<ChatComposer bodyFormat="v2" placeholder="Mensagem..." onSend={onSend} />);
    const input = await paste("", "sent");
    input.focus();
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(input).toHaveAttribute("aria-disabled", "true"));

    const other = document.createElement("button");
    document.body.append(other);
    other.focus();
    await act(async () => resolveSend({ status: "sent" }));

    expect(other).toHaveFocus();
    other.remove();
  });

  it("returns focus after clicking send and keeps Shift+Enter as a line break", async () => {
    const onSend = setup();
    const input = await paste("", "linha um");
    input.focus();
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    expect(input.querySelector("br")).not.toBeNull();

    await userEvent.click(screen.getByTestId("chat-send-btn"));
    expect(input).toHaveFocus();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  });
});

async function send(onSend: ReturnType<typeof setup>): Promise<string> {
  await userEvent.click(await screen.findByTestId("chat-send-btn"));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  return onSend.mock.calls[0][0];
}

describe("ChatComposer clipboard round-trip", () => {
  it("pastes bold+italic HTML through the production editor and renderer", async () => {
    const onSend = setup();
    await paste("<p><strong><em>both</em></strong></p>", "both");

    const stored = await send(onSend);
    const { container } = render(<RichTextRenderer text={stored} bodyFormat="v2" />);

    expect(stored).toBe("***both***");
    expect(container.querySelector("strong > em")?.textContent).toBe("both");
  });

  it("pastes nested lists without losing hierarchy or content", async () => {
    const onSend = setup();
    await paste(
      "<ul><li><p>parent</p><ol><li><p>child</p><ul><li><p>grandchild</p></li></ul></li></ol></li></ul>",
      "parent child grandchild",
    );

    const stored = await send(onSend);
    const { container } = render(<RichTextRenderer text={stored} bodyFormat="v2" />);

    expect(stored).toBe("- parent\n  1. child\n    - grandchild");
    expect(container.querySelector("ul > li > ol > li > ul > li")?.textContent).toBe("grandchild");
  });

  it("strips pasted script HTML before storage and rendering", async () => {
    const onSend = setup();
    await paste("<p>safe<script>alert(1)</script></p>", "safe");

    const stored = await send(onSend);
    const { container } = render(<RichTextRenderer text={stored} bodyFormat="v2" />);

    expect(stored).toBe("safe");
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toBe("safe");
  });
});

describe("ChatComposer list UX", () => {
  it("provides the geometry APIs TipTap paste needs in JSDOM", () => {
    const range = document.createRange();

    expect(range.getClientRects()).toHaveLength(0);
    expect(range.getBoundingClientRect().width).toBe(0);
    expect(document.body.getBoundingClientRect().width).toBe(0);
  });

  it("hides the placeholder when an empty list is created", async () => {
    setup();

    expect(screen.getByText("Mensagem...")).toBeInTheDocument();
    await userEvent.click(await screen.findByTestId("fmt-ul"));

    await waitFor(() => {
      expect(screen.queryByText("Mensagem...")).not.toBeInTheDocument();
      expect(screen.getByTestId("chat-composer-input").querySelector("ul")).not.toBeNull();
    });
  });

  it("Enter inside a list creates another item without sending", async () => {
    const onSend = setup();
    await userEvent.click(await screen.findByTestId("fmt-ul"));
    const input = await paste("", "first");

    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    await waitFor(() => expect(input.querySelectorAll("li")).toHaveLength(2));
    expect(onSend).not.toHaveBeenCalled();
  });

  it("Shift+Enter inside a list creates a hard break in the current item", async () => {
    const onSend = setup();
    await userEvent.click(await screen.findByTestId("fmt-ul"));
    const input = await paste("", "first");

    fireEvent.keyDown(input, { key: "Enter", code: "Enter", shiftKey: true });

    await waitFor(() => expect(input.querySelector("li br")).not.toBeNull());
    expect(input.querySelectorAll("li")).toHaveLength(1);
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe("ChatComposer mentions", () => {
  it("autocompletes a channel-scoped user and sends a renderable v3 token", async () => {
    mockFetchMentionCandidates.mockResolvedValue([
      {
        mentionType: "user",
        id: "11111111-1111-1111-1111-111111111111",
        label: "Ana",
      },
    ]);
    const onSend = vi.fn<(body: string) => Promise<SendResult>>().mockResolvedValue({
      status: "sent",
    });
    render(
      <ChatComposer
        mentionTarget={{ kind: "channel", id: "22222222-2222-2222-2222-222222222222" }}
        bodyFormat="v3"
        placeholder="Mensagem..."
        onSend={onSend}
      />,
    );
    const input = await screen.findByTestId("chat-composer-input");

    input.focus();
    await userEvent.type(input, "@an", { skipClick: true });
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Ana/ }));

    expect(mockFetchMentionCandidates).toHaveBeenLastCalledWith(
      { kind: "channel", id: "22222222-2222-2222-2222-222222222222" },
      "an",
      expect.any(AbortSignal),
    );
    expect(input.querySelector(".chat-mention")).toHaveTextContent("@Ana");

    const stored = await send(onSend);
    const { container } = render(<RichTextRenderer text={stored} bodyFormat="v3" />);
    expect(container.querySelector(".rtr-mention")).toHaveTextContent("@Ana");
  });

  it("closes autocomplete with Escape", async () => {
    mockFetchMentionCandidates.mockResolvedValue([
      { mentionType: "channel", id: "channel-1", label: "anuncios" },
    ]);
    render(
      <ChatComposer
        mentionTarget={{ kind: "channel", id: "22222222-2222-2222-2222-222222222222" }}
        bodyFormat="v3"
        placeholder="Mensagem..."
        onSend={vi.fn().mockResolvedValue({ status: "sent" })}
      />,
    );
    const input = await screen.findByTestId("chat-composer-input");
    input.focus();
    await userEvent.type(input, "@a", { skipClick: true });
    expect(await screen.findByRole("option", { name: /anuncios/ })).toBeInTheDocument();

    fireEvent.keyDown(input, { key: "Escape", code: "Escape" });

    await waitFor(() => expect(screen.queryByRole("option", { name: /anuncios/ })).toBeNull());
  });

  it("opens on a bare @ and fetches the initial channel page", async () => {
    mockFetchMentionCandidates.mockResolvedValue([
      { mentionType: "user", id: "user-1", label: "Caio" },
    ]);
    render(
      <ChatComposer
        mentionTarget={{ kind: "channel", id: "channel-1" }}
        bodyFormat="v3"
        placeholder="Mensagem..."
        onSend={vi.fn()}
      />,
    );

    const input = await screen.findByTestId("chat-composer-input");
    input.focus();
    await userEvent.type(input, "@", { skipClick: true });

    expect(await screen.findByRole("option", { name: /Caio/ })).toBeInTheDocument();
    expect(mockFetchMentionCandidates).toHaveBeenLastCalledWith(
      { kind: "channel", id: "channel-1" },
      "",
      expect.any(AbortSignal),
    );
  });

  it("enables the same v3 mention round-trip for a group", async () => {
    mockFetchMentionCandidates.mockResolvedValue([
      {
        mentionType: "user",
        id: "33333333-3333-3333-3333-333333333333",
        label: "Juliane Lino",
      },
    ]);
    const onSend = vi.fn<(body: string) => Promise<SendResult>>().mockResolvedValue({
      status: "sent",
    });
    render(
      <ChatComposer
        mentionTarget={{ kind: "dm", id: "group-1" }}
        bodyFormat="v3"
        placeholder="Mensagem..."
        onSend={onSend}
      />,
    );

    const input = await screen.findByTestId("chat-composer-input");
    input.focus();
    await userEvent.type(input, "@ju", { skipClick: true });
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Juliane Lino/ }));

    const stored = await send(onSend);
    expect(stored).toContain("@[Juliane Lino](mention:user:33333333-3333-3333-3333-333333333333)");
    const { container } = render(<RichTextRenderer text={stored} bodyFormat="v3" />);
    expect(container.querySelector(".rtr-mention")).toHaveTextContent("@Juliane Lino");
  });

  it("offers @all for a group and selects it by mouse (issue #776)", async () => {
    mockFetchMentionCandidates.mockResolvedValue([
      { mentionType: "user", id: "33333333-3333-3333-3333-333333333333", label: "Juliane Lino" },
    ]);
    const onSend = vi.fn<(body: string) => Promise<SendResult>>().mockResolvedValue({
      status: "sent",
    });
    render(
      <ChatComposer
        mentionTarget={{ kind: "dm", id: "group-1" }}
        bodyFormat="v3"
        placeholder="Mensagem..."
        onSend={onSend}
      />,
    );

    const input = await screen.findByTestId("chat-composer-input");
    input.focus();
    await userEvent.type(input, "@all", { skipClick: true });
    fireEvent.mouseDown(await screen.findByRole("option", { name: "all" }));

    expect(input.querySelector(".chat-mention")).toHaveTextContent("@all");
    const stored = await send(onSend);
    expect(stored).toBe(`@[all](mention:all:${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)})`);

    const { container } = render(<RichTextRenderer text={stored} bodyFormat="v3" />);
    expect(container.querySelector(".rtr-mention")).toHaveTextContent("@all");
  });

  it("selects @all by Enter and does not crash on unmount (regression #773)", async () => {
    mockFetchMentionCandidates.mockResolvedValue([]);
    const onSend = vi.fn<(body: string) => Promise<SendResult>>().mockResolvedValue({
      status: "sent",
    });
    const { unmount } = render(
      <ChatComposer
        mentionTarget={{ kind: "dm", id: "group-1" }}
        bodyFormat="v3"
        placeholder="Mensagem..."
        onSend={onSend}
      />,
    );

    const input = await screen.findByTestId("chat-composer-input");
    input.focus();
    await userEvent.type(input, "@all", { skipClick: true });
    await screen.findByRole("option", { name: "all" });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    await waitFor(() => expect(input.querySelector(".chat-mention")).toHaveTextContent("@all"));
    expect(() => unmount()).not.toThrow();
  });

  it("does not offer channel references in a group's autocomplete", async () => {
    mockFetchMentionCandidates.mockResolvedValue([
      { mentionType: "user", id: "user-1", label: "Ana" },
    ]);
    render(
      <ChatComposer
        mentionTarget={{ kind: "dm", id: "group-1" }}
        bodyFormat="v3"
        placeholder="Mensagem..."
        onSend={vi.fn()}
      />,
    );

    const input = await screen.findByTestId("chat-composer-input");
    input.focus();
    await userEvent.type(input, "@", { skipClick: true });

    await screen.findByRole("option", { name: /Ana/ });
    expect(mockFetchMentionCandidates).toHaveBeenLastCalledWith(
      { kind: "dm", id: "group-1" },
      "",
      expect.any(AbortSignal),
    );
    // The server-side "dm" mentions search never returns channel candidates
    // (mention_service.go), and this list has none to filter — the assertion
    // is that @all (client-synthesized) and the fetched user are the only
    // options, with no "#" channel row.
    expect(screen.queryByText("#")).toBeNull();
  });

  it("keeps direct DMs on v2 without mention autocomplete", async () => {
    mockFetchMentionCandidates.mockClear();
    render(
      <ChatComposer
        bodyFormat="v2"
        placeholder="Mensagem..."
        onSend={vi.fn().mockResolvedValue({ status: "sent" })}
      />,
    );

    const input = await screen.findByTestId("chat-composer-input");
    input.focus();
    await userEvent.type(input, "@", { skipClick: true });

    expect(screen.queryByRole("listbox", { name: "Sugestões de menção" })).toBeNull();
    expect(mockFetchMentionCandidates).not.toHaveBeenCalled();
  });
});

/**
 * The composer's emoji button (issue #496).
 *
 * These go through the real TipTap editor rather than a mock, because what is
 * under test is *where* the emoji lands — at the caret, over a selection —
 * which only the real editor's selection can answer.
 */
describe("ChatComposer emoji picker", () => {
  async function openPicker() {
    await userEvent.click(await screen.findByTestId("toolbar-emoji-btn"));
    const search = await screen.findByRole("searchbox", { name: "Buscar emoji" });
    await waitFor(() => expect(search).toHaveFocus());
  }

  /**
   * Puts the caret inside the paragraph the reader has typed.
   *
   * jsdom has no caret of its own — ArrowLeft moves nothing in a contenteditable
   * — so the selection is set through the DOM Selection API and ProseMirror
   * picks it up from there, exactly as it does from a real browser.
   */
  function select(input: HTMLElement, from: number, to = from) {
    const text = input.querySelector("p")?.firstChild;
    if (!text) throw new Error("composer has no typed text to select in");
    const range = document.createRange();
    range.setStart(text, from);
    range.setEnd(text, to);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  }

  /**
   * The editor, focused, ready to be typed into.
   *
   * Focused rather than clicked: ProseMirror answers a mousedown by asking the
   * document what is at those coordinates, and jsdom has no layout to answer
   * with. A real click is covered by the end-to-end spec, in a real browser.
   */
  async function focusedInput() {
    const input = await screen.findByTestId("chat-composer-input");
    input.focus();
    return input;
  }

  async function pick(label: string) {
    await userEvent.click(screen.getByRole("button", { name: label }));
  }

  it("inserts at the caret, in the middle of what is already typed", async () => {
    const onSend = setup();
    const input = await focusedInput();
    await userEvent.keyboard("bomdia");
    select(input, 3);

    await openPicker();
    await pick("rosto risonho");

    expect(await send(onSend)).toBe("bom😀dia");
  });

  it("replaces the selection, exactly as typing a character would", async () => {
    const onSend = setup();
    const input = await focusedInput();
    await userEvent.keyboard("bom dia");
    select(input, 4, 7);

    await openPicker();
    await pick("rosto risonho");

    expect(await send(onSend)).toBe("bom 😀");
  });

  it("takes several emoji without being reopened", async () => {
    const onSend = setup();
    await focusedInput();

    await openPicker();
    await pick("rosto risonho");
    await pick("rosto chorando de rir");

    expect(await send(onSend)).toBe("😀😂");
  });

  // A picker left hanging over a message that has already gone is noise.
  it("closes once the message is on its way", async () => {
    const onSend = setup();
    await focusedInput();
    await openPicker();
    await pick("rosto risonho");
    expect(screen.getByTestId("toolbar-emoji-picker")).toBeInTheDocument();

    await send(onSend);

    await waitFor(() => expect(screen.queryByTestId("toolbar-emoji-picker")).toBeNull());
  });
});

// Issue #845: ChatComposer wired to a real (non-noop) ConversationDraftsApi,
// the same way AppShell/ChatMessageArea wire it in production — as opposed
// to every test above, which relies on the default noop store and therefore
// never exercises the draft-consumption/ACK-race guard at all.
describe("ChatComposer with a real draft store (issue #845)", () => {
  const draftKey = "dm:caio";

  function DraftedComposer({
    onSend,
    onDrafts,
  }: {
    onSend: (body: string) => Promise<SendResult>;
    onDrafts: (drafts: ConversationDraftsApi) => void;
  }) {
    const drafts = useConversationDrafts("u1");
    onDrafts(drafts);
    return (
      <ChatComposer
        bodyFormat="v2"
        placeholder="Mensagem..."
        onSend={onSend}
        uploadTarget={{ kind: "dm", id: "caio" }}
        drafts={drafts}
      />
    );
  }

  beforeEach(() => {
    sessionStorage.clear();
  });

  it("send + navigate + return: a confirmed send consumes the draft, and a debounce in flight cannot resurrect it", async () => {
    const onSend = vi.fn<(body: string) => Promise<SendResult>>().mockResolvedValue({
      status: "sent",
    });
    let drafts!: ConversationDraftsApi;
    render(<DraftedComposer onSend={onSend} onDrafts={(d) => (drafts = d)} />);

    const input = await paste("", "mensagem enviada");
    input.focus();
    // A debounced sessionStorage write for "mensagem enviada" is now
    // pending (400ms) — deliberately not awaited before sending.
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    await waitFor(() => expect(drafts.getDraft(draftKey)).toBeUndefined());
    expect(loadDraftPersistence("u1", draftKey)).toBeNull();

    // Simulates the reader navigating away and back (an unmount/remount
    // does not touch sessionStorage) while the stale pre-send debounce
    // timer, if it survived, would still be in flight.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(loadDraftPersistence("u1", draftKey)).toBeNull();
    expect(drafts.getDraft(draftKey)).toBeUndefined();
  });

  // Issue #845 wrote this the other way round — any draft mutation in flight
  // vetoed the clear — and issue #875 is the bill for it: consuming a reply
  // or an attachment *is* a draft mutation, so a send that did either left
  // the message it had just delivered sitting in the composer. The guard
  // that matters is the editor's own document (see useChatEditor's #875
  // tests); a mutation of everything around it is not an edit.
  it("ACK atrasado: a non-textual draft mutation in flight does not stop the sent text from being consumed", async () => {
    let resolveSend!: (result: SendResult) => void;
    const onSend = vi
      .fn<(body: string) => Promise<SendResult>>()
      .mockReturnValue(new Promise((resolve) => (resolveSend = resolve)));
    let drafts!: ConversationDraftsApi;
    render(<DraftedComposer onSend={onSend} onDrafts={(d) => (drafts = d)} />);

    const input = await paste("", "A");
    input.focus();
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());

    // While A's send is still pending, something else touches this
    // conversation's draft — an attachment, a reply being consumed, a voice
    // recording. None of it is a change to the text that was submitted.
    const fakeAttachment: AttachmentUploadItem = {
      localId: "a1",
      file: new File(["x"], "a1.txt"),
      status: "queued",
      progress: null,
      error: null,
      attachment: null,
    };
    act(() => drafts.setAttachments(draftKey, [fakeAttachment]));

    // A's send now confirms.
    await act(async () => resolveSend({ status: "sent" }));

    // A was delivered, so A leaves the composer — the draft having moved on
    // around it says nothing about the text (issue #875). What that mutation
    // itself carried is preserved by identity, proven against a real dropped
    // file in ChatComposerSentCleanup.test.tsx.
    await waitFor(() => expect(input).toHaveAttribute("aria-disabled", "false"));
    expect(input.textContent?.trim()).toBe("");
  });
});

describe("composer paste boundaries (#1134)", () => {
  it("keeps literal list markers and pasted inline Markdown as displayed by TipTap", async () => {
    const onSend = setup();
    const input = await screen.findByTestId("chat-composer-input");
    const value = "1. ponto\n- item\ntexto _ênfase_";
    fireEvent.paste(input, { clipboardData: clipboardData("", value) });
    expect(input.querySelector("ol,ul")).toBeNull();
    expect(input.querySelector("em")).toHaveTextContent("ênfase");
    const before = input.textContent;
    const body = await send(onSend);
    const { container } = render(<RichTextRenderer text={body} bodyFormat="v2" />);
    expect(container.querySelector("ol,ul")).toBeNull();
    expect(container.querySelector("em")).toHaveTextContent("ênfase");
    expect(container.querySelectorAll("br")).toHaveLength(2);
    expect(container.textContent).toBe(before);
  });

  it("keeps the draft and explains a rejected oversized paste", async () => {
    const onSend = setup();
    const input = await paste("", "preservado");
    fireEvent.paste(input, { clipboardData: clipboardData("", "a".repeat(40_001)) });
    expect(screen.getByRole("alert")).toHaveTextContent("muito grande");
    expect(await send(onSend)).toBe("preservado");
  });

  it("blocks excessive list nesting and accepts the next valid paste", async () => {
    setup();
    const input = await screen.findByTestId("chat-composer-input");
    const html = "<ul><li>x".repeat(7) + "</li></ul>".repeat(7);
    fireEvent.paste(input, { clipboardData: clipboardData(html, "x") });
    expect(screen.getByRole("alert")).toHaveTextContent("níveis");
    expect(input.textContent).toBe("");
    await paste("", "ok");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(input.textContent).toBe("ok");
  });

  it("keeps pasted mention-like spans as text instead of trusting their attributes", async () => {
    const onSend = vi.fn().mockResolvedValue({ status: "sent" });
    render(<ChatComposer bodyFormat="v3" placeholder="Mensagem..." onSend={onSend} />);
    const input = await paste(
      '<p><span data-type="mention" data-mention-type="all" data-id="00000000-0000-0000-0000-000000000000" data-label="all">@all</span></p>',
      "@all",
    );
    expect(input.querySelector(".chat-mention")).toBeNull();
    expect(await send(onSend)).toBe("\\@all");
  });

  it("rejects an excessive escaped body at submit, preserving the original draft", async () => {
    const onSend = setup();
    const input = await paste("", "-".repeat(20001));
    await userEvent.click(screen.getByTestId("chat-send-btn"));
    expect(screen.getByRole("alert")).toHaveTextContent("40.000");
    expect(onSend).not.toHaveBeenCalled();
    expect(input.textContent).toBe("-".repeat(20001));
  });
});
