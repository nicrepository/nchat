/**
 * ChatComposer — self-contained message composer with TipTap editor.
 *
 * Owns: editor lifecycle (via useChatEditor), formatting toolbar, send button,
 * and EditorContent rendering. ChatMessageArea uses this component and does not
 * import any TipTap primitives directly.
 *
 * Security: editor serializes to Markdown via tiptapDocToMarkdown before sending;
 * no HTML ever reaches the server or RichTextRenderer.
 */

import ComposerButton from "./ComposerButton";
import { EditorContent, useEditorState } from "@tiptap/react";
import type { Editor } from "@tiptap/core";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
  type ReactNode,
} from "react";
import type { UploadProgress } from "../lib/api";
import {
  useAttachmentUpload,
  type AttachmentUploadItem,
  type AttachmentUploadState,
  type AttachmentUploadTarget,
} from "./useAttachmentUpload";
import { useVoiceRecorder } from "./useVoiceRecorder";
import VoiceRecorderPanel from "./VoiceRecorderPanel";
import type { WorkspaceAttachmentLimits } from "./chatApi";
import type { SendAttempt } from "./useDraftSendLifecycle";
import type { SendResult } from "./useMessages";
import ComposerToolbar, { type ComposerEmojiOptions } from "./ComposerToolbar";
import {
  isDefaultPriorityIntent,
  messagePriorityBadges,
  priorityLabels,
  priorityOptionLabels,
  standardPriorityIntent,
  type MessagePriorityIntent,
} from "./messagePriority";
import { enterSubmits, useChatEditor } from "./useChatEditor";
import { useDraftMirrors } from "./useDraftMirrors";
import {
  noopConversationDrafts,
  type ConversationDraftsApi,
  type SendSnapshot,
} from "./useConversationDrafts";
import type { CodecFormat, TTNode } from "./tiptapSerializer";
import type { MentionTarget, Message, MessageBodyFormat, MessagePriority } from "./chatTypes";
import { ComposerScheduleButton } from "../scheduled/ComposerScheduleButton";
import { scheduleDisabledReason } from "../scheduled/scheduleDisabledReason";
import { formatFileSize } from "./conversationDetailsDisplay";
import { senderLabel } from "./messageDisplay";
import RichTextRenderer from "./RichTextRenderer";
import { uploadPercent, uploadStateLabel } from "./uploadDisplay";
import { ComposerFiles } from "../redesign/ComposerFiles";
import { ComposerSheet, SheetLabel } from "../redesign/ComposerSheet";
import { useComposerSheet } from "../redesign/composerSheetContext";
import { usePhone } from "../redesign/phone";
import { useTablet } from "../redesign/tablet";
import { useAppearance } from "../redesign/useAppearance";
import "../redesign/composer.css";
import { useMediaQuery } from "./useMediaQuery";
import { useNarrow } from "./useNavDrawer";

// ── Icons ─────────────────────────────────────────────────────────────────────

function IconSend() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      width="16"
      height="16"
    >
      <line x1="22" y1="2" x2="11" y2="13" />
      <polygon points="22 2 15 22 11 13 2 9 22 2" />
    </svg>
  );
}

// ── Types ─────────────────────────────────────────────────────────────────────

export interface ComposerScheduleOptions {
  onSchedule: (body: string, priority: MessagePriority, sendAt: Date) => Promise<SendResult>;
}

export interface ChatComposerProps {
  placeholder: string;
  mentionTarget?: MentionTarget;
  bodyFormat: CodecFormat;
  disabled?: boolean;
  replyPreview?: ComposerReplyPreview | null;
  onCancelReply?: () => void;
  referencePreview?: PendingReferencePreview;
  referenceTargetLabel?: string;
  onCancelReference?: () => void;
  /**
   * Posts the composed message. `attachmentIds` (RF-32) references files that
   * are already on the server: the bytes went up when the file was chosen, and
   * pressing Enviar links them to the new message rather than sending them
   * again.
   */
  onSend: (
    body: string,
    attachmentIds?: string[],
    /** Issue #822: what this message states about its own priority. */
    priority?: MessagePriorityIntent,
  ) => Promise<SendResult>;
  /**
   * Issue #1397: takes a message that failed to go out off the composer's hands.
   * True when it did, and the composer is free for the next one.
   */
  onUnsent?: (attempt: SendAttempt, error: unknown) => boolean;
  /** Issue #1397: the priority of a failed message that is being edited again. */
  reopenedPriority?: { priority: MessagePriorityIntent } | null;
  /**
   * Destination for attachments (RF-32, issue #458). One prop serves channels
   * and DMs — the composer is already the single place both render — so the
   * picker and the drop zone below need no per-kind branch.
   *
   * Absent means the composer has no attachment affordance at all, which is
   * what keeps the existing composer tests and any non-conversation use
   * unchanged.
   */
  uploadTarget?: AttachmentUploadTarget | null;
  /**
   * Issue #1367: schedules the composed message instead of sending it. Absent,
   * the composer offers no clock.
   */
  schedule?: ComposerScheduleOptions;
  attachmentLimits?: WorkspaceAttachmentLimits;
  /** Called after a successful upload so the caller can refresh its file list. */
  onAttachmentUploaded?: () => void;
  /**
   * Typing indicator: real, content-changing composer activity. See
   * UseChatEditorOptions.onActivity — this is a straight passthrough, so the
   * composer stays unaware of what a caller does with it (send a
   * typing.start, nothing at all).
   */
  onActivity?: (hasContent: boolean) => void;
  /**
   * The reader's shared emoji history, lent to the toolbar's picker (#496).
   * Absent, the picker still opens — it simply offers no "Recentes".
   */
  emoji?: ComposerEmojiOptions;
  /**
   * Issue #769: the store this composer's text, attachments and voice
   * recording are lifted into, so they survive this component's own
   * remount on a conversation switch. Absent (or no uploadTarget, which is
   * what the draft is keyed by) falls back to a no-op store — every
   * pre-#769 caller and test keeps behaving exactly as before.
   */
  drafts?: ConversationDraftsApi;
}

export interface ComposerReplyPreview {
  authorLabel: string;
  bodyText: string;
  bodyFormat: MessageBodyFormat;
  isRemoved: boolean;
}

export type PendingReferencePreview =
  | { status: "idle" }
  | { status: "loading"; messageId: string }
  | { status: "available"; messageId: string; message: Message }
  | { status: "unavailable"; messageId: string };

function ComposerReference({
  preview,
  targetLabel = "Conversa",
  onCancel,
}: {
  preview: PendingReferencePreview;
  targetLabel?: string;
  onCancel?: () => void;
}) {
  if (preview.status === "idle") return null;

  return (
    <div className="chat-msg-area__composer-quote" data-testid="chat-composer-reference">
      <div className="chat-msg-area__composer-quote-body">
        {preview.status === "loading" && (
          <div className="chat-msg-area__quote-excerpt" role="status">
            Carregando citação…
          </div>
        )}
        {preview.status === "unavailable" && (
          <div className="chat-msg-area__quote-excerpt">citação indisponível</div>
        )}
        {preview.status === "available" && (
          <>
            <div className="chat-msg-area__quote-author">
              {senderLabel(preview.message)} · {targetLabel}
            </div>
            <div className="chat-msg-area__quote-excerpt">
              <RichTextRenderer
                text={preview.message.bodyText}
                bodyFormat={preview.message.bodyFormat}
              />
            </div>
          </>
        )}
      </div>
      <ComposerButton
        type="button"
        className="chat-msg-area__composer-quote-close"
        aria-label="Cancelar citação"
        onClick={onCancel}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          close
        </span>
      </ComposerButton>
    </div>
  );
}

// ── Component ─────────────────────────────────────────────────────────────────

/** The upload panel's cap on how many files one message may carry. */
const maxComposerFiles = 10;

/**
 * The message being replied to, above the editor. Extracted from ChatComposer
 * with the upload panel and the attach button: the composer's own logic is the
 * editor, the send and the drop zone, and it was carrying three unrelated
 * presentational trees that made it unreadable and pushed it far past the
 * complexity gate.
 */
function ComposerReplyQuote({
  preview,
  onCancel,
}: {
  preview: ComposerReplyPreview | null | undefined;
  onCancel?: () => void;
}) {
  if (!preview) return null;
  return (
    <div className="chat-msg-area__composer-quote" data-testid="chat-composer-quote">
      <div className="chat-msg-area__composer-quote-body">
        <div className="chat-msg-area__quote-author">{preview.authorLabel}</div>
        <div className="chat-msg-area__quote-excerpt">
          {preview.isRemoved ? (
            "Mensagem original indisponível."
          ) : (
            <RichTextRenderer text={preview.bodyText} bodyFormat={preview.bodyFormat} />
          )}
        </div>
      </div>
      <ComposerButton
        type="button"
        className="chat-msg-area__composer-quote-close"
        aria-label="Cancelar resposta"
        onClick={onCancel}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          close
        </span>
      </ComposerButton>
    </div>
  );
}

function ComposerUploadItem({
  item,
  upload,
  alone,
}: {
  item: AttachmentUploadItem;
  upload: AttachmentUploadState;
  /** The only file in the panel; its labels then need no file name to tell it apart. */
  alone: boolean;
}) {
  return (
    <div
      className="chat-msg-area__composer-upload-item"
      data-testid={item.status === "success" ? "chat-composer-pending-attachment" : undefined}
    >
      <span className="chat-msg-area__composer-upload-icon" aria-hidden="true">
        <span className="material-symbols-outlined">draft</span>
      </span>
      <div className="chat-msg-area__composer-upload-body">
        <span className="chat-msg-area__composer-upload-name" title={item.file.name}>
          {item.file.name}
        </span>
        <span
          className={`chat-msg-area__composer-upload-state chat-msg-area__composer-upload-state--${item.status}`}
        >
          {uploadStateLabel(item)}
        </span>
        <span className="chat-msg-area__composer-upload-size">
          {formatFileSize(item.file.size)}
        </span>
        {item.status === "uploading" && item.progress && (
          <progress
            className="chat-msg-area__composer-progress"
            data-testid="chat-composer-upload-progress"
            aria-label={alone ? "Progresso do envio" : `Progresso do envio de ${item.file.name}`}
            value={item.progress.loaded}
            max={item.progress.total}
          />
        )}
        {item.status === "failed" && (
          <ComposerButton
            type="button"
            aria-label="Tentar novamente"
            className="chat-msg-area__composer-upload-retry"
            onClick={() => upload.retry(item.localId)}
          >
            Tentar novamente
          </ComposerButton>
        )}
      </div>
      <ComposerButton
        type="button"
        className="chat-msg-area__composer-quote-close"
        aria-label={alone ? "Remover anexo" : `Remover anexo ${item.file.name}`}
        data-testid="chat-composer-remove-attachment"
        onClick={() => upload.remove(item.localId)}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          close
        </span>
      </ComposerButton>
    </div>
  );
}

function ComposerUploadHeader({
  count,
  total,
}: {
  count: number;
  /** Aggregate progress, shown only when there is more than one file to total. */
  total: UploadProgress | null;
}) {
  return (
    <div className="chat-msg-area__composer-upload-header">
      <span className="material-symbols-outlined" aria-hidden="true">
        attach_file
      </span>
      <strong>{count === 1 ? "1 arquivo anexado" : `${count} arquivos anexados`}</strong>
      {total && count > 1 && (
        <span className="chat-msg-area__composer-upload-total">
          {uploadPercent(total)}% no total
        </span>
      )}
    </div>
  );
}

function ComposerUploadPanel({
  upload,
  dragActive,
}: {
  upload: AttachmentUploadState;
  dragActive: boolean;
}) {
  // Nothing chosen, nothing being dragged, nothing to say: no panel at all.
  if (upload.items.length === 0 && !dragActive && !upload.notice) return null;
  const alone = upload.items.length === 1;
  const total = upload.aggregateProgress;
  return (
    <div
      className="chat-msg-area__composer-upload"
      data-testid="chat-composer-upload-status"
      role={upload.status === "failed" ? "alert" : "status"}
    >
      <ComposerUploadHeader count={upload.items.length} total={total} />
      {dragActive && upload.status === "idle" && (
        <span className="chat-msg-area__composer-upload-notice">Solte os arquivos aqui.</span>
      )}
      {upload.notice && (
        <span className="chat-msg-area__composer-upload-notice" role="status">
          {upload.notice}
        </span>
      )}
      <div className="chat-msg-area__composer-upload-list">
        {upload.items.map((item) => (
          <ComposerUploadItem key={item.localId} item={item} upload={upload} alone={alone} />
        ))}
      </div>
      {total && !alone && (
        <progress
          className="chat-msg-area__composer-progress chat-msg-area__composer-progress--total"
          aria-label="Progresso total dos anexos"
          value={total.loaded}
          max={total.total}
        />
      )}
    </div>
  );
}

function ComposerAttachButton({
  inputRef,
  enabled,
  onPick,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  enabled: boolean;
  onPick: (event: ChangeEvent<HTMLInputElement>) => void;
}) {
  const sheet = useComposerSheet();
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        multiple
        className="chat-msg-area__composer-file-input"
        data-testid="chat-composer-file-input"
        aria-label="Escolher arquivo para anexar"
        hidden
        onChange={onPick}
      />
      <ComposerButton
        type="button"
        className="composer-toolbar__btn"
        aria-label="Anexar arquivo"
        disabled={!enabled}
        hint={enabled ? undefined : `Limite de ${maxComposerFiles} arquivos por mensagem`}
        data-testid="chat-composer-attach-btn"
        onClick={() => {
          sheet?.leave();
          inputRef.current?.click();
        }}
      >
        <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 18 }}>
          attach_file
        </span>
        <SheetLabel>Foto ou arquivo</SheetLabel>
      </ComposerButton>
    </>
  );
}

/**
 * The bytes a paste really carries (issue #516).
 *
 * `files` is what modern browsers populate for a screenshot or a copied file;
 * `items` is only read when it is empty, which is both the older-browser path
 * and what keeps a clipboard that exposes the same object twice from becoming
 * two attachments. Text, HTML and URLs are not files and never appear here —
 * nothing is ever fetched to turn a link into one.
 *
 * The Set is the second half of that: one item listed twice is one *object*
 * listed twice, so identity — not metadata — is what separates a repeated
 * representation from two screenshots that merely look alike. Deduplicating
 * here, before any name is generated, is what lets the naming below tell
 * distinct files apart without ever splitting a repeated one in two.
 */
function clipboardFiles(data: DataTransfer | null): File[] {
  const files = Array.from(data?.files ?? []);
  if (files.length > 0) return Array.from(new Set(files));
  const fromItems = Array.from(data?.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
  return Array.from(new Set(fromItems));
}

/** A clipboard name that says nothing: "", "image", "image.png", ".png". */
const genericPasteName = /^(?:image)?(\.[a-z0-9+]+)?$/i;

/**
 * A pasted screenshot, under a name a reader can tell apart (issue #516).
 *
 * Browsers hand out a bare "image.png" placeholder — or nothing at all — for a
 * bitmap taken from the clipboard, so every paste would otherwise queue under
 * the same label. A file copied from the file manager arrives with its real
 * name and is returned untouched.
 *
 * `ordinal` numbers the generated names within one paste, and only from the
 * second onwards. The stamp alone resolves to the second, which two shots
 * taken in the same second share — together with the placeholder name and,
 * for two frames of the same screen, the very same byte count. The upload
 * queue identifies a file by name, size and mtime, so without the ordinal the
 * second of those would be swallowed as a duplicate of the first.
 *
 * The name is presentation only: the extension follows the declared MIME
 * rather than the other way round, and neither is trusted for anything —
 * file-service still inspects the bytes it receives.
 */
function pastedFile(file: File, ordinal: number): File {
  const generic = genericPasteName.exec(file.name);
  if (!generic) return file;
  const extension = generic[1]?.slice(1) || file.type.split("/").pop() || "bin";
  const stamp = new Date(file.lastModified)
    .toISOString()
    .slice(0, 19)
    .replace("T", "-")
    .replace(/:/g, "");
  const suffix = ordinal > 1 ? `-${ordinal}` : "";
  return new File([file], `Screenshot-${stamp}${suffix}.${extension}`, {
    type: file.type,
    lastModified: file.lastModified,
  });
}

/**
 * One paste's files, with every screenshot named apart from the others.
 *
 * The ordinal counts only the names this composer generated, so a paste
 * carrying a real file and a screenshot still yields an unsuffixed
 * "Screenshot-…", and a file the browser named keeps its own name whatever
 * position it arrived in.
 */
function pastedFiles(files: readonly File[]): File[] {
  let generated = 0;
  return files.map((file) => {
    const named = pastedFile(file, generated + 1);
    if (named !== file) generated += 1;
    return named;
  });
}

/**
 * Taking files into the composer — from the file picker, from a drag, and from
 * the clipboard.
 *
 * One place decides whether a file may be taken at all, so the picker, the
 * drop zone and the paste can never disagree, and ChatComposer is left with
 * the editor and the send rather than with four drag handlers.
 *
 * `interceptEnabled` and `acceptEnabled` are deliberately separate (issue
 * #670 code review): a voice recording must not accept a dropped file, but a
 * drag over the composer still has to be prevented from turning into the
 * browser's own file-open navigation. So while recording, a drag is still
 * intercepted — `preventDefault()` still runs — but never shown as an active
 * drop target and never handed to `selectFiles`. Outside of a recording the
 * two always agree, which is what keeps every other caller of this hook
 * unaffected.
 */
function useComposerDropZone(
  interceptEnabled: boolean,
  acceptEnabled: boolean,
  selectFiles: (files: Iterable<File>) => void,
) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [active, setActive] = useState(false);

  const accept = (files: Iterable<File> | undefined) => {
    if (acceptEnabled && files) selectFiles(files);
  };

  // Only a drag that actually carries files is intercepted. A text drag, or a
  // drag from inside the editor, keeps its default browser behaviour.
  const hasFiles = (event: DragEvent<HTMLDivElement>) =>
    interceptEnabled && Array.from(event.dataTransfer?.types ?? []).includes("Files");

  return {
    inputRef,
    active,
    onPick: (event: ChangeEvent<HTMLInputElement>) => {
      accept(event.target.files ?? undefined);
      // Clearing the value is what lets the same file be chosen again after a
      // failure: without it the input reports no change and fires nothing.
      event.target.value = "";
    },
    // A paste is only ever intercepted when it really carries bytes and this
    // composer could take them. Text — plain, HTML or a URL — falls through
    // untouched to the editor, which is what keeps an ordinary Ctrl+V native.
    onPaste: (event: ClipboardEvent<HTMLDivElement>) => {
      if (!acceptEnabled) return;
      const files = clipboardFiles(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      selectFiles(pastedFiles(files));
    },
    onDragOver: (event: DragEvent<HTMLDivElement>) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      // Only the *visual* affordance is conditional on acceptance: a user must
      // never be shown a drop target that a recording is about to ignore.
      if (!acceptEnabled) return;
      setActive(true);
    },
    // A dragleave also fires every time the pointer crosses from the box into
    // one of its children — the quote, the editor, the toolbar. Ending the drag
    // state there would flicker the outline on each internal boundary, so only
    // a leave that really exits the composer counts. A null relatedTarget
    // (leaving the window, or a drop) is outside by definition.
    onDragLeave: (event: DragEvent<HTMLDivElement>) => {
      const next = event.relatedTarget;
      if (next instanceof Node && event.currentTarget.contains(next)) return;
      setActive(false);
    },
    onDrop: (event: DragEvent<HTMLDivElement>) => {
      if (!hasFiles(event)) return;
      // Prevented whenever this composer could in principle handle the drop —
      // recording or not — so the browser never navigates away to the dropped
      // file. `setActive(false)` is unconditional for the same reason:
      // nothing must be left signalling an accepted drop that a recording
      // silently ignored.
      event.preventDefault();
      setActive(false);
      accept(event.dataTransfer.files ?? undefined);
    },
  };
}

/**
 * The editor and the placeholder drawn behind it.
 *
 * TipTap's own placeholder extension is not used: an empty list item is still
 * an empty document to it, and the hint would sit on top of the bullet the
 * reader just created.
 */
function ComposerEditor({
  editor,
  placeholder,
  error,
}: {
  editor: Editor | null;
  placeholder: string;
  error: string | null;
}) {
  const empty = useEditorState({
    editor,
    selector: () => editor?.isEmpty && editor.isActive("paragraph") && !editor.isActive("listItem"),
  });
  return (
    <div className="chat-msg-area__composer-editor-wrap">
      {empty && (
        <div className="chat-msg-area__composer-placeholder" aria-hidden="true">
          {placeholder}
        </div>
      )}
      <EditorContent editor={editor} />
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

interface ComposerAttachOptions {
  inputRef: RefObject<HTMLInputElement | null>;
  enabled: boolean;
  onPick: (event: ChangeEvent<HTMLInputElement>) => void;
}

/**
 * The voice-record affordance (issue #670). `disabled` already folds in
 * every reason recording may not start right now — no destination, the
 * composer disabled, an upload in flight, or an attachment already sitting
 * in the composer — so ComposerBar itself never has to know any of those
 * rules.
 */
interface ComposerVoiceOptions {
  disabled: boolean;
  /** Explains a disabled state beyond the button's own label, e.g. "remove the attachment first". */
  hint?: string;
  onStart: () => void;
}

/**
 * The applied priority, restated above the text (issue #822).
 *
 * The button's tint is not allowed to be the only way to notice that the next
 * Enter sends an urgent message, so this says it in words — the priority first,
 * then whatever options came with it — and offers the one action that undoes
 * it. Drawn only when there is something to say; a standard message shows
 * nothing, exactly as before this issue.
 */
function ComposerPrioritySummary({
  intent,
  onRemove,
}: {
  intent: MessagePriorityIntent;
  onRemove: () => void;
}) {
  if (isDefaultPriorityIntent(intent)) return null;
  const options = priorityOptionLabels(intent);
  // Same icon the delivered message's own badge draws (issue #846), so the
  // composer's preview and the sent message read as the same claim rather
  // than as two differently-styled statements of it.
  const badge = messagePriorityBadges[intent.priority];
  return (
    <div
      className={`chat-msg-area__composer-priority chat-msg-area__composer-priority--${intent.priority}`}
      role="status"
      data-testid="composer-priority-summary"
    >
      <span className="chat-msg-area__composer-priority-badge">
        {badge && (
          <span className="material-symbols-outlined" aria-hidden="true">
            {badge.icon}
          </span>
        )}
        {priorityLabels[intent.priority]}
      </span>
      {options.length > 0 && <span>{options.join(" · ")}</span>}
      <ComposerButton
        type="button"
        className="chat-msg-area__composer-quote-close"
        aria-label="Remover prioridade da mensagem"
        data-testid="composer-priority-remove"
        onClick={onRemove}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          close
        </span>
      </ComposerButton>
    </div>
  );
}

/**
 * On a phone, in the redesign, the last button is one (issue #1385): the
 * microphone while there is nothing to send, Enviar as soon as there is — and
 * while a recording could not start, so the place is never a dead microphone.
 */
function useVoiceInPlaceOfSend(
  editor: Editor | null,
  voice: ComposerVoiceOptions | null,
  canSend: boolean,
) {
  const empty = useEditorState({ editor, selector: () => editor?.isEmpty ?? true });
  return {
    swap: usePhone(),
    speaks: Boolean(voice && !voice.disabled && empty && !canSend),
  };
}

function ComposerVoiceButton({ disabled, hint, onStart }: ComposerVoiceOptions) {
  return (
    <ComposerButton
      type="button"
      className="composer-toolbar__btn chat-msg-area__voice-start"
      aria-label="Gravar mensagem de voz"
      hint={hint}
      disabled={disabled}
      data-testid="chat-composer-record-btn"
      onClick={onStart}
    >
      <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 18 }}>
        mic
      </span>
    </ComposerButton>
  );
}

/** The row under the editor: formatting, emoji, attachment, voice, send. */
function ComposerBar({
  editor,
  disabled,
  emoji,
  pickerOpen,
  onPickerOpenChange,
  attach,
  voice,
  canSend,
  sendDisabledReason,
  onSend,
  priority,
  onPriorityChange,
  canSchedule,
  scheduleDisabledReason,
  onSchedulePick,
}: {
  editor: Editor | null;
  disabled: boolean;
  emoji?: ComposerEmojiOptions;
  pickerOpen: boolean;
  onPickerOpenChange: (open: boolean) => void;
  /** Issue #822: what the next send states about its priority, and how to restate it. */
  priority: MessagePriorityIntent;
  onPriorityChange: (intent: MessagePriorityIntent) => void;
  /** Absent when this composer has nowhere to put a file. */
  attach: ComposerAttachOptions | null;
  /** Absent when this composer has no destination, or the browser cannot record. */
  voice: ComposerVoiceOptions | null;
  canSend: boolean;
  sendDisabledReason?: string;
  onSend: () => Promise<unknown>;
  /** Issue #1367: whether this composer can schedule, and why the message on screen cannot. */
  canSchedule: boolean;
  scheduleDisabledReason?: string;
  onSchedulePick: (at: Date) => void;
}) {
  const enterSends = useEditorState({
    editor,
    selector: () => editor && enterSubmits(editor),
  });
  const { swap, speaks } = useVoiceInPlaceOfSend(editor, voice, canSend);
  const tablet = useTablet();
  const attachButton = attach && <ComposerAttachButton {...attach} />;
  const scheduleButton = canSchedule && (
    <ComposerScheduleButton
      disabled={disabled}
      disabledReason={scheduleDisabledReason}
      onPick={onSchedulePick}
    />
  );
  // One thumb, one row (issue #1390): the rest of the tools share a sheet.
  const inSheet = (tools: ReactNode) => (
    <ComposerSheet disabled={disabled}>
      {tools}
      {attachButton}
      {scheduleButton}
    </ComposerSheet>
  );
  return (
    <div className="chat-msg-area__composer-bar">
      <ComposerToolbar
        more={swap ? inSheet : undefined}
        overflow={tablet}
        editor={editor}
        disabled={disabled}
        emoji={emoji}
        pickerOpen={pickerOpen}
        onPickerOpenChange={onPickerOpenChange}
        priority={priority}
        onPriorityChange={onPriorityChange}
      />
      {!swap && attachButton}
      {voice && !swap && <ComposerVoiceButton {...voice} />}
      {!swap && scheduleButton}
      {voice && swap && speaks ? (
        <ComposerVoiceButton {...voice} />
      ) : (
        <ComposerButton
          type="button"
          className="chat-msg-area__send-btn"
          disabled={!canSend}
          aria-label="Enviar mensagem"
          hint={
            disabled ? undefined : canSend ? (enterSends ? "Enter" : undefined) : sendDisabledReason
          }
          onClick={() => {
            editor?.view.dom.focus({ preventScroll: true });
            void onSend();
          }}
          data-testid="chat-send-btn"
        >
          <IconSend />
        </ComposerButton>
      )}
    </div>
  );
}

/** A queued file whose upload finished: it has a server id a send can reference. */
type PublishedUploadItem = AttachmentUploadItem & {
  attachment: NonNullable<AttachmentUploadItem["attachment"]>;
};

const isPublished = (item: AttachmentUploadItem): item is PublishedUploadItem =>
  item.attachment !== null;

/**
 * Resolves all currently queued attachments if and only if every item has
 * completed uploading with a server attachment id. Returns null while any item
 * is queued, uploading, or failed so a composite send never emits a partial message.
 */
function resolvePublishableAttachments(
  items: readonly AttachmentUploadItem[],
): PublishedUploadItem[] | null {
  const ready: PublishedUploadItem[] = [];
  for (const item of items) {
    if (item.status !== "success" || !isPublished(item)) return null;
    ready.push(item);
  }
  return ready;
}

/**
 * An attachment is content, so a composer holding one may send an empty
 * document — but not while its own upload is still running.
 */
function hasSendableAttachment(upload: AttachmentUploadState): boolean {
  return !upload.busy && upload.items.some((item) => item.attachment !== null);
}

/** The attach affordance, or nothing when this composer has nowhere to put a file. */
function attachOptions(
  enabled: boolean,
  upload: AttachmentUploadState,
  drop: { inputRef: RefObject<HTMLInputElement | null>; onPick: ComposerAttachOptions["onPick"] },
): ComposerAttachOptions | null {
  if (!enabled) return null;
  return {
    inputRef: drop.inputRef,
    onPick: drop.onPick,
    enabled: upload.items.length < maxComposerFiles,
  };
}

/**
 * The voice-record affordance, or nothing when this composer has no
 * destination or the browser offers no MediaRecorder format the backend
 * accepts (issue #670).
 *
 * A pending/ready attachment disables it rather than hiding it: the reader
 * should see *why* recording is unavailable (the button's tooltip) and
 * not wonder where it went, and it must never be combined implicitly with
 * what is already in the composer.
 */
function voiceOptions(
  hasDestination: boolean,
  supported: boolean,
  attachEnabled: boolean,
  uploading: boolean,
  hasComposerAttachments: boolean,
  onStart: () => void,
): ComposerVoiceOptions | null {
  if (!hasDestination || !supported) return null;
  return {
    disabled: !attachEnabled || uploading || hasComposerAttachments,
    hint: hasComposerAttachments ? "Remova os anexos para gravar uma mensagem de voz." : undefined,
    onStart,
  };
}

/**
 * What the draft's own state locks in this composer (issue #929 review).
 *
 * A composer remounted while its draft's send is still open — in the
 * instance it replaced — has no `sending` of its own, so `sendPending`
 * stands in for it and holds the editor, the bar and the recorder exactly
 * as this instance's own send would. Attachments may still be dropped, as
 * they may during any send (#875).
 *
 * `blocked` is wider: it also covers the single commit between an
 * acknowledgement and this instance's mirrors catching up with it. That
 * window must never be *sendable* — but it must stay typable, because it
 * is a sub-frame condition and disabling the editor there would take focus
 * away, and swallow a keystroke, for no reason a reader could perceive.
 */
function sendLocks(
  disabled: boolean | undefined,
  sending: boolean,
  mirrors: { sendPending: boolean; blocked: boolean },
  uploading: boolean,
) {
  return {
    /** The editor's `disabled`: its own `sending` still locks it separately. */
    editor: Boolean(disabled) || mirrors.sendPending,
    bar: Boolean(disabled) || sending || mirrors.sendPending,
    /** Recording is refused while a send is open, as it is while a file is going up. */
    recording: sending || mirrors.sendPending || uploading,
    /**
     * Unavailable while a file is going up, whatever else the composer
     * holds — the attachment is part of the message being written, and
     * sending now would post a message without it — and for as long as
     * this draft is blocked. `canSend` folds this instance's own `sending`
     * in already.
     */
    sendable: !uploading && !mirrors.blocked,
    reason: uploading ? "Aguarde o envio do arquivo" : "Escreva uma mensagem ou anexe um arquivo",
  };
}

/**
 * Whether focus currently sits inside a surface that owns it — a menu or a
 * dialog — and would be dismissed by having it taken away.
 *
 * The composer's opening focus is a convenience: it saves a click when a
 * conversation is opened and nothing else wants focus. It is never worth
 * dismissing something the reader deliberately opened, and a menu is exactly
 * that — it closes when focus leaves it, so taking focus from one destroys it.
 *
 * Asked of the roles rather than of any particular component, so every popup
 * that already announces itself correctly is covered by the same rule and no
 * new coupling to the sidebar is introduced here.
 */
function focusIsOwnedByOverlay(active: Element | null): boolean {
  return Boolean(active?.closest("[role='menu'], [role='dialog']"));
}

// The noop store is for the composer's own reads and writes only. Upload and
// recording need the original optional store for their ownership checks (#769).
function composerDraft(
  store: ConversationDraftsApi | undefined,
  target: ChatComposerProps["uploadTarget"],
) {
  const drafts = store ?? noopConversationDrafts;
  const draftKey = target ? `${target.kind}:${target.id}` : null;
  const textOptions = draftKey
    ? {
        initialContent: drafts.getDraft(draftKey)?.text ?? undefined,
        onTextChange: (doc: TTNode) => drafts.setText(draftKey, doc),
      }
    : {};
  return { drafts, draftKey, textOptions };
}

function composerBoxClass(disabled: boolean | undefined, dragging: boolean) {
  const base = "chat-msg-area__composer-box";
  return (
    base + (disabled ? " " + base + "--disabled" : "") + (dragging ? " " + base + "--drag" : "")
  );
}

export default function ChatComposer({
  placeholder,
  mentionTarget,
  bodyFormat,
  disabled,
  replyPreview,
  onCancelReply,
  referencePreview = { status: "idle" },
  referenceTargetLabel,
  onCancelReference,
  onSend,
  uploadTarget = null,
  schedule,
  attachmentLimits,
  onAttachmentUploaded,
  onActivity,
  emoji,
  drafts: draftsProp,
  onUnsent,
  reopenedPriority,
}: ChatComposerProps) {
  const hadContextRef = useRef(false);
  const initialFocusOwnerRef = useRef(document.activeElement);
  const initialFocusHandledRef = useRef(false);
  const { redesign } = useAppearance();
  const narrow = useNarrow();
  const coarse = useMediaQuery("(pointer: coarse)");
  const suppressInitialFocus = narrow || coarse;
  // A picker left hanging over a sent message is noise. Closing on a confirmed
  // send is the only case the toolbar cannot see for itself; a change of
  // conversation needs no code at all, because ChatMessageArea keys this
  // composer by target and the whole subtree — picker included — is remounted.
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const { drafts, draftKey, textOptions } = composerDraft(draftsProp, uploadTarget);
  const upload = useAttachmentUpload(
    uploadTarget,
    attachmentLimits,
    onAttachmentUploaded,
    draftsProp,
    draftKey,
  );
  const attachEnabled = Boolean(uploadTarget) && !disabled;
  const uploading = upload.busy;
  // Whether any attachment — queued, uploading, ready or even failed-but-not-
  // dismissed — is currently sitting in the composer. `upload.items` is the
  // single source of truth useAttachmentUpload already keeps for exactly
  // this; a voice recording does not merge with it (issue #670 code review),
  // so recording must not even start while it is non-empty.
  const hasComposerAttachments = upload.items.length > 0;
  /**
   * What the next send states about its own priority (issue #822), including
   * the confirmation request (#824) and the persistent reminders (#825) that
   * travel with it.
   *
   * Composer state, not conversation state: it describes the draft, so it
   * resets with the draft and never outlives the message it was set for. Always
   * the *applied* value — the popover's own draft never reaches here.
   */
  const [priority, setPriority] = useState<MessagePriorityIntent>(standardPriorityIntent);
  const [appliedReopening, setAppliedReopening] = useState(reopenedPriority);
  if (reopenedPriority !== appliedReopening) {
    setAppliedReopening(reopenedPriority);
    if (reopenedPriority) setPriority(reopenedPriority.priority);
  }
  // Issue #1367: set only for the one send that a picked time turns into a schedule.
  const scheduleAtRef = useRef<Date | null>(null);

  /**
   * The one place a send states the composer's priority, and the one place
   * that priority is retired (issue #822).
   *
   * Both paths go through it — the editor's send and the voice recorder's —
   * because "which messages carry the applied priority" must not have two
   * answers. A voice note recorded while URGENTE is displayed above the
   * composer is an urgent message: the badge is a promise about the next send,
   * not about the next *typed* send, and a voice note that quietly went out as
   * standard while that badge stayed on screen is the state divergence this
   * exists to prevent.
   *
   * Retired only on a confirmed `sent`, exactly as the pending attachment is:
   * a refusal, a `stale` result or a thrown error leaves the configuration
   * applied, so a retry states what the first attempt stated.
   */
  const sendStatingPriority = async (
    body: string,
    attachmentIds: string[] | undefined,
    // Issue #929: what this send is taking out of the draft, captured by
    // the caller *before* the request leaves. The confirmed `sent` consumes
    // exactly that from the store — by identity, in one transition — and
    // nothing the reader composed while the request was in flight. Keyed by
    // the snapshot's own draftKey, so the acknowledgement of a send the
    // reader has since navigated away from still reconciles the right draft
    // and never the one now on screen.
    snapshot: SendSnapshot,
    // Issue #1367: scheduling goes through this same path, so the draft and the
    // priority are consumed exactly as a send consumes them.
    deliver: typeof onSend = onSend,
  ): Promise<SendResult> => {
    // The invariant, not the button: one send of a draft at a time, and
    // never one issued from mirrors that have not caught up with the
    // draft. A composer remounted while its draft's send is still open —
    // or still showing, for this one commit, what an acknowledgement has
    // just consumed — must not post that content again, whatever path
    // asked (#929 review).
    if (!mirrors.canIssueSend()) return { status: "stale" };
    const attempt = drafts.beginSend(snapshot);
    try {
      const result = await deliver(body, attachmentIds, priority);
      if (result.status === "sent") {
        // Consumes the snapshot and releases the attempt in one lifecycle
        // step, so whoever is showing this draft — this instance, or the
        // one mounted in its place — reconciles against the consumed draft.
        drafts.settleSend(attempt, "sent");
        // The priority belongs to the message that carried it, not to the
        // composer: leaving it applied would silently escalate everything
        // composed afterwards (issues #822, #824).
        setPriority(standardPriorityIntent);
      }
      return result;
    } catch (error) {
      if (!onUnsent?.(attempt, error)) throw error;
      setPriority(standardPriorityIntent);
      return { status: "sent" };
    } finally {
      // A failure, a stale result or a throw leaves the draft whole for the
      // retry and only releases the attempt; a no-op once settled as sent.
      drafts.settleSend(attempt, "unsent");
    }
  };

  // A voice recording is sent through the same path as any other message:
  // an empty body plus the one attachment that upload just produced, stating
  // the same priority (issue #822). See handleComposerSend below for why an
  // attachment-only send is already the composer's normal shape.
  const recorder = useVoiceRecorder({
    // The recorder uses null when the target or its upload policy is absent.
    target: uploadTarget,
    maxUploadBytes: attachmentLimits?.maxUploadBytes ?? null,
    onUploaded: async (attachmentId) => {
      // A voice note carries the recording and the reply it answers — never
      // the text under it, which stays for the next message (issue #929).
      const snapshot = drafts.createSendSnapshot(draftKey ?? "", {
        text: false,
        attachmentLocalIds: [],
        voice: true,
      });
      const result = await sendStatingPriority("", [attachmentId], snapshot);
      return result.status === "sent";
    },
    drafts: draftsProp,
    draftKey,
  });
  const recording = recorder.phase !== "idle";

  /**
   * The one place a send is assembled (RF-32).
   *
   * Two things happen here that the editor cannot do itself:
   *
   *  - an upload in flight blocks the send. Returning "stale" rather than
   *    throwing is deliberate: it is the result the editor already understands
   *    as "nothing happened, keep the draft", so Enter during an upload costs
   *    the user nothing;
   *  - the pending attachment is cleared only on a confirmed "sent". A "stale"
   *    result or a thrown error leaves it exactly where it was, so the same
   *    already-uploaded file can be sent again without re-uploading it.
   */
  // Whether the editor should clear once this send resolves is the editor's
  // own question, answered by useChatEditor against its document (issue
  // #875); the draft answers the same question for itself against the text
  // revision the snapshot captured (issue #929). Both count the same TipTap
  // onUpdate, so they cannot disagree.
  const handleComposerSend = async (body: string): Promise<SendResult> => {
    const at = scheduleAtRef.current;
    if (at && schedule) {
      scheduleAtRef.current = null;
      const snapshot = drafts.createSendSnapshot(draftKey ?? "", {
        text: true,
        attachmentLocalIds: [],
        voice: false,
      });
      return sendStatingPriority(body, undefined, snapshot, (text, _ids, intent) =>
        schedule.onSchedule(text, intent?.priority ?? "standard", at),
      );
    }
    const readyAttachments = resolvePublishableAttachments(upload.getItems());
    if (readyAttachments === null) return { status: "stale" };
    const publishedLocalIds = readyAttachments.map((item) => item.localId);
    const snapshot = drafts.createSendSnapshot(draftKey ?? "", {
      text: true,
      attachmentLocalIds: publishedLocalIds,
      voice: false,
    });
    const publishedAttachmentIds = readyAttachments.map((item) => item.attachment.id);
    const result = await sendStatingPriority(
      body,
      publishedAttachmentIds.length ? publishedAttachmentIds : undefined,
      snapshot,
    );
    if (result.status === "sent") {
      // The queue's own bookkeeping for what the draft just consumed — by
      // identity, never wholesale: a file dropped while this request was
      // still open belongs to the next message, not to this one (issue
      // #875).
      upload.forgetPublished(publishedLocalIds);
      setEmojiPickerOpen(false);
    }
    return result;
  };

  // Issue #929 (review): whether a send of this draft is still open — in
  // this instance, or in the one this composer replaced — and whether an
  // authoritative change to the draft is still to be mirrored here.
  const mirrors = useDraftMirrors(drafts, draftKey);
  const { editor, canSend, sending, handleSend, reconcileContent, inputError } = useChatEditor({
    placeholder,
    disabled: sendLocks(disabled, false, mirrors, false).editor,
    mentionTarget,
    bodyFormat,
    // An attachment is content, so a composer holding one may send an empty
    // document — but not while its own upload is still running.
    canSendEmpty: hasSendableAttachment(upload),
    canSubmit: () =>
      mirrors.canIssueSend() && resolvePublishableAttachments(upload.getItems()) !== null,
    // Issue #769: seeds this fresh editor instance with whatever was typed
    // for this conversation before — read once, at creation, exactly like
    // every other TipTap-instance-scoped option here (useEditor only
    // re-reads its `content` option when it recreates the instance).
    ...textOptions,
    onSend: handleComposerSend,
    onActivity,
  });

  // Issue #929 (review): the authoritative draft moved behind this
  // instance's back — an acknowledgement of a send issued by the composer
  // this one replaced, an upload that finished meanwhile, a recording
  // finalized meanwhile. Each mirror converges with the draft; none writes
  // it back. In the layout phase, so nothing can interact with the commit
  // that announced the change while the mirrors still show what it
  // replaced; `mirrors.canIssueSend()` is what makes that a guarantee
  // rather than a race.
  useLayoutEffect(() => {
    mirrors.reconcile((store, key, reason) => {
      if (reason === "cleared") {
        // The session these mirrors were filled in is over (#929, fifth
        // review): nothing they hold may start, send or be sent anything
        // in the one that replaced it. Each gives up what it owns.
        reconcileContent(null);
        upload.resetForSessionEnd();
        recorder.resetForSessionEnd();
        return;
      }
      const draft = store.getDraft(key);
      reconcileContent(draft?.text ?? null);
      upload.reconcileWithDraft(draft?.attachments ?? []);
      recorder.reconcileWithDraft(draft?.voiceMessage ?? null);
    });
  });

  const locks = sendLocks(disabled, sending, mirrors, uploading);

  // Whether a new attachment may be taken at all right now. A voice
  // recording is deliberately never combined with an attachment (issue
  // #670): the picker and the attach button already disappear while
  // `recording` (the whole bar is hidden — see the render below), and this
  // is the same rule extended to the one entry point that stays reachable
  // regardless of that: the composer box's own drag-and-drop surface, bound
  // below whether or not a recording is in progress. `interceptEnabled`
  // (passed as `attachEnabled` below) stays unconditional so a drag over the
  // composer during a recording is still neutralised rather than falling
  // through to the browser's own file-open navigation.
  const canAcceptAttachments = attachEnabled && !recording;
  const drop = useComposerDropZone(attachEnabled, canAcceptAttachments, upload.selectFiles);

  useEffect(() => {
    if (initialFocusHandledRef.current || disabled || !editor) return;
    if (suppressInitialFocus) {
      initialFocusHandledRef.current = true;
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (!editor.isEditable) return;
      // Somebody moved focus while the editor was still being built: it is
      // theirs, not ours.
      //
      // The second test is not the same statement as the first. The baseline
      // above is whatever was focused when *this composer mounted*, and the
      // composer does not mount when the conversation opens — it mounts when
      // the editor is ready, which on a slow first paint can be a second or
      // more later. Anything already holding focus by then is adopted as the
      // baseline, and "focus has not moved since I arrived" silently becomes
      // "nothing owns focus" — which is false. An open row menu was already
      // focused, so the composer took focus off it and the menu, which closes
      // when focus leaves it, closed under the reader's cursor.
      if (
        document.activeElement !== initialFocusOwnerRef.current ||
        focusIsOwnedByOverlay(document.activeElement)
      ) {
        initialFocusHandledRef.current = true;
        return;
      }
      initialFocusHandledRef.current = true;
      editor.view.dom.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [disabled, editor, suppressInitialFocus]);

  const startRecording = () => {
    // A picker left open over a recording panel is the same noise a picker
    // left open over a sent message would be, and recording replaces the bar
    // the picker lives in regardless.
    setEmojiPickerOpen(false);
    recorder.start();
  };

  useEffect(() => {
    const hasContext = Boolean(replyPreview) || referencePreview.status !== "idle";
    if (hasContext && !hadContextRef.current && editor && !disabled) {
      editor.commands.focus("end");
    }
    hadContextRef.current = hasContext;
  }, [disabled, editor, referencePreview.status, replyPreview]);

  const sendable = canSend && locks.sendable;
  const attach = attachOptions(attachEnabled, upload, drop);
  const fitsAnother = attachEnabled && upload.items.length < (attachmentLimits?.maxFiles ?? 1);
  // Issue #1367: a picked time turns the next send into a schedule, and only that one.
  const pickScheduleTime = (at: Date) => {
    scheduleAtRef.current = at;
    void handleSend().finally(() => {
      scheduleAtRef.current = null;
    });
  };

  const handleKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    if (referencePreview.status !== "idle") onCancelReference?.();
    else if (replyPreview) onCancelReply?.();
  };

  return (
    <div className="chat-msg-area__composer">
      <div
        className={composerBoxClass(disabled, drop.active)}
        onKeyDownCapture={handleKeyDownCapture}
        onPaste={drop.onPaste}
        onDragOver={drop.onDragOver}
        onDragLeave={drop.onDragLeave}
        onDrop={drop.onDrop}
        data-testid="chat-composer-box"
      >
        <ComposerReplyQuote preview={replyPreview} onCancel={onCancelReply} />
        <ComposerReference
          preview={referencePreview}
          targetLabel={referenceTargetLabel}
          onCancel={onCancelReference}
        />
        {recording ? (
          <VoiceRecorderPanel recorder={recorder} sendPending={mirrors.sendPending} />
        ) : (
          <>
            <ComposerPrioritySummary
              intent={priority}
              onRemove={() => setPriority(standardPriorityIntent)}
            />
            {redesign && (
              <ComposerFiles
                upload={upload}
                dragActive={drop.active}
                onAdd={fitsAnother ? () => drop.inputRef.current?.click() : undefined}
              />
            )}
            <ComposerEditor editor={editor} placeholder={placeholder} error={inputError} />
            {/* No target, no items and no drag to report: the panel draws nothing. */}
            {!redesign && <ComposerUploadPanel upload={upload} dragActive={drop.active} />}
            <ComposerBar
              editor={editor}
              disabled={locks.bar}
              emoji={emoji}
              pickerOpen={emojiPickerOpen}
              onPickerOpenChange={setEmojiPickerOpen}
              attach={attach}
              voice={voiceOptions(
                Boolean(uploadTarget),
                recorder.supported,
                attachEnabled,
                locks.recording,
                hasComposerAttachments,
                startRecording,
              )}
              canSend={sendable}
              sendDisabledReason={locks.reason}
              onSend={handleSend}
              priority={priority}
              onPriorityChange={setPriority}
              canSchedule={Boolean(schedule)}
              scheduleDisabledReason={scheduleDisabledReason({
                canSend: sendable,
                attachments: hasComposerAttachments,
                reply: replyPreview,
                reference: referencePreview.status,
                priority,
              })}
              onSchedulePick={pickScheduleTime}
            />
          </>
        )}
      </div>
    </div>
  );
}
