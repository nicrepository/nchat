/** Issue #1395: what a scheduled message takes with it, and how to take it off. */
import { fileIconFor } from "../chat/attachmentKinds";
import { resolveAttachmentFormatBadge } from "../chat/attachmentCardModel";
import AttachmentThumbnail from "../chat/AttachmentThumbnail";
import type { ChannelAttachment, MessageReference } from "../chat/chatTypes";
import { formatFileSize } from "../chat/conversationDetailsDisplay";
import RichTextRenderer from "../chat/RichTextRenderer";
import type { ScheduledMessage } from "./scheduledApi";

const Icon = ({ name }: { name: string }) => (
  <span className="material-symbols-outlined" aria-hidden="true">
    {name}
  </span>
);

function RemoveButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="scheduled-extra__remove" aria-label={label} onClick={onClick}>
      <Icon name="close" />
    </button>
  );
}

function ScheduledReference({
  kind,
  reference,
  onRemove,
}: {
  kind: "reply" | "quote";
  reference: MessageReference;
  onRemove?: () => void;
}) {
  const reply = kind === "reply";
  return (
    <div className="scheduled-extra scheduled-extra--reference" data-testid={`scheduled-${kind}`}>
      <Icon name={reply ? "reply" : "format_quote"} />
      <div className="scheduled-extra__text">
        {reference.available ? (
          <>
            <strong>
              {reply ? "Resposta a" : "Citação de"} {reference.authorDisplayName || "alguém"}
            </strong>
            <div className="scheduled-extra__excerpt">
              <RichTextRenderer text={reference.bodyText} bodyFormat={reference.bodyFormat} />
            </div>
          </>
        ) : (
          <strong>
            {reply ? "A mensagem respondida" : "A mensagem citada"} não está mais disponível
          </strong>
        )}
      </div>
      {onRemove && (
        <RemoveButton label={reply ? "Tirar resposta" : "Tirar citação"} onClick={onRemove} />
      )}
    </div>
  );
}

function ScheduledFile({ file, onRemove }: { file: ChannelAttachment; onRemove?: () => void }) {
  return (
    <li className="scheduled-extra" data-testid="scheduled-file">
      <span className="scheduled-extra__picture">
        <AttachmentThumbnail
          attachment={file}
          fallback={<Icon name={fileIconFor(file.contentType)} />}
        />
      </span>
      <div className="scheduled-extra__text">
        <strong title={file.filename}>{file.filename}</strong>
        <span>
          {resolveAttachmentFormatBadge(file)}, {formatFileSize(file.size)}
        </span>
      </div>
      {onRemove && <RemoveButton label={`Tirar ${file.filename}`} onClick={onRemove} />}
    </li>
  );
}

function MissingFiles({ count, onRemove }: { count: number; onRemove?: () => void }) {
  const label =
    count === 1
      ? "1 arquivo não está mais disponível"
      : `${count} arquivos não estão mais disponíveis`;
  return (
    <li className="scheduled-extra scheduled-extra--missing">
      <span className="scheduled-extra__picture">
        <Icon name="broken_image" />
      </span>
      <div className="scheduled-extra__text">
        <strong>{label}</strong>
      </div>
      {onRemove && <RemoveButton label="Tirar o que não existe mais" onClick={onRemove} />}
    </li>
  );
}

export interface ScheduledExtrasProps {
  item: ScheduledMessage;
  /** Absent while nothing may be taken off. */
  onRemoveReference?: () => void;
  onRemoveFiles?: (ids: string[]) => void;
}

export function ScheduledExtras({ item, onRemoveReference, onRemoveFiles }: ScheduledExtrasProps) {
  const ids = item.attachmentIds ?? [];
  const files = (item.attachments ?? []).filter((file) => ids.includes(file.id));
  const missing = ids.filter((id) => !files.some((file) => file.id === id));
  // The last thing a message has is not taken off it: that is deleting it.
  const removes = (gone: string[]) =>
    onRemoveFiles && (item.bodyText || ids.length > gone.length)
      ? () => onRemoveFiles(gone)
      : undefined;
  return (
    <>
      {item.parent && (
        <ScheduledReference kind="reply" reference={item.parent} onRemove={onRemoveReference} />
      )}
      {item.reference && (
        <ScheduledReference kind="quote" reference={item.reference} onRemove={onRemoveReference} />
      )}
      {ids.length > 0 && (
        <ul className="scheduled-item__files" aria-label="Anexos">
          {files.map((file) => (
            <ScheduledFile key={file.id} file={file} onRemove={removes([file.id])} />
          ))}
          {missing.length > 0 && (
            <MissingFiles count={missing.length} onRemove={removes(missing)} />
          )}
        </ul>
      )}
    </>
  );
}

/** What it asks of who receives it. Words and a drawing, never colour alone. */
export function ScheduledAttention({ item }: { item: ScheduledMessage }) {
  return (
    <>
      {item.acknowledgementRequired && (
        <span className="scheduled-item__asks">
          <Icon name="done_all" />
          Pede confirmação
        </span>
      )}
      {item.persistentNotifications && (
        <span className="scheduled-item__asks">
          <Icon name="notifications_active" />
          Com lembretes
        </span>
      )}
    </>
  );
}
