import { sendErrorMessage } from "../chat/messages/composerReducer";
import { canSendAgain } from "../chat/messages/unsentMessage";
import RichTextRenderer from "../chat/RichTextRenderer";
import type { FailedSend } from "../chat/useFailedSends";
import { ApiRequestError } from "../lib/api";
import type { FailedMessagesControl } from "./useFailedMessages";
import "./failedMessages.css";

/** Why it did not go out, in the reader's language and never as the server wrote it. */
function reasonOf(error: unknown): string {
  if (!(error instanceof ApiRequestError)) return "Não foi possível enviar.";
  if (error.status === 0) return "Sem conexão com o servidor.";
  if (error.status === 403 || error.status === 404) {
    return "Você não pode enviar mensagens nesta conversa.";
  }
  const known = sendErrorMessage(error);
  if (known !== error.message) return known;
  return canSendAgain(error)
    ? "O servidor não confirmou o recebimento."
    : "O servidor não aceitou esta mensagem.";
}

/** With more of them than fit, the one that just failed is the one to see. */
const reveal = (item: HTMLLIElement | null) => item?.scrollIntoView?.({ block: "nearest" });

function FailedMessage({
  failed,
  bodyFormat,
  control,
}: {
  failed: FailedSend;
  bodyFormat: "v2" | "v3";
  control: FailedMessagesControl;
}) {
  const { message, draft, error, retrying } = failed;
  return (
    <li ref={reveal} className="failed-message" data-testid="failed-message" aria-busy={retrying}>
      <div className="failed-message__bubble">
        {message.body && <RichTextRenderer text={message.body} bodyFormat={bodyFormat} />}
        {draft.attachments.map((item) => (
          <span key={item.localId} className="failed-message__file">
            <span className="material-symbols-outlined" aria-hidden="true">
              attach_file
            </span>
            {item.file.name}
          </span>
        ))}
      </div>
      <p className="failed-message__state" role={retrying ? "status" : "alert"}>
        <span className="material-symbols-outlined" aria-hidden="true">
          {retrying ? "schedule_send" : "error"}
        </span>
        {retrying ? (
          "Enviando de novo…"
        ) : (
          <span>
            <strong>Não enviada.</strong> {reasonOf(error)}
          </span>
        )}
      </p>
      <div className="failed-message__actions">
        {canSendAgain(error) && (
          <button type="button" disabled={retrying} onClick={() => void control.onRetry(failed)}>
            Tentar novamente
          </button>
        )}
        <button type="button" disabled={retrying} onClick={() => control.onEdit(failed)}>
          Editar
        </button>
        <button type="button" disabled={retrying} onClick={() => control.onDelete(failed)}>
          Excluir
        </button>
      </div>
    </li>
  );
}

/** The messages that did not go out, at the end of the conversation (issue #1397). */
export function FailedMessages({
  control,
  bodyFormat,
}: {
  control: FailedMessagesControl;
  bodyFormat: "v2" | "v3";
}) {
  if (control.items.length === 0) return null;
  return (
    <ul className="failed-messages" aria-label="Mensagens não enviadas">
      {control.items.map((failed) => (
        <FailedMessage
          key={failed.message.key}
          failed={failed}
          bodyFormat={bodyFormat}
          control={control}
        />
      ))}
    </ul>
  );
}
