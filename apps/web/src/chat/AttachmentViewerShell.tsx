import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { useAttachmentDownload } from "./attachmentDownload";
import AttachmentViewerHeader from "./AttachmentViewerHeader";
import type { AttachmentViewerContextMeta } from "./attachmentViewerMeta";
import type { ChannelAttachment } from "./chatTypes";
import "./AttachmentViewerShell.css";

const EMPTY_ATTACHMENT: ChannelAttachment = {
  id: "",
  filename: "",
  contentType: "",
  size: 0,
  status: "pending_scan",
  previewStatus: "pending",
  createdAt: "",
};

interface AttachmentViewerShellProps {
  titleId: string;
  title: string;
  closeLabel: string;
  onClose: () => void;
  attachment?: ChannelAttachment;
  context?: AttachmentViewerContextMeta;
  actions?: ReactNode;
  alert?: ReactNode;
  toolbar?: ReactNode;
  loading?: boolean;
  loadingLabel?: string;
  error?: string | null;
  onRetry?: () => void;
  children?: ReactNode;
}

function cycleDialogFocus(dialog: HTMLElement | null, shiftKey: boolean): boolean {
  const controls = dialog?.querySelectorAll<HTMLElement>(
    'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
  );
  if (!controls?.length) return false;
  const first = controls[0];
  const last = controls[controls.length - 1];
  if (shiftKey && document.activeElement === first) {
    last.focus();
    return true;
  }
  if (!shiftKey && document.activeElement === last) {
    first.focus();
    return true;
  }
  return false;
}

/**
 * Unified fullscreen modal shell for all attachment previews (issues #1199,
 * #1200).
 *
 * Hosted via AttachmentViewerHost above the virtualized message timeline so
 * scrolling never unmounts an open viewer. Owns portal mounting, body scroll
 * lock, contextual header with safe actions, Escape/backdrop dismissal, and
 * accessible Tab focus trapping.
 */
export default function AttachmentViewerShell({
  titleId,
  title,
  closeLabel,
  onClose,
  attachment,
  context,
  actions,
  alert,
  toolbar,
  loading = false,
  loadingLabel = "Carregando visualização…",
  error = null,
  onRetry,
  children,
}: AttachmentViewerShellProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const detailsTriggerRef = useRef<HTMLButtonElement>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);

  const { state: downloadState, download } = useAttachmentDownload(attachment ?? EMPTY_ATTACHMENT);
  const canDownload = Boolean(attachment && attachment.status === "clean");

  const closeDetails = useCallback((restoreFocus = false) => {
    setDetailsOpen(false);
    if (restoreFocus) {
      detailsTriggerRef.current?.focus();
    }
  }, []);

  useEffect(() => {
    closeRef.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  useEffect(() => {
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (detailsOpen) {
        closeDetails(true);
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", handleWindowKeyDown);
    return () => window.removeEventListener("keydown", handleWindowKeyDown);
  }, [closeDetails, detailsOpen, onClose]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Tab" && cycleDialogFocus(dialogRef.current, event.shiftKey)) {
      event.preventDefault();
    }
  }

  const downloadAlert =
    canDownload && downloadState === "failed" ? (
      <p className="attachment-viewer__download-error" role="alert">
        Não foi possível baixar o arquivo.
      </p>
    ) : null;
  const hasAlert = Boolean(alert || downloadAlert);

  return createPortal(
    <div className="attachment-viewer__backdrop" onMouseDown={onClose}>
      <div
        ref={dialogRef}
        className="attachment-viewer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={handleKeyDown}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <AttachmentViewerHeader
          titleId={titleId}
          title={title}
          closeLabel={closeLabel}
          closeRef={closeRef}
          onClose={onClose}
          attachment={attachment}
          context={context}
          actions={actions}
          downloadState={downloadState}
          onDownload={canDownload ? () => void download() : undefined}
          detailsOpen={detailsOpen}
          onToggleDetails={() => setDetailsOpen((open) => !open)}
          onCloseDetails={closeDetails}
          detailsTriggerRef={detailsTriggerRef}
        />
        {hasAlert && (
          <div className="attachment-viewer__alert">
            {downloadAlert}
            {alert}
          </div>
        )}
        {toolbar && <div className="attachment-viewer__toolbar">{toolbar}</div>}
        <div className="attachment-viewer__stage">
          {loading ? (
            <div className="attachment-viewer__state" aria-live="polite" aria-busy="true">
              <span
                className="attachment-viewer__spinner"
                role="progressbar"
                aria-label={loadingLabel}
              />
              <p className="attachment-viewer__state-text">{loadingLabel}</p>
            </div>
          ) : error ? (
            <div className="attachment-viewer__state" role="alert">
              <span
                className="material-symbols-outlined attachment-viewer__state-icon"
                aria-hidden="true"
              >
                error_outline
              </span>
              <p className="attachment-viewer__state-text">{error}</p>
              {onRetry && (
                <button type="button" className="attachment-viewer__retry-button" onClick={onRetry}>
                  Tentar novamente
                </button>
              )}
            </div>
          ) : (
            children
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
