/**
 * useChatEditor — encapsulates TipTap editor setup for the chat composer.
 *
 * Responsibilities:
 * - Create and configure the TipTap Editor (RF-11 extensions + submitOnEnter).
 * - Track content presence and sending state.
 * - Provide handleSend that serializes → calls onSend → clears on success.
 * - Sync editable / aria attributes when disabled/sending changes.
 *
 * Security: if @tiptap/extension-link is added in the future, configure it with
 * validate/allowedProtocols that explicitly rejects "javascript:" and "data:"
 * URIs to prevent XSS via anchor links. Never rely on the default link handling
 * for user-submitted content.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useEditor } from "@tiptap/react";
import { Extension, type Editor } from "@tiptap/core";
import Bold from "@tiptap/extension-bold";
import BulletList from "@tiptap/extension-bullet-list";
import Code from "@tiptap/extension-code";
import CodeBlock from "@tiptap/extension-code-block";
import Document from "@tiptap/extension-document";
import HardBreak from "@tiptap/extension-hard-break";
import History from "@tiptap/extension-history";
import Italic from "@tiptap/extension-italic";
import ListItem from "@tiptap/extension-list-item";
import OrderedList from "@tiptap/extension-ordered-list";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { canIndent, fitsComposer, MAX_BODY_RUNES, pasteTooLarge } from "./composerLimits";
import { createMentionExtension } from "./mentionExtension";
import { tiptapDocToMarkdown } from "./tiptapSerializer";
import type { CodecFormat, TTNode } from "./tiptapSerializer";
import type { SendResult } from "./useMessages";
import type { MentionTarget } from "./chatTypes";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    mentionTargetContext: {
      setMentionTarget: (target?: MentionTarget) => ReturnType;
    };
  }
}

function typingText(doc: Editor["state"]["doc"]) {
  return doc.textBetween(0, doc.content.size, "", "\uFFFC");
}

export function enterSubmits(editor: Editor): boolean {
  const { $from, $to } = editor.state.selection;
  return [$from, $to].every((pos) => pos.depth === 1 && pos.parent.type.name === "paragraph");
}

// Code blocks accept literal text only. Converting a paragraph containing a
// mention would remove that atom, even with the cursor outside its label.
function canConvertToCode(state: Editor["state"]) {
  const { $from, $to } = state.selection;
  const range = $from.blockRange($to);
  if (!range || range.depth !== 0) return false;
  let supported = true;
  state.doc.nodesBetween(range.start, range.end, (node) => {
    if (node.type.name === "mention" || node.type.name === "listItem") supported = false;
    return supported;
  });
  return supported;
}

const ChatCodeBlock = CodeBlock.extend({
  addCommands() {
    const commands = this.parent?.();
    return {
      ...commands,
      toggleCodeBlock: (attributes) => (props) => {
        if (!canConvertToCode(props.state)) return false;
        return commands?.toggleCodeBlock?.(attributes)(props) ?? false;
      },
    };
  },
}).configure({ exitOnTripleEnter: false });

const ChatListItem = ListItem.extend({
  content: "paragraph (paragraph|bulletList|orderedList)*",
  addKeyboardShortcuts() {
    return {
      ...this.parent?.(),
      Tab: () => canIndent(this.editor) && this.editor.commands.sinkListItem(this.name),
    };
  },
});

const MentionTargetContext = Extension.create({
  name: "mentionTargetContext",
  addStorage: () => ({ target: undefined as MentionTarget | undefined }),
  addCommands() {
    return {
      setMentionTarget: (target) => () => {
        this.storage.target = target;
        return true;
      },
    };
  },
});

// ── Types ─────────────────────────────────────────────────────────────────────

export interface UseChatEditorOptions {
  placeholder: string;
  disabled?: boolean;
  mentionTarget?: MentionTarget;
  bodyFormat: CodecFormat;
  initialContent?: TTNode;
  clearOnSend?: boolean;
  testId?: string;
  /**
   * Whether the message has content this editor cannot see — today, a pending
   * attachment (RF-32).
   *
   * The editor owns the text and nothing else, so "is there anything to send"
   * is not a question it can answer alone. When true, an empty document is a
   * valid send; when false (the default) the long-standing rule is unchanged
   * and an empty composer sends nothing.
   */
  canSendEmpty?: boolean;
  /** Synchronous pre-submit guard (e.g., pending uploads or unreconciled draft mirrors). */
  canSubmit?: () => boolean;
  onSend: (body: string) => Promise<SendResult>;
  /**
   * Called on real, content-changing editor activity — the typing indicator's
   * one hook into the composer. Fires from TipTap's onUpdate, which only
   * fires on an actual document mutation (never cursor movement, selection,
   * or focus), so this is never a raw keydown listener. Not called from
   * onCreate: opening a conversation with an existing draft must not read as
   * "started typing".
   */
  onActivity?: (hasContent: boolean) => void;
  /**
   * Issue #769: mirrors every content-changing edit into the conversation's
   * draft, synchronously and on the same TipTap onUpdate as onActivity — so
   * the draft is never behind the last keystroke by the time a conversation
   * switch reads it.
   */
  onTextChange?: (doc: TTNode) => void;
}

// ── Shared extension factory ──────────────────────────────────────────────────

/**
 * Returns the base TipTap extensions for the chat editor (RF-11 feature set).
 * Exported so integration tests can use the same configuration as production.
 *
 * RF-11: bold, italic, inline code, code block, bullet list, ordered list.
 * HardBreak: Shift+Enter inserts a line break within a message.
 */
export function createChatEditorExtensions(enableMentions = true) {
  const extensions = [
    Document,
    Paragraph,
    Text,
    Bold,
    Italic,
    Code,
    ChatCodeBlock,
    BulletList,
    OrderedList,
    ChatListItem,
    HardBreak,
    History,
  ];
  return enableMentions
    ? [...extensions, MentionTargetContext, createMentionExtension()]
    : extensions;
}

// ── Hook ──────────────────────────────────────────────────────────────────────

export function useChatEditor({
  placeholder,
  disabled,
  mentionTarget,
  bodyFormat,
  initialContent,
  clearOnSend = true,
  testId = "chat-composer-input",
  canSendEmpty = false,
  canSubmit,
  onSend,
  onActivity,
  onTextChange,
}: UseChatEditorOptions) {
  const [inputError, setInputError] = useState<string | null>(null);
  const pending = useRef(false);
  const [sending, setSending] = useState(false);
  const [hasContent, setHasContent] = useState(false);
  const restoreFocusAfterSendRef = useRef(false);

  // Ref, like handleSendRef below: onUpdate is captured once per extensions
  // instance, so a new onActivity identity each render must not require
  // recreating the editor.
  const onActivityRef = useRef(onActivity);
  useLayoutEffect(() => {
    onActivityRef.current = onActivity;
  });

  // Same reasoning as onActivityRef — onUpdate is captured once per editor
  // instance (issue #769: draft text must keep flowing to the store across
  // renders that change the identity of onTextChange).
  const onTextChangeRef = useRef(onTextChange);
  useLayoutEffect(() => {
    onTextChangeRef.current = onTextChange;
  });

  const canSubmitRef = useRef(canSubmit);
  useLayoutEffect(() => {
    canSubmitRef.current = canSubmit;
  });

  /**
   * Issue #769 "ACK ATRASADO", corrected by issue #875: how many times this
   * editor's *document* has actually changed. handleSend records it at
   * submit and compares it when the send resolves, so it clears only the
   * text that was actually sent — and never text the reader wrote in the
   * meantime.
   *
   * It counts document changes specifically, and that is the whole point.
   * #769 asked the conversation's draft the same question through its
   * `revision`, but that is bumped by every mutation of the draft, including
   * the ones a confirmed send performs itself: consuming the reply the
   * message answered, and consuming the attachments it published. Those read
   * as "the reader typed something new" and left the just-sent text in the
   * editor (issue #875).
   */
  const textRevisionRef = useRef(0);

  // Ref keeps the latest handleSend accessible to the submitOnEnter extension
  // without causing the extension (useMemo'd) to be recreated on every render.
  const handleSendRef = useRef<(() => Promise<void>) | undefined>(undefined);

  // ponytail: extensions created once; captures ref by reference, not value.
  const extensions = useMemo(
    () => [
      ...createChatEditorExtensions(bodyFormat === "v3"),
      Extension.create({
        name: "submitOnEnter",
        addKeyboardShortcuts() {
          return {
            // Shift-Enter defers to HardBreak; list Enter defers to ListItem.
            "Shift-Enter": () => false,
            Enter: () => {
              if (!enterSubmits(this.editor)) return false;
              void handleSendRef.current?.();
              return true;
            },
          };
        },
      }),
    ],
    [bodyFormat],
  );

  const editor = useEditor(
    {
      immediatelyRender: false,
      shouldRerenderOnTransaction: false,
      extensions,
      editorProps: {
        handleKeyDown: (_, event) => event.key === "Enter" && (event.isComposing || event.repeat),
        handleDOMEvents: {
          paste: (_, event) => {
            if (!pasteTooLarge(event.clipboardData)) return false;
            event.preventDefault();
            setInputError("Conteúdo muito grande para colar.");
            return true;
          },
        },
        handlePaste: (view, _, slice) => {
          const depth = Math.floor(view.state.selection.$from.depth / 2);
          if (fitsComposer(slice.content, depth)) return false;
          setInputError("A lista excede o limite de itens ou de níveis.");
          return true;
        },
        attributes: {
          class: "chat-msg-area__composer-input",
          "aria-label": placeholder,
          "aria-multiline": "true",
          role: "textbox",
          "data-testid": testId,
        },
      },
      onUpdate: ({ editor: e, transaction }) => {
        setInputError(null);
        // TipTap fires this only on a real document mutation — never on
        // cursor movement, selection or focus — which is exactly the signal
        // handleSend needs below (issue #875).
        textRevisionRef.current += 1;
        const hasContentNow = !e.isEmpty;
        setHasContent(hasContentNow);
        if (onActivityRef.current && typingText(transaction.before) !== typingText(e.state.doc)) {
          onActivityRef.current(hasContentNow);
        }
        // Issue #769: written synchronously, on the very same update that
        // changes `hasContent` — never debounced — so a conversation switch
        // immediately after the last keystroke can never race ahead of it.
        onTextChangeRef.current?.(e.getJSON());
      },
      content: initialContent,
      onCreate: ({ editor: e }) => setHasContent(!e.isEmpty),
    },
    [bodyFormat],
  );

  // Mentions (and therefore setMentionTarget) exist only on the v3 editor.
  // The capability is read from the editor instance, never inferred from the
  // bodyFormat prop: useEditor swaps instances from an effect, so on a
  // v2 → v3 switch (DM → channel, same mounted composer) this effect runs once
  // while `editor` is still the v2 instance. Calling the command there threw and
  // tore down the whole React root, blanking the app until a reload.
  const mentionTargetKind = mentionTarget?.kind;
  const mentionTargetId = mentionTarget?.id;
  useEffect(() => {
    editor?.commands.setMentionTarget?.(
      mentionTargetKind && mentionTargetId
        ? { kind: mentionTargetKind, id: mentionTargetId }
        : undefined,
    );
  }, [editor, mentionTargetKind, mentionTargetId]);

  // Sync editable state and aria attributes when props change.
  useEffect(() => {
    if (!editor) return;
    const isEditable = !disabled && !sending;
    editor.setEditable(isEditable, false);
    const dom = editor.view.dom;
    dom.setAttribute("aria-disabled", String(!isEditable));
    dom.setAttribute("aria-label", placeholder);
    if (isEditable && restoreFocusAfterSendRef.current) {
      dom.focus({ preventScroll: true });
    }
    if (!sending) restoreFocusAfterSendRef.current = false;
  }, [editor, disabled, sending, placeholder]);

  useEffect(() => {
    if (!editor || !sending || !restoreFocusAfterSendRef.current) return;
    const dom = editor.view.dom;
    const cancelRestore = (event: FocusEvent) => {
      if (event.target !== dom && !dom.contains(event.target as Node)) {
        restoreFocusAfterSendRef.current = false;
      }
    };
    document.addEventListener("focusin", cancelRestore);
    return () => document.removeEventListener("focusin", cancelRestore);
  }, [editor, sending]);

  const canSend = (hasContent || canSendEmpty) && !sending && !disabled;

  function validBody(body: string) {
    if (Array.from(body).length <= MAX_BODY_RUNES) return Boolean(body) || canSendEmpty;
    setInputError("A mensagem formatada excede o limite de 40.000 caracteres.");
    return false;
  }

  async function handleSend() {
    if (!canSend || !editor || pending.current) return;
    if (canSubmitRef.current && !canSubmitRef.current()) return;
    const body = tiptapDocToMarkdown(editor.getJSON(), bodyFormat).trim();
    if (!validBody(body)) return;
    pending.current = true;
    restoreFocusAfterSendRef.current = editor.isFocused;
    const textRevisionAtSubmit = textRevisionRef.current;
    setSending(true);
    try {
      const result = await onSend(body);
      // Unchanged revision means the document still holds exactly what went
      // out, so clearing it removes the sent message and nothing else. A
      // changed one means the reader has moved on to the next message, and
      // this acknowledgement has no claim on it (issue #769 "ACK ATRASADO",
      // issue #875).
      //
      // A destroyed editor is one the reader navigated away from while the
      // send was in flight (issue #929): the acknowledgement is still real
      // and the draft store reconciles it by its own snapshot, but there is
      // no document left here to clear.
      if (result.status === "sent" && clearOnSend) {
        if (textRevisionRef.current !== textRevisionAtSubmit || editor.isDestroyed) return;
        // emitUpdate=true fires the onUpdate above, which is what mirrors
        // the now-empty document back into the draft (issue #769).
        editor.commands.clearContent(true);
      }
      // result.status === "stale": target changed — editor content preserved
    } catch {
      // failure — content preserved for retry, error shown by parent
    } finally {
      pending.current = false;
      setSending(false);
    }
  }

  // Keep ref in sync with latest handleSend before any user event after commit.
  useLayoutEffect(() => {
    handleSendRef.current = handleSend;
  });

  /**
   * Makes the document reflect the conversation draft's authoritative text
   * (issue #929): a send acknowledged by a previous instance of this
   * composer consumed the draft this editor was seeded from, and the store
   * — not the reader — is the one changing the text here.
   *
   * Deliberately not a user edit: nothing is emitted, so neither the draft
   * (already authoritative) nor the typing indicator hears of it, and
   * textRevisionRef — which counts the reader's own edits during a send —
   * is left alone. A document already equal to `doc` is not touched, so a
   * cursor and an undo history the reader is in the middle of survive a
   * reconciliation that had nothing to change.
   */
  const reconcileContent = useCallback(
    (doc: TTNode | null) => {
      if (!editor || editor.isDestroyed || isSameDocument(editor, doc)) return;
      if (doc) editor.commands.setContent(doc, false);
      else editor.commands.clearContent(false);
      setHasContent(!editor.isEmpty);
    },
    [editor],
  );

  return { editor, canSend, sending, handleSend, reconcileContent, inputError };
}

/** Whether the editor already shows `doc` (null: an empty document). */
function isSameDocument(editor: Editor, doc: TTNode | null): boolean {
  if (!doc) return editor.isEmpty;
  return JSON.stringify(editor.getJSON()) === JSON.stringify(doc);
}
