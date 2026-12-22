/**
 * Safe metadata/download fallback viewer hosted inside the unified
 * AttachmentViewerShell (issue #1201, epic #806).
 *
 * Used for clean attachments without an inline renderer (e.g., JSON, XML, ZIP,
 * TXT, ODP, or unsupported binary formats). Renders plain-text metadata only —
 * zero fetches on mount, no storage URLs, no active content execution.
 */

import { useAttachmentDownload } from "./attachmentDownload";
import { fileIconFor } from "./attachmentKinds";
import AttachmentViewerShell from "./AttachmentViewerShell";
import {
  formatAttachmentTypeLabel,
  type AttachmentViewerContextMeta,
} from "./attachmentViewerMeta";
import type { ChannelAttachment } from "./chatTypes";
import { formatFileSize } from "./conversationDetailsDisplay";
import "./AttachmentFallbackViewer.css";

interface AttachmentFallbackViewerProps {
  attachment: ChannelAttachment;
  context?: AttachmentViewerContextMeta;
  onClose: () => void;
}

function formatFallbackMeta(attachment: ChannelAttachment): string {
  const parts = [formatAttachmentTypeLabel(attachment.filename, attachment.contentType)];
  const size = formatFileSize(attachment.size);
  if (size) parts.push(size);
  return parts.join(" · ");
}

export default function AttachmentFallbackViewer({
  attachment,
  context,
  onClose,
}: AttachmentFallbackViewerProps) {
  const { state: downloadState, download } = useAttachmentDownload(attachment);
  const canDownload = attachment.status === "clean";
  const isDownloading = downloadState === "loading";

  return (
    <AttachmentViewerShell
      titleId={`attachment-fallback-title-${attachment.id}`}
      title={attachment.filename}
      closeLabel="Fechar visualização"
      attachment={attachment}
      context={context}
      onClose={onClose}
    >
      <div className="attachment-fallback">
        <span className="attachment-fallback__badge" aria-hidden="true">
          <span className="material-symbols-outlined">{fileIconFor(attachment.contentType)}</span>
        </span>
        <p className="attachment-fallback__title">
          Não é possível visualizar este formato no NChat.
        </p>
        <p className="attachment-fallback__meta">{formatFallbackMeta(attachment)}</p>
        {canDownload && (
          <button
            type="button"
            className="attachment-fallback__download"
            disabled={isDownloading}
            onClick={() => void download()}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              download
            </span>
            {isDownloading ? "Baixando…" : "Baixar arquivo"}
          </button>
        )}
        {canDownload && downloadState === "failed" && (
          <p className="attachment-fallback__error" role="alert">
            Não foi possível baixar o arquivo.
          </p>
        )}
      </div>
    </AttachmentViewerShell>
  );
}
