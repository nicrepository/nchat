import type { ReactNode } from "react";

import { isImagePreviewableDocument } from "../chat/attachmentDocumentRules";
import ComposerButton from "../chat/ComposerButton";
import { formatFileSize } from "../chat/conversationDetailsDisplay";
import { uploadPercent, uploadStateLabel } from "../chat/uploadDisplay";
import type { AttachmentUploadItem, AttachmentUploadState } from "../chat/useAttachmentUpload";
import { DraftDocumentPreview } from "./DraftDocumentPreview";
import { LocalImagePreview } from "./LocalImagePreview";

type Status = AttachmentUploadItem["status"];

const statusIcons: Record<Status, string> = {
  queued: "schedule",
  uploading: "arrow_upward",
  success: "check_circle",
  failed: "error",
};

const statusCounts: [Status, (count: number) => string][] = [
  ["success", (count) => `${count} ${count === 1 ? "pronto" : "prontos"}`],
  ["uploading", (count) => `${count} enviando`],
  ["queued", (count) => `${count} na fila`],
  ["failed", (count) => `${count} com erro`],
];

function summary(items: readonly AttachmentUploadItem[]): string {
  return statusCounts
    .map(
      ([status, label]) => [items.filter((item) => item.status === status).length, label] as const,
    )
    .filter(([count]) => count > 0)
    .map(([count, label]) => label(count))
    .join(", ");
}

const Icon = ({ name }: { name: string }) => (
  <span className="material-symbols-outlined" aria-hidden="true">
    {name}
  </span>
);

function FileCard({
  item,
  upload,
  alone,
}: {
  item: AttachmentUploadItem;
  upload: AttachmentUploadState;
  alone: boolean;
}) {
  const { file, status, progress, localId, attachment } = item;
  const picture = <LocalImagePreview file={file} />;
  return (
    <li
      className={`composer-file composer-file--${status}`}
      data-testid={status === "success" ? "chat-composer-pending-attachment" : undefined}
    >
      {attachment && isImagePreviewableDocument(attachment) ? (
        <DraftDocumentPreview key={attachment.id} attachment={attachment} fallback={picture} />
      ) : (
        picture
      )}
      <span className="composer-file__size">{formatFileSize(file.size)}</span>
      {status === "uploading" && progress && (
        <progress
          className="composer-file__progress"
          data-testid="chat-composer-upload-progress"
          aria-label={alone ? "Progresso do envio" : `Progresso do envio de ${file.name}`}
          value={progress.loaded}
          max={progress.total}
        />
      )}
      <span className="composer-file__name" title={file.name}>
        {file.name}
      </span>
      <span className="composer-file__state">
        <Icon name={statusIcons[status]} />
        <span>{uploadStateLabel(item)}</span>
      </span>
      {status === "failed" && (
        <ComposerButton
          type="button"
          aria-label="Tentar novamente"
          className="composer-file__retry"
          onClick={() => upload.retry(localId)}
        >
          <Icon name="refresh" />
          Tentar novamente
        </ComposerButton>
      )}
      <ComposerButton
        type="button"
        className="composer-file__remove"
        aria-label={alone ? "Remover anexo" : `Remover anexo ${file.name}`}
        data-testid="chat-composer-remove-attachment"
        onClick={() => upload.remove(localId)}
      >
        <Icon name="close" />
      </ComposerButton>
    </li>
  );
}

function FilesHeader({ upload }: { upload: AttachmentUploadState }) {
  const { items, aggregateProgress: total } = upload;
  if (items.length === 0) return null;
  return (
    <p className="composer-files__header">
      <strong>
        {items.length === 1 ? "1 arquivo anexado" : `${items.length} arquivos anexados`}
      </strong>
      <span>{summary(items)}</span>
      {total && items.length > 1 && <span>{uploadPercent(total)}% no total</span>}
    </p>
  );
}

/**
 * The files of the message being written (issue #1385): each with its picture,
 * what is happening to it, and what can be done about it.
 */
export function ComposerFiles({
  upload,
  dragActive,
  onAdd,
}: {
  upload: AttachmentUploadState;
  dragActive: boolean;
  /** Absent when no other file fits in this message. */
  onAdd?: () => void;
}) {
  const { items, notice } = upload;
  if (items.length === 0 && !dragActive && !notice) return null;
  const say = (text: ReactNode) => <p className="composer-files__notice">{text}</p>;
  return (
    <div
      className="composer-files"
      data-testid="chat-composer-upload-status"
      role={upload.status === "failed" ? "alert" : "status"}
    >
      <FilesHeader upload={upload} />
      {dragActive && say("Solte os arquivos aqui.")}
      {notice && say(notice)}
      {items.length > 0 && (
        <ul className="composer-files__list">
          {items.map((item) => (
            <FileCard key={item.localId} item={item} upload={upload} alone={items.length === 1} />
          ))}
          {onAdd && (
            <li>
              <button type="button" className="composer-files__add" onClick={onAdd}>
                <Icon name="add" />
                Adicionar
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
