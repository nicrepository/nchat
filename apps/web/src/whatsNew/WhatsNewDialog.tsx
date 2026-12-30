/**
 * The What's New dialog (issue #1362): one edition, one item per step.
 *
 * The shell follows the app's other dialogs — portal, role="dialog",
 * aria-modal, Escape, a focus trap and focus returned where it was — and adds
 * what a short tour needs: a segmented progress the person can jump with,
 * Anterior/Próximo, arrow keys, and a swipe on the picture. Nothing advances
 * on its own.
 */
import { type KeyboardEvent, type PointerEvent, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import "./WhatsNewDialog.css";
import "../redesign/whatsNew.css";
import { LATEST_EDITION, type WhatsNewEdition } from "./editions";
import { WhatsNewMediaStage } from "./WhatsNewMediaStage";

const SWIPE_PX = 48;
const FOCUSABLE = 'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

function trapTab(event: KeyboardEvent<HTMLElement>, dialog: HTMLElement | null) {
  const focusable = dialog ? Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)) : [];
  if (focusable.length === 0) return;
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

/** Gives focus back to whatever had it before the dialog opened. */
function useRestoreFocus() {
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => previous?.focus();
  }, []);
}

interface Props {
  onClose: () => void;
  edition?: WhatsNewEdition;
}

export default function WhatsNewDialog({ onClose, edition = LATEST_EDITION }: Props) {
  const [index, setIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const swipeFrom = useRef<number | null>(null);
  const titleId = useId();
  const bodyId = useId();
  useRestoreFocus();

  const items = edition.items;
  const item = items[index];
  const last = index === items.length - 1;
  const go = (next: number) => setIndex(Math.min(Math.max(next, 0), items.length - 1));

  // Opening focuses the dialog itself: its title is what is announced, and no
  // button is pressed by a stray Enter. A step only moves focus when the
  // focused control is gone (Anterior disappears on the first item).
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);
  useEffect(() => {
    if (!dialogRef.current?.contains(document.activeElement)) primaryRef.current?.focus();
  }, [index]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") onClose();
    else if (event.key === "ArrowRight") go(index + 1);
    else if (event.key === "ArrowLeft") go(index - 1);
    else if (event.key === "Tab") trapTab(event, dialogRef.current);
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const from = swipeFrom.current;
    swipeFrom.current = null;
    if (from === null || Math.abs(event.clientX - from) < SWIPE_PX) return;
    go(event.clientX < from ? index + 1 : index - 1);
  };

  return createPortal(
    <div className="whats-new__backdrop" onClick={onClose} data-testid="whats-new-backdrop">
      <div
        ref={dialogRef}
        className="whats-new"
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        onKeyDown={onKeyDown}
        onClick={(event) => event.stopPropagation()}
        data-testid="whats-new-dialog"
      >
        <div
          className="whats-new__stage"
          onPointerDown={(event) => (swipeFrom.current = event.clientX)}
          onPointerUp={onPointerUp}
          onPointerCancel={() => (swipeFrom.current = null)}
        >
          <span className="whats-new__handle" aria-hidden="true" />
          {item.media && <WhatsNewMediaStage key={index} media={item.media} />}
          <button
            type="button"
            className="whats-new__close"
            onClick={onClose}
            aria-label="Fechar novidades"
            data-testid="whats-new-close"
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              close
            </span>
          </button>
        </div>

        <div className="whats-new__content" key={index}>
          <p className="whats-new__edition">Novidades da versão {edition.version}</p>
          <h2 id={titleId} className="whats-new__title">
            {item.title}
          </h2>
          <p id={bodyId} className="whats-new__body">
            {item.body}
          </p>
        </div>

        <div className="whats-new__footer">
          <ol className="whats-new__progress" aria-label="Novidades">
            {items.map((entry, position) => (
              <li key={entry.title}>
                <button
                  type="button"
                  className="whats-new__segment"
                  aria-label={`Novidade ${position + 1} de ${items.length}: ${entry.title}`}
                  aria-current={position === index ? "step" : undefined}
                  data-seen={position <= index ? "" : undefined}
                  onClick={() => go(position)}
                />
              </li>
            ))}
          </ol>
          <div className="whats-new__actions">
            {index > 0 && (
              <button type="button" className="whats-new__secondary" onClick={() => go(index - 1)}>
                Anterior
              </button>
            )}
            <button
              ref={primaryRef}
              type="button"
              className="whats-new__primary"
              onClick={last ? onClose : () => go(index + 1)}
              data-testid="whats-new-primary"
            >
              {last ? "Entendi" : "Próximo"}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
