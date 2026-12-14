import ComposerButton from "./ComposerButton";
import { EditorContent } from "@tiptap/react";
import { useCallback, useState } from "react";

import { MessageEditError } from "./chatApi";
import type { MentionTarget, Message } from "./chatTypes";
import ComposerToolbar from "./ComposerToolbar";
import { richTextToTiptapDoc, type CodecFormat } from "./tiptapSerializer";
import { useChatEditor } from "./useChatEditor";
import type { SendResult } from "./useMessages";

interface InlineMessageEditorProps {
  message: Message;
  mentionTarget?: MentionTarget;
  onSave: (body: string, format: CodecFormat) => Promise<Message>;
  onCancel: () => void;
  onForbidden: () => void;
}

export default function InlineMessageEditor({
  message,
  mentionTarget,
  onSave,
  onCancel,
  onForbidden,
}: InlineMessageEditorProps) {
  const format: CodecFormat = message.bodyFormat === "v3" ? "v3" : "v2";
  const [initialContent] = useState(() =>
    richTextToTiptapDoc(message.bodyText, message.bodyFormat),
  );
  const [error, setError] = useState<string | null>(null);
  const save = useCallback(
    async (body: string): Promise<SendResult> => {
      setError(null);
      try {
        await onSave(body, format);
        return { status: "sent" };
      } catch (requestError) {
        if (requestError instanceof MessageEditError) {
          if (requestError.reason === "window_expired") setError("Janela de edição expirada.");
          else if (requestError.reason === "rate_limited")
            setError("Aguarde antes de editar novamente.");
          else if (requestError.reason === "forbidden") onForbidden();
          else setError("Mensagem não encontrada.");
        } else {
          setError("Não foi possível editar a mensagem.");
        }
        throw requestError;
      }
    },
    [format, onForbidden, onSave],
  );
  const { editor, canSend, sending, handleSend, inputError } = useChatEditor({
    placeholder: "Editar mensagem",
    disabled: false,
    mentionTarget,
    bodyFormat: format,
    initialContent,
    clearOnSend: false,
    testId: `chat-edit-input-${message.id}`,
    onSend: save,
  });

  return (
    <div
      className="chat-msg-area__inline-edit"
      onKeyDownCapture={(event) => {
        if (event.key === "Escape") onCancel();
      }}
    >
      <EditorContent editor={editor} />
      <div className="chat-msg-area__inline-edit-bar">
        <ComposerToolbar editor={editor ?? null} disabled={sending} />
        <ComposerButton aria-label="Cancelar" type="button" onClick={onCancel} disabled={sending}>
          Cancelar
        </ComposerButton>
        <ComposerButton
          type="button"
          aria-label="Salvar"
          className="chat-msg-area__inline-save"
          onClick={() => void handleSend()}
          disabled={!canSend}
        >
          Salvar
        </ComposerButton>
      </div>
      {(inputError || error) && <p role="alert">{inputError ?? error}</p>}
    </div>
  );
}
