import { useMemo, useRef, type ReactNode } from "react";

import ComposerButton from "../chat/ComposerButton";
import { SheetContext, useComposerSheet } from "./composerSheetContext";

/** A control's words, which only the sheet has room for. */
export function SheetLabel({ children, value }: { children: string; value?: string }) {
  if (!useComposerSheet()) return null;
  return (
    <>
      <span className="composer-sheet__label" aria-hidden="true">
        {children}
      </span>
      {value && (
        <span className="composer-sheet__value" aria-hidden="true">
          {value}
        </span>
      )}
    </>
  );
}

/** What a group of the sheet's controls is for. */
export function SheetTitle({ children }: { children: string }) {
  return useComposerSheet() && <p className="composer-sheet__title">{children}</p>;
}

/**
 * "Mais opções da mensagem" (issue #1390): on a phone, everything but the text,
 * the emoji and Enviar moves here. The controls are the toolbar's own.
 *
 * A native modal <dialog>: the focus trap, Escape and the system's Back are the
 * browser's. Its content stays mounted while closed, because the file field in
 * it is also what a drop and "Adicionar" use.
 */
export function ComposerSheet({
  disabled,
  label = "Mais opções da mensagem",
  icon = "add",
  anchored = false,
  children,
}: {
  disabled: boolean;
  label?: string;
  icon?: string;
  /** Opens over its own button, where there is room for it: a tablet (issue #1391). */
  anchored?: boolean;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const api = useMemo(
    () => ({
      leave: () => {
        dialogRef.current?.close();
        // Said out loud: a tap in Safari focuses no button for close() to go back to.
        openerRef.current?.focus();
      },
      openerRef,
    }),
    [],
  );
  function open() {
    const dialog = dialogRef.current;
    const button = openerRef.current?.getBoundingClientRect();
    if (!dialog || !button) return;
    if (anchored) {
      dialog.style.left = `${button.left}px`;
      dialog.style.bottom = `${window.innerHeight - button.top + 8}px`;
    }
    dialog.showModal();
  }
  return (
    <SheetContext value={api}>
      <ComposerButton
        ref={openerRef}
        type="button"
        className="composer-toolbar__btn composer-sheet__opener"
        aria-label={label}
        aria-haspopup="dialog"
        disabled={disabled}
        data-testid="chat-composer-more-btn"
        onClick={open}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          {icon}
        </span>
      </ComposerButton>
      {/* A tap on the backdrop is a tap on the dialog itself: its content covers the rest. */}
      <dialog
        ref={dialogRef}
        className={`composer-sheet${anchored ? " composer-sheet--anchored" : ""}`}
        aria-label={label}
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
      >
        <div className="composer-sheet__body">{children}</div>
      </dialog>
    </SheetContext>
  );
}
