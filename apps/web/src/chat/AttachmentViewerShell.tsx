import {
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { resolveViewerStep } from "../commands/shortcutManager";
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
  onNavigate?: (step: -1 | 1) => void;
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
  onNavigate,
  children,
}: AttachmentViewerShellProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const detailsTriggerRef = useRef<HTMLButtonElement>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);

  const closeDetails = useCallback((restoreFocus = false) => {
    setDetailsOpen(false);
    if (restoreFocus) {
      detailsTriggerRef.current?.focus();
    }
  }, []);

  useEffect(() => {
    // Switching files can remove the focused zoom control or disable an arrow.
    if (!dialogRef.current?.contains(document.activeElement)) closeRef.current?.focus();
  }, [attachment?.id]);

  useEffect(() => {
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
    if (onNavigate && !detailsOpen) {
      const step = resolveViewerStep(event.nativeEvent);
      if (step !== null) {
        event.preventDefault();
        event.stopPropagation();
        onNavigate(step);
        return;
      }
    }
    if (event.key === "Tab" && cycleDialogFocus(dialogRef.current, event.shiftKey)) {
      event.preventDefault();
    }
  }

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
        <ViewerFileHeader
          key={attachment?.id}
          alert={alert}
          titleId={titleId}
          title={title}
          closeLabel={closeLabel}
          closeRef={closeRef}
          onClose={onClose}
          attachment={attachment}
          context={context}
          actions={actions}
          detailsOpen={detailsOpen}
          onToggleDetails={() => setDetailsOpen((open) => !open)}
          onCloseDetails={closeDetails}
          detailsTriggerRef={detailsTriggerRef}
        />
        {toolbar && <div className="attachment-viewer__toolbar">{toolbar}</div>}
        <div className="attachment-viewer__stage">
          <AttachmentViewerContent
            loading={loading}
            loadingLabel={loadingLabel}
            error={error}
            onRetry={onRetry}
          >
            {children}
          </AttachmentViewerContent>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function AttachmentViewerContent({
  loading,
  loadingLabel,
  error,
  onRetry,
  children,
}: Pick<
  AttachmentViewerShellProps,
  "loading" | "loadingLabel" | "error" | "onRetry" | "children"
>) {
  return loading ? (
    <div className="attachment-viewer__state" aria-live="polite" aria-busy="true">
      <span className="attachment-viewer__spinner" role="progressbar" aria-label={loadingLabel} />
      <p className="attachment-viewer__state-text">{loadingLabel}</p>
    </div>
  ) : error ? (
    <div className="attachment-viewer__state" role="alert">
      <span className="material-symbols-outlined attachment-viewer__state-icon" aria-hidden="true">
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
  );
}

// Keyed by file so a previous download cannot disable or report errors on the next one.
function ViewerFileHeader({
  alert,
  ...header
}: ComponentProps<typeof AttachmentViewerHeader> & { alert?: ReactNode }) {
  const { attachment } = header;
  const { state: downloadState, download } = useAttachmentDownload(attachment ?? EMPTY_ATTACHMENT);
  const canDownload = Boolean(attachment && attachment.status === "clean");

  const downloadAlert =
    canDownload && downloadState === "failed" ? (
      <p className="attachment-viewer__download-error" role="alert">
        Não foi possível baixar o arquivo.
      </p>
    ) : null;
  const hasAlert = Boolean(alert || downloadAlert);

  return (
    <>
      <AttachmentViewerHeader
        {...header}
        downloadState={downloadState}
        onDownload={canDownload ? () => void download() : undefined}
      />
      {hasAlert && (
        <div className="attachment-viewer__alert">
          {downloadAlert}
          {alert}
        </div>
      )}
    </>
  );
}
