/** Issue #1367: editing a scheduled message's text in place, with the composer's own editor. */
import { EditorContent } from "@tiptap/react";
import { useState } from "react";

import type { MentionTarget } from "../chat/chatTypes";
import ComposerToolbar from "../chat/ComposerToolbar";
import { richTextToTiptapDoc, type CodecFormat } from "../chat/tiptapSerializer";
import { useChatEditor } from "../chat/useChatEditor";
import type { SendResult } from "../chat/useMessages";
import type { ScheduledMessage } from "./scheduledApi";

export interface ScheduledEditorProps {
  item: ScheduledMessage;
  mentionTarget?: MentionTarget;
  onSave: (body: string, format: CodecFormat) => Promise<boolean>;
  onCancel: () => void;
}

export function ScheduledEditor({ item, mentionTarget, onSave, onCancel }: ScheduledEditorProps) {
  const format: CodecFormat = item.bodyFormat === "v3" ? "v3" : "v2";
  const [initialContent] = useState(() => richTextToTiptapDoc(item.bodyText, format));
  const { editor, canSend, sending, handleSend, inputError } = useChatEditor({
    placeholder: "Editar mensagem agendada",
    mentionTarget,
    bodyFormat: format,
    initialContent,
    clearOnSend: false,
    // Its files are enough of a message.
    canSendEmpty: Boolean(item.attachmentIds?.length),
    testId: `scheduled-edit-input-${item.id}`,
    onSend: async (body): Promise<SendResult> =>
      (await onSave(body, format)) ? { status: "sent" } : { status: "stale" },
  });

  return (
    <div
      className="scheduled-item__editor"
      onKeyDownCapture={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <EditorContent editor={editor} />
      <div className="scheduled-item__editor-bar">
        <ComposerToolbar editor={editor ?? null} disabled={sending} />
        <span className="scheduled-item__spacer" />
        <button type="button" className="schedule-btn" onClick={onCancel} disabled={sending}>
          Cancelar
        </button>
        <button
          type="button"
          className="schedule-btn schedule-btn--primary"
          onClick={() => void handleSend()}
          disabled={!canSend || sending}
          data-testid="scheduled-edit-save"
        >
          Salvar
        </button>
      </div>
      {inputError && (
        <p role="alert" className="scheduled-item__error">
          {inputError}
        </p>
      )}
    </div>
  );
}
