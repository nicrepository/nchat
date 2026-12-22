import { Fragment, useEffect, useId, useRef, type ReactNode, type RefObject } from "react";

import type { AttachmentDownloadState } from "./attachmentDownload";
import { fileIconFor } from "./attachmentKinds";
import {
  buildSafeAttachmentDetails,
  formatAttachmentTypeLabel,
  formatAttachmentViewerTimestamp,
  formatMessageExcerpt,
  type AttachmentViewerContextMeta,
} from "./attachmentViewerMeta";
import type { ChannelAttachment } from "./chatTypes";
import { formatFileSize } from "./conversationDetailsDisplay";
import { UserAvatar } from "./UserAvatar";

interface AttachmentViewerHeaderProps {
  titleId: string;
  title: string;
  closeLabel: string;
  closeRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  attachment?: ChannelAttachment;
  context?: AttachmentViewerContextMeta;
  actions?: ReactNode;
  downloadState?: AttachmentDownloadState;
  onDownload?: () => void;
  detailsOpen: boolean;
  onToggleDetails: () => void;
  onCloseDetails: (restoreFocus?: boolean) => void;
  detailsTriggerRef: RefObject<HTMLButtonElement | null>;
}

function buildMetaItems(
  attachment: ChannelAttachment | undefined,
  context: AttachmentViewerContextMeta | undefined,
): string[] {
  const items: string[] = [];
  const senderName = context?.sender?.displayName.trim();
  if (senderName) items.push(senderName);
  const conversation = context?.conversationLabel?.trim();
  if (conversation) items.push(conversation);
  const timestamp = formatAttachmentViewerTimestamp(context?.sentAt || attachment?.createdAt);
  if (timestamp) items.push(timestamp);
  if (attachment) {
    items.push(formatAttachmentTypeLabel(attachment.filename, attachment.contentType));
    const size = formatFileSize(attachment.size);
    if (size) items.push(size);
  }
  return items;
}

function HeaderLeadingVisual({
  attachment,
  context,
}: {
  attachment?: ChannelAttachment;
  context?: AttachmentViewerContextMeta;
}) {
  const sender = context?.sender;
  if (sender?.displayName.trim()) {
    return (
      <span className="attachment-viewer__avatar" aria-hidden="true">
        <UserAvatar
          userId={sender.id ?? ""}
          workspaceId={context?.workspaceId ?? ""}
          displayName={sender.displayName}
          avatarUrl={sender.avatarUrl}
          size="sm"
          imageClassName="attachment-viewer__avatar-img"
        />
      </span>
    );
  }
  if (!attachment) return null;
  return (
    <span className="attachment-viewer__file-badge" aria-hidden="true">
      <span className="material-symbols-outlined">{fileIconFor(attachment.contentType)}</span>
    </span>
  );
}

function AttachmentViewerDetailsPopover({
  id,
  attachment,
  context,
}: {
  id: string;
  attachment: ChannelAttachment;
  context?: AttachmentViewerContextMeta;
}) {
  const rows = buildSafeAttachmentDetails(attachment, context);
  return (
    <div
      id={id}
      role="region"
      aria-label="Detalhes do arquivo"
      className="attachment-viewer__details-popover"
    >
      <p className="attachment-viewer__details-heading">Detalhes do arquivo</p>
      <dl className="attachment-viewer__details-list">
        {rows.map((row) => (
          <div key={row.label} className="attachment-viewer__details-row">
            <dt className="attachment-viewer__details-term">{row.label}</dt>
            <dd className="attachment-viewer__details-value">{row.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/**
 * Contextual header and safe actions for the unified Attachment Viewer
 * (issue #1200, epic #806).
 *
 * Displays only authorized metadata (sender, conversation, timestamp, safe
 * single-line message excerpt, file type/size). Download is offered exclusively
 * for clean attachments via the authenticated content route, and the details
 * popover exposes an allowlist of plain-text metadata without storage URLs.
 */
export default function AttachmentViewerHeader({
  titleId,
  title,
  closeLabel,
  closeRef,
  onClose,
  attachment,
  context,
  actions,
  downloadState = "idle",
  onDownload,
  detailsOpen,
  onToggleDetails,
  onCloseDetails,
  detailsTriggerRef,
}: AttachmentViewerHeaderProps) {
  const detailsPanelId = useId();
  const detailsContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!detailsOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && detailsContainerRef.current?.contains(target)) return;
      onCloseDetails(false);
    };
    document.addEventListener("mousedown", handlePointerDown, true);
    return () => document.removeEventListener("mousedown", handlePointerDown, true);
  }, [detailsOpen, onCloseDetails]);

  const displayTitle = title || "Arquivo";
  const metaItems = buildMetaItems(attachment, context);
  const excerpt = formatMessageExcerpt(context?.messageExcerpt);
  const canDownload = Boolean(attachment && attachment.status === "clean" && onDownload);
  const isDownloading = downloadState === "loading";
  const onJumpToMessage = context?.onJumpToMessage;

  function handleJumpToMessage() {
    if (!onJumpToMessage) return;
    onClose();
    onJumpToMessage();
  }

  return (
    <header className="attachment-viewer__header">
      <div className="attachment-viewer__identity">
        <HeaderLeadingVisual attachment={attachment} context={context} />
        <div className="attachment-viewer__meta-group">
          <h2 id={titleId} className="attachment-viewer__title" title={displayTitle}>
            {displayTitle}
          </h2>
          {metaItems.length > 0 && (
            <p className="attachment-viewer__meta">
              {metaItems.map((item, index) => (
                <Fragment key={`${index}-${item}`}>
                  {index > 0 && (
                    <span className="attachment-viewer__meta-sep" aria-hidden="true">
                      ·
                    </span>
                  )}
                  <span className="attachment-viewer__meta-item">{item}</span>
                </Fragment>
              ))}
            </p>
          )}
          {excerpt && (
            <p className="attachment-viewer__excerpt" title={excerpt}>
              {excerpt}
            </p>
          )}
        </div>
      </div>

      <div className="attachment-viewer__actions">
        {actions}
        {onJumpToMessage && (
          <button
            type="button"
            className="attachment-viewer__action-button"
            aria-label="Ir para mensagem"
            title="Ir para mensagem"
            onClick={handleJumpToMessage}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              forum
            </span>
            <span className="attachment-viewer__action-label">Ir para mensagem</span>
          </button>
        )}
        {canDownload && (
          <button
            type="button"
            className="attachment-viewer__action-button attachment-viewer__action-button--primary"
            aria-label={`Baixar ${attachment?.filename || "arquivo"}`}
            title="Baixar arquivo"
            disabled={isDownloading}
            onClick={onDownload}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              download
            </span>
            <span
              className={
                isDownloading
                  ? "attachment-viewer__action-label attachment-viewer__action-label--busy"
                  : "attachment-viewer__action-label"
              }
            >
              {isDownloading ? "Baixando…" : "Baixar"}
            </span>
          </button>
        )}
        {attachment && (
          <div ref={detailsContainerRef} className="attachment-viewer__details-anchor">
            <button
              ref={detailsTriggerRef}
              type="button"
              className={
                detailsOpen
                  ? "attachment-viewer__icon-button attachment-viewer__icon-button--active"
                  : "attachment-viewer__icon-button"
              }
              aria-label="Detalhes do arquivo"
              title="Detalhes do arquivo"
              aria-expanded={detailsOpen}
              aria-controls={detailsPanelId}
              onClick={onToggleDetails}
            >
              <span className="material-symbols-outlined" aria-hidden="true">
                info
              </span>
            </button>
            {detailsOpen && (
              <AttachmentViewerDetailsPopover
                id={detailsPanelId}
                attachment={attachment}
                context={context}
              />
            )}
          </div>
        )}
        <span className="attachment-viewer__divider" aria-hidden="true" />
        <button
          ref={closeRef}
          type="button"
          className="attachment-viewer__icon-button attachment-viewer__close"
          aria-label={closeLabel}
          title={closeLabel}
          onClick={onClose}
        >
          <span className="material-symbols-outlined" aria-hidden="true">
            close
          </span>
        </button>
      </div>
    </header>
  );
}
