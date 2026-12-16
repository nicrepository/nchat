import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import { createPortal } from "react-dom";

import "./AttachmentViewerShell.css";

interface AttachmentViewerShellProps {
  titleId: string;
  title: string;
  closeLabel: string;
  onClose: () => void;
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
 * Unified fullscreen modal shell for all attachment previews (issue #1199).
 *
 * Hosted via AttachmentViewerHost above the virtualized message timeline so
 * scrolling never unmounts an open viewer. Owns portal mounting, body scroll
 * lock, Escape/backdrop dismissal, and accessible Tab focus trapping.
 */
export default function AttachmentViewerShell({
  titleId,
  title,
  closeLabel,
  onClose,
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
      onClose();
    };
    window.addEventListener("keydown", handleWindowKeyDown);
    return () => window.removeEventListener("keydown", handleWindowKeyDown);
  }, [onClose]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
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
        <header className="attachment-viewer__header">
          <h2 id={titleId} className="attachment-viewer__title">
            {title}
          </h2>
          <div className="attachment-viewer__actions">
            {actions}
            <button
              ref={closeRef}
              type="button"
              className="attachment-viewer__icon-button attachment-viewer__close"
              aria-label={closeLabel}
              onClick={onClose}
            >
              <span className="material-symbols-outlined" aria-hidden="true">
                close
              </span>
            </button>
          </div>
        </header>
        {alert && <div className="attachment-viewer__alert">{alert}</div>}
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
