/** Issue #1367: "Agendar envio", opened from the composer's clock button. */
import { useId, useState, type RefObject } from "react";

import { SchedulePicker } from "./SchedulePicker";
import { ScheduledShell } from "./ScheduledShell";

export interface ScheduleDialogProps {
  anchorRef: RefObject<HTMLElement | null>;
  onPick: (at: Date) => void;
  onClose: () => void;
}

export function ScheduleDialog({ anchorRef, onPick, onClose }: ScheduleDialogProps) {
  const titleId = useId();
  // One clock for the whole open dialog: the presets do not shift under the pointer.
  const [now] = useState(() => new Date());
  return (
    <ScheduledShell
      labelledBy={titleId}
      onClose={onClose}
      anchorRef={anchorRef}
      popover
      className="schedule-dialog"
      testId="schedule-dialog"
    >
      <h2 id={titleId} className="scheduled-shell__title">
        Agendar envio
      </h2>
      <SchedulePicker now={now} confirmLabel="Agendar" onPick={onPick} onCancel={onClose} />
    </ScheduledShell>
  );
}
