/** Issue #1367: the composer's clock, beside Enviar, that schedules the message instead. */
import "./scheduled.css";
import { lazy, Suspense, useRef, useState } from "react";

import ComposerButton from "../chat/ComposerButton";

const ScheduleDialog = lazy(() =>
  import("./ScheduleDialog").then((m) => ({ default: m.ScheduleDialog })),
);

export interface ComposerScheduleButtonProps {
  /** Why the message cannot be scheduled as it stands, or undefined when it can. */
  disabledReason?: string;
  disabled: boolean;
  onPick: (at: Date) => void;
}

export function ComposerScheduleButton({
  disabledReason,
  disabled,
  onPick,
}: ComposerScheduleButtonProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <ComposerButton
        ref={triggerRef}
        type="button"
        className="composer-toolbar__btn chat-msg-area__schedule-btn"
        aria-label="Agendar envio"
        aria-haspopup="dialog"
        aria-expanded={open}
        hint={disabled ? undefined : (disabledReason ?? "Agendar envio")}
        disabled={disabled || Boolean(disabledReason)}
        data-testid="chat-schedule-btn"
        onClick={() => setOpen(true)}
      >
        <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 18 }}>
          schedule_send
        </span>
      </ComposerButton>
      {open && (
        <Suspense fallback={null}>
          <ScheduleDialog
            anchorRef={triggerRef}
            onClose={() => setOpen(false)}
            onPick={(at) => {
              setOpen(false);
              onPick(at);
            }}
          />
        </Suspense>
      )}
    </>
  );
}
