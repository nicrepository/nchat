/**
 * Issue #1367: the modal shell the scheduling surfaces share — a portal, a
 * backdrop, role="dialog", a Tab trap, Escape and focus handed back — in the
 * modal language the rest of the app speaks (see MessagePriorityDialog).
 *
 * With an anchor and room beside it, it is a popover against that button;
 * otherwise (phones, short windows) it is a bottom sheet.
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import { placeAgainstAnchor } from "../chat/emoji/useAnchoredPicker";
import { useMediaQuery } from "../chat/useMediaQuery";

const sheetQuery = "(max-width: 1023.98px)";
const anchorGap = 8;

function trapTab(event: KeyboardEvent<HTMLDivElement>, panel: HTMLDivElement | null): void {
  const focusable = panel?.querySelectorAll<HTMLElement>(
    "input:not(:disabled), button:not(:disabled), textarea:not(:disabled), [contenteditable='true']",
  );
  if (!focusable?.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function useAnchored(
  anchorRef: RefObject<HTMLElement | null> | undefined,
  panelRef: RefObject<HTMLDivElement | null>,
  popover: boolean,
) {
  const compact = useMediaQuery(sheetQuery);
  const wanted = !compact && popover;
  // Anchored from the first frame, so the panel is measured at the width it
  // will have against the button, not at the sheet's.
  const [anchored, setAnchored] = useState(wanted);
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const anchor = anchorRef?.current;
    if (!wanted || !panel || !anchor) {
      setAnchored(false);
      return;
    }
    const box = anchor.getBoundingClientRect();
    const placed = placeAgainstAnchor(
      panel,
      box,
      panel.getBoundingClientRect(),
      box.right - panel.offsetWidth,
      anchorGap,
      anchorGap,
    );
    if (!placed) panel.removeAttribute("style");
    setAnchored(placed);
  }, [anchorRef, panelRef, wanted]);
  return anchored;
}

export interface ScheduledShellProps {
  labelledBy: string;
  onClose: () => void;
  /** The button a popover opens against; with it, desktop shows a popover instead of a sheet. */
  anchorRef?: RefObject<HTMLElement | null>;
  popover?: boolean;
  className?: string;
  testId?: string;
  children: ReactNode;
}

export function ScheduledShell({
  labelledBy,
  onClose,
  anchorRef,
  popover = false,
  className = "",
  testId,
  children,
}: ScheduledShellProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const anchored = useAnchored(anchorRef, panelRef, popover);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const first = panelRef.current?.querySelector<HTMLElement>(
      "button:not(:disabled), input:not(:disabled)",
    );
    (first ?? panelRef.current)?.focus();
    return () => previous?.focus({ preventScroll: true });
  }, []);

  // Escape closes from anywhere, and focus that loses its element (a row that
  // was just sent or deleted) comes back to the dialog instead of the page.
  useEffect(() => {
    const panel = panelRef.current;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) onClose();
    };
    const onFocusOut = () => {
      window.setTimeout(() => {
        if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
      });
    };
    document.addEventListener("keydown", onKey);
    panel?.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("keydown", onKey);
      panel?.removeEventListener("focusout", onFocusOut);
    };
  }, [onClose]);

  return createPortal(
    <div
      className={`scheduled-shell__backdrop${anchored ? " scheduled-shell__backdrop--anchored" : ""}`}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className={`chat-theme scheduled-shell${anchored ? " scheduled-shell--anchored" : ""} ${className}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        tabIndex={-1}
        data-testid={testId}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            // Handled here, and marked so the document listener does not close twice.
            event.preventDefault();
            onClose();
          } else if (event.key === "Tab") {
            trapTab(event, panelRef.current);
          }
        }}
      >
        <span className="scheduled-shell__handle" aria-hidden="true" />
        {children}
      </div>
    </div>,
    document.body,
  );
}
