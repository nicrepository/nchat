/**
 * useChatEditor unit tests — hook-level coverage.
 *
 * Uses renderHook to test state transitions and branch paths directly
 * (result.status === "stale", catch, canSend=false guard, sending flag).
 * Complements the integration tests in ChatMessageArea.test.tsx.
 */

import { act, renderHook, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useChatEditor } from "./useChatEditor";

import type { SendResult } from "./useMessages";

// ── Helpers ───────────────────────────────────────────────────────────────────

type OnSend = (body: string) => Promise<SendResult>;
const mockOnSend = vi.fn() as ReturnType<typeof vi.fn> & OnSend;

const defaults = {
  placeholder: "Mensagem...",
  disabled: false,
  bodyFormat: "v2" as const,
  onSend: mockOnSend,
};

/** Wait for the editor to be initialised by useEditor (async on first render). */
async function waitForEditor(result: { current: ReturnType<typeof useChatEditor> }) {
  await waitFor(() => expect(result.current.editor).not.toBeNull(), { timeout: 3000 });
}

/** Insert text into the editor and wait for canSend to flip to true. */
async function fill(result: { current: ReturnType<typeof useChatEditor> }, text: string) {
  act(() => {
    result.current.editor!.commands.insertContent(text);
  });
  await waitFor(() => expect(result.current.canSend).toBe(true));
}

// ── Tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  mockOnSend.mockReset();
});

describe("useChatEditor — initial state", () => {
  it("starts with editor null, canSend false, sending false", () => {
    const { result } = renderHook(() => useChatEditor(defaults));
    // Before first effect: editor is null (useEditor is async).
    expect(result.current.canSend).toBe(false);
    expect(result.current.sending).toBe(false);
  });

  it("editor becomes non-null after mount", async () => {
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    expect(result.current.editor).not.toBeNull();
  });

  it("canSend=false when editor is empty", async () => {
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    expect(result.current.canSend).toBe(false);
  });
});

describe("useChatEditor — native undo", () => {
  it("lets Ctrl+Z undo typing in the rich-text composer", async () => {
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);

    act(() => {
      result.current.editor!.commands.insertContent("Olá mundo teste");
      result.current.editor!.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });

    expect(result.current.editor!.getText()).toBe("");
  });
});

describe("useChatEditor — canSend guard", () => {
  it("handleSend does nothing when canSend=false (empty editor)", async () => {
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);

    await act(() => result.current.handleSend());

    expect(mockOnSend).not.toHaveBeenCalled();
  });

  it("handleSend skips onSend when serialized body is whitespace-only", async () => {
    // canSend=true (editor is not empty) but body trims to "" → early return
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    // Insert whitespace; TipTap marks it as non-empty but serializer trims to ""
    act(() => {
      result.current.editor!.commands.insertContent("   ");
    });
    // Wait for hasContent to react (isEmpty may still be false for whitespace)
    await waitFor(() => expect(result.current.editor!.isEmpty).toBe(false));

    await act(() => result.current.handleSend());

    expect(mockOnSend).not.toHaveBeenCalled();
  });

  it("canSend becomes true once editor has content", async () => {
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);

    act(() => {
      result.current.editor!.commands.insertContent("hello");
    });

    await waitFor(() => expect(result.current.canSend).toBe(true));
  });

  it("disabled=true keeps canSend false even with content", async () => {
    const { result } = renderHook(() => useChatEditor({ ...defaults, disabled: true }));
    await waitForEditor(result);

    act(() => {
      result.current.editor!.commands.insertContent("hello");
    });

    // canSend must stay false while disabled, even with content.
    await waitFor(() => expect(result.current.editor?.isEmpty).toBe(false));
    expect(result.current.canSend).toBe(false);
  });

  it("disabled=true: handleSend does not call onSend", async () => {
    const { result } = renderHook(() => useChatEditor({ ...defaults, disabled: true }));
    await waitForEditor(result);
    act(() => {
      result.current.editor!.commands.insertContent("hello");
    });

    await act(() => result.current.handleSend());

    expect(mockOnSend).not.toHaveBeenCalled();
  });
});

describe("useChatEditor — successful send (status: sent)", () => {
  it("calls onSend with serialized markdown", async () => {
    mockOnSend.mockResolvedValue({ status: "sent" });
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    await fill(result, "hello world");

    await act(() => result.current.handleSend());

    expect(mockOnSend).toHaveBeenCalledWith("hello world");
  });

  it("clears editor after status:sent", async () => {
    mockOnSend.mockResolvedValue({ status: "sent" });
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    await fill(result, "clear me");

    await act(() => result.current.handleSend());

    await waitFor(() => expect(result.current.editor!.isEmpty).toBe(true));
  });

  it("canSend returns to false after successful clear", async () => {
    mockOnSend.mockResolvedValue({ status: "sent" });
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    await fill(result, "text");

    await act(() => result.current.handleSend());

    await waitFor(() => expect(result.current.canSend).toBe(false));
  });

  it("blocks editing while sending, then clears on success", async () => {
    let resolveSend!: (result: SendResult) => void;
    mockOnSend.mockReturnValue(new Promise((resolve) => (resolveSend = resolve)));
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    await fill(result, "sent");

    const pending = result.current.handleSend();
    await waitFor(() => expect(result.current.editor!.isEditable).toBe(false));
    await act(async () => resolveSend({ status: "sent" }));
    await pending;

    await waitFor(() => expect(result.current.editor!.isEditable).toBe(true));
    expect(result.current.editor!.isEmpty).toBe(true);
  });
});

describe("useChatEditor — stale send (status: stale)", () => {
  it("preserves editor content on status:stale", async () => {
    mockOnSend.mockResolvedValue({ status: "stale" });
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    await fill(result, "keep this");

    await act(() => result.current.handleSend());

    // clearContent must NOT have been called — content preserved.
    expect(result.current.editor!.isEmpty).toBe(false);
  });

  it("sending resets to false after stale result", async () => {
    mockOnSend.mockResolvedValue({ status: "stale" });
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    await fill(result, "stale msg");

    await act(() => result.current.handleSend());

    await waitFor(() => expect(result.current.sending).toBe(false));
  });
});

describe("useChatEditor — error path (catch branch)", () => {
  it("preserves content when onSend rejects", async () => {
    mockOnSend.mockRejectedValue(new Error("network error"));
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    await fill(result, "retry me");

    await act(() => result.current.handleSend());

    expect(result.current.editor!.isEmpty).toBe(false);
  });

  it("sending resets to false after error", async () => {
    mockOnSend.mockRejectedValue(new Error("fail"));
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    await fill(result, "boom");

    await act(() => result.current.handleSend());

    await waitFor(() => expect(result.current.sending).toBe(false));
  });
});

describe("useChatEditor — sending flag transitions", () => {
  it("sending resets to false after resolving in-flight request", async () => {
    // Verify the sending flag goes false regardless of final resolve value.
    mockOnSend.mockResolvedValue({ status: "sent" });
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    await fill(result, "test");

    await act(() => result.current.handleSend());

    // After settlement, sending must be false (not stuck).
    expect(result.current.sending).toBe(false);
  });

  it("canSend is false while sending is in progress", async () => {
    let resolve!: (v: { status: string }) => void;
    mockOnSend.mockReturnValue(
      new Promise<{ status: string }>((r) => {
        resolve = r;
      }),
    );
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    await fill(result, "in-flight");

    // Start send without awaiting — it's intentionally in-flight.
    const sendPromise = result.current.handleSend();

    // React batches setSending(true); flush and check.
    await act(async () => {
      await Promise.resolve(); // flush microtask queue
    });
    // While the request is pending canSend must be false (sending=true → disabled).
    expect(result.current.canSend).toBe(false);

    // Settle the promise.
    resolve({ status: "sent" });
    await act(async () => {
      await sendPromise;
    });
    await waitFor(() => expect(result.current.sending).toBe(false));
  });
});

// ── useEffect: null-editor guard ──────────────────────────────────────────────

describe("useChatEditor — useEffect guard", () => {
  it("guard `if (!editor) return` in sync useEffect: editor initializes and becomes non-null", async () => {
    // The useEffect has `if (!editor) return` to guard against a null editor
    // during the initial render cycle. This test verifies that after the hook
    // stabilises the editor is available and no error is thrown.
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    expect(result.current.editor).not.toBeNull();
  });
});

// ── bodyFormat switch (CHAT-378) ──────────────────────────────────────────────

type FormatProps = { bodyFormat: "v2" | "v3" };
type TargetProps = FormatProps & {
  mentionTarget?: { kind: "channel" | "dm"; id: string };
};

describe("useChatEditor — bodyFormat switch on the same mounted composer", () => {
  it("v2 → v3 rebuilds the editor and applies the mention channel", async () => {
    const { result, rerender } = renderHook(
      (props: FormatProps) =>
        useChatEditor({
          ...defaults,
          ...props,
          mentionTarget: { kind: "channel", id: "chan-1" },
        }),
      { initialProps: { bodyFormat: "v2" } as FormatProps },
    );
    await waitForEditor(result);
    const v2Editor = result.current.editor;
    expect(v2Editor!.storage.mentionTargetContext).toBeUndefined();

    // Route change DM → channel: bodyFormat flips one render before useEditor
    // swaps the instance, so the effect must not assume the v3 command exists.
    rerender({ bodyFormat: "v3" });

    await waitFor(() =>
      expect(result.current.editor?.storage.mentionTargetContext?.target).toEqual({
        kind: "channel",
        id: "chan-1",
      }),
    );
  });

  it("v3 → v2 rebuilds the editor without the mention extension", async () => {
    const { result, rerender } = renderHook(
      (props: FormatProps) =>
        useChatEditor({
          ...defaults,
          ...props,
          mentionTarget: { kind: "channel", id: "chan-1" },
        }),
      { initialProps: { bodyFormat: "v2" } as FormatProps },
    );
    rerender({ bodyFormat: "v3" });
    await waitFor(() =>
      expect(result.current.editor?.storage.mentionTargetContext?.target).toEqual({
        kind: "channel",
        id: "chan-1",
      }),
    );

    rerender({ bodyFormat: "v2" });

    await waitFor(() =>
      expect(result.current.editor?.storage.mentionTargetContext).toBeUndefined(),
    );
  });

  it("updates channel and group targets, disables direct, then restores channel mentions", async () => {
    const { result, rerender } = renderHook(
      (props: TargetProps) => useChatEditor({ ...defaults, ...props }),
      {
        initialProps: {
          bodyFormat: "v3",
          mentionTarget: { kind: "channel", id: "channel-a" },
        } as TargetProps,
      },
    );
    await waitFor(() =>
      expect(result.current.editor?.storage.mentionTargetContext?.target).toEqual({
        kind: "channel",
        id: "channel-a",
      }),
    );
    const v3Editor = result.current.editor;

    rerender({ bodyFormat: "v3", mentionTarget: { kind: "channel", id: "channel-b" } });
    await waitFor(() =>
      expect(result.current.editor?.storage.mentionTargetContext?.target.id).toBe("channel-b"),
    );
    expect(result.current.editor).toBe(v3Editor);

    rerender({ bodyFormat: "v3", mentionTarget: { kind: "dm", id: "group-1" } });
    await waitFor(() =>
      expect(result.current.editor?.storage.mentionTargetContext?.target).toEqual({
        kind: "dm",
        id: "group-1",
      }),
    );
    expect(result.current.editor).toBe(v3Editor);

    rerender({ bodyFormat: "v2", mentionTarget: undefined });
    await waitFor(() =>
      expect(result.current.editor?.storage.mentionTargetContext).toBeUndefined(),
    );

    rerender({ bodyFormat: "v3", mentionTarget: { kind: "channel", id: "channel-a" } });
    await waitFor(() =>
      expect(result.current.editor?.storage.mentionTargetContext?.target).toEqual({
        kind: "channel",
        id: "channel-a",
      }),
    );
  });
});

// ── Clearing exactly what was sent (issue #875) ───────────────────────────────

/**
 * The editor owns its own text, so "may I clear it?" is a question only the
 * document can answer: has *it* changed since this send was submitted? Issue
 * #875: the composer used to ask the conversation's draft instead, and the
 * draft is bumped by reply/attachment/voice mutations too — so consuming the
 * reply a message answered read as "the reader typed something new" and the
 * text that had just been sent stayed on screen.
 */
describe("useChatEditor — clearing exactly what was sent (issue #875)", () => {
  it("clears the sent text when the document did not change while the send was in flight", async () => {
    let resolveSend!: (result: SendResult) => void;
    mockOnSend.mockReturnValue(new Promise<SendResult>((resolve) => (resolveSend = resolve)));
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    await fill(result, "mensagem enviada");

    const sendPromise = result.current.handleSend();
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      resolveSend({ status: "sent" });
      await sendPromise;
    });

    expect(result.current.editor?.getText()).toBe("");
  });

  it("leaves the editor alone when the document itself changed while the send was in flight", async () => {
    let resolveSend!: (result: SendResult) => void;
    mockOnSend.mockReturnValue(new Promise<SendResult>((resolve) => (resolveSend = resolve)));
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    await fill(result, "A");

    const sendPromise = result.current.handleSend();
    await act(async () => {
      await Promise.resolve();
    });

    // The reader starts the next message before A's acknowledgement lands.
    act(() => {
      result.current.editor!.commands.insertContent("B");
    });

    await act(async () => {
      resolveSend({ status: "sent" });
      await sendPromise;
    });

    expect(result.current.editor?.getText()).toContain("B");
  });
});

describe("useChatEditor — reconciling with the draft (issue #929, review)", () => {
  const textDoc = (text: string) => ({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

  it("empties the document without reporting an edit or activity, and canSend follows", async () => {
    const onTextChange = vi.fn();
    const onActivity = vi.fn();
    const { result } = renderHook(() => useChatEditor({ ...defaults, onTextChange, onActivity }));
    await waitForEditor(result);
    await fill(result, "T1");
    onTextChange.mockClear();
    onActivity.mockClear();

    act(() => result.current.reconcileContent(null));

    await waitFor(() => expect(result.current.canSend).toBe(false));
    expect(result.current.editor?.getText()).toBe("");
    expect(onTextChange).not.toHaveBeenCalled();
    expect(onActivity).not.toHaveBeenCalled();
  });

  it("shows the draft's text when it differs, and leaves a document that already matches alone", async () => {
    const onTextChange = vi.fn();
    const { result } = renderHook(() => useChatEditor({ ...defaults, onTextChange }));
    await waitForEditor(result);
    await fill(result, "T1");
    onTextChange.mockClear();

    act(() => result.current.reconcileContent(textDoc("T2")));
    expect(result.current.editor?.getText()).toBe("T2");
    expect(onTextChange).not.toHaveBeenCalled();

    // Same document again: no transaction, so an undo history and a cursor
    // the reader is in the middle of are not disturbed.
    const before = result.current.editor!.state;
    act(() => result.current.reconcileContent(result.current.editor!.getJSON()));
    expect(result.current.editor!.state).toBe(before);
  });

  it("is a no-op on an empty document asked to become empty", async () => {
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    const before = result.current.editor!.state;

    act(() => result.current.reconcileContent(null));

    expect(result.current.editor!.state).toBe(before);
    expect(result.current.canSend).toBe(false);
  });
});

describe("composer keyboard contract (#1134)", () => {
  async function editable() {
    const onActivity = vi.fn();
    const onTextChange = vi.fn();
    const { result } = renderHook(() => useChatEditor({ ...defaults, onActivity, onTextChange }));
    await waitForEditor(result);
    const editor = result.current.editor!;
    function press(key: string, options: KeyboardEventInit = {}) {
      const event = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...options,
      });
      act(() => {
        editor.view.dom.dispatchEvent(event);
      });
      return event.defaultPrevented;
    }
    return { editor, press, onActivity, onTextChange };
  }

  it("keeps Enter inside code and ignores composition and repeated Enter at submit", async () => {
    const { editor, press } = await editable();
    act(() => {
      editor.chain().toggleCodeBlock().insertContent("foo").run();
    });
    press("Enter");
    expect(editor.getJSON().content?.[0].content?.[0].text).toBe("foo\n");
    act(() => {
      editor.commands.toggleCodeBlock();
    });
    press("Enter", { isComposing: true });
    press("Enter", { repeat: true });
    expect(mockOnSend).not.toHaveBeenCalled();
  });

  it.each(["bulletList", "orderedList"])(
    "splits, indents, lifts and exits %s without sending",
    async (type) => {
      const { editor, press } = await editable();
      act(() => {
        editor.chain().toggleList(type, "listItem").insertContent("first").run();
      });
      expect(press("Tab")).toBe(false);
      press("Enter");
      act(() => {
        editor.commands.insertContent("second");
      });
      expect(press("Tab")).toBe(true);
      expect(editor.view.dom.querySelector("li li")).toHaveTextContent("second");
      expect(press("Tab", { shiftKey: true })).toBe(true);
      expect(editor.view.dom.querySelectorAll("li")).toHaveLength(2);
      press("Enter");
      press("Enter");
      expect(editor.isActive("listItem")).toBe(false);
      expect(editor.isActive("paragraph")).toBe(true);
      expect(press("Tab")).toBe(false);
      press("Enter", { repeat: true });
      expect(mockOnSend).not.toHaveBeenCalled();
      press("Enter");
      expect(mockOnSend).toHaveBeenCalledOnce();
    },
  );

  it("writes formatting to the draft without sending a typing event", async () => {
    const { editor, onActivity, onTextChange } = await editable();
    act(() => {
      editor.commands.insertContent("draft");
    });
    onActivity.mockClear();
    act(() => {
      editor.chain().selectAll().toggleItalic().run();
    });
    expect(onTextChange).toHaveBeenLastCalledWith(editor.getJSON());
    expect(onActivity).not.toHaveBeenCalled();
  });
});

describe("list editing boundaries", () => {
  it("merges items with Delete or Backspace and keeps both paragraphs when lifting", async () => {
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    const editor = result.current.editor!;
    const list = "<ol start='5'><li>a</li><li>b</li></ol>";
    act(() => {
      editor.commands.setContent(list);
    });
    const first = editor.state.doc.firstChild!.firstChild!;
    const end = first.nodeSize - 1;
    act(() => {
      editor.commands.setTextSelection(end);
      editor.commands.keyboardShortcut("Delete");
    });
    expect(editor.view.dom.querySelectorAll("li")).toHaveLength(1);
    expect(editor.view.dom.querySelector("li")).toHaveTextContent("ab");
    act(() => {
      editor.commands.setContent(list);
      editor.commands.setTextSelection(first.nodeSize + 3);
      editor.commands.keyboardShortcut("Backspace");
    });
    expect(editor.view.dom.querySelectorAll("li")).toHaveLength(1);
    act(() => {
      editor.commands.toggleBulletList();
    });
    expect(editor.view.dom.querySelector("ul > li")).toHaveTextContent("ab");
    act(() => {
      editor.commands.toggleBulletList();
    });
    expect(editor.getHTML()).toBe("<p>a</p><p>b</p>");
    expect(mockOnSend).not.toHaveBeenCalled();
  });

  it("leaves Tab available for navigation when a subtree is at the nesting limit", async () => {
    const { result } = renderHook(() => useChatEditor(defaults));
    await waitForEditor(result);
    const editor = result.current.editor!;
    const levels = "<ul><li>a</li><li>b".repeat(6) + "</li></ul>".repeat(6);
    act(() => {
      editor.commands.setContent(levels);
    });
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    act(() => {
      editor.view.dom.dispatchEvent(tab);
    });
    expect(tab.defaultPrevented).toBe(false);
    expect(editor.view.dom.querySelectorAll("ul")).toHaveLength(6);
  });

  it("does not invoke onSend or enter sending state when synchronous canSubmit returns false", async () => {
    let allowSubmit = false;
    const { result } = renderHook(() =>
      useChatEditor({ ...defaults, canSubmit: () => allowSubmit }),
    );
    await waitForEditor(result);
    await fill(result, "Texto em espera");

    act(() => {
      result.current.editor!.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(mockOnSend).not.toHaveBeenCalled();
    expect(result.current.sending).toBe(false);
    expect(result.current.editor!.isEditable).toBe(true);
    expect(result.current.editor!.getText()).toBe("Texto em espera");

    allowSubmit = true;
    mockOnSend.mockResolvedValue({ status: "sent" });
    act(() => {
      result.current.editor!.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    await waitFor(() => expect(mockOnSend).toHaveBeenCalledWith("Texto em espera"));
    await waitFor(() => expect(result.current.editor!.isEmpty).toBe(true));
  });

  it("syncs handleSendRef in useLayoutEffect so Enter uses latest closure before passive effects run", async () => {
    const firstSend = vi.fn<OnSend>().mockResolvedValue({ status: "stale" });
    const latestSend = vi.fn<OnSend>().mockResolvedValue({ status: "sent" });
    let fireInLayout = false;

    const { result, rerender } = renderHook(
      ({ onSend }: { onSend: OnSend }) => {
        const hook = useChatEditor({ ...defaults, onSend });
        useLayoutEffect(() => {
          if (!fireInLayout || !hook.editor) return;
          fireInLayout = false;
          hook.editor.view.dom.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
          );
        });
        return hook;
      },
      { initialProps: { onSend: firstSend } },
    );

    await waitForEditor(result);
    await fill(result, "Commit sincronizado");

    fireInLayout = true;
    rerender({ onSend: latestSend });

    await waitFor(() => expect(latestSend).toHaveBeenCalledWith("Commit sincronizado"));
    expect(firstSend).not.toHaveBeenCalled();
  });
});
