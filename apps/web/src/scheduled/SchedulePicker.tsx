/**
 * Issue #1367: choosing when a message goes out. One click for the common
 * times; a date and a time for anything else, with the result read back in
 * words before it is confirmed.
 */
import { useId, useMemo, useState } from "react";

import {
  MAX_AHEAD_MS,
  capitalize,
  formatSendAt,
  fromInputs,
  scheduleTimeProblem,
  schedulePresets,
  timeZoneLabel,
  toDateInput,
  toTimeInput,
} from "./scheduleTimes";

const shortDate = new Intl.DateTimeFormat("pt-BR", {
  weekday: "short",
  day: "numeric",
  month: "short",
});
const longDate = new Intl.DateTimeFormat("pt-BR", {
  weekday: "long",
  day: "numeric",
  month: "long",
});

export interface SchedulePickerProps {
  /** The clock the picker reasons with; the caller's, so tests can fix it. */
  now: Date;
  /** Seeds the custom fields (a reschedule starts from the current time). */
  initial?: Date;
  confirmLabel: string;
  busy?: boolean;
  onPick: (at: Date) => void;
  onCancel: () => void;
}

/** The line under the fields: the time in words, or what is wrong once confirmed. */
function statusText(
  chosen: Date | null,
  problem: string | null,
  touched: boolean,
  now: Date,
): string {
  if (chosen && !problem) return `Será enviada ${formatSendAt(chosen, now)}.`;
  return touched && problem ? problem : "";
}

function defaultCustom(now: Date, initial?: Date): Date {
  if (initial && initial.getTime() > now.getTime()) return initial;
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return tomorrow;
}

export function SchedulePicker({
  now,
  initial,
  confirmLabel,
  busy = false,
  onPick,
  onCancel,
}: SchedulePickerProps) {
  const presets = useMemo(() => schedulePresets(now), [now]);
  const seed = useMemo(() => defaultCustom(now, initial), [now, initial]);
  const [date, setDate] = useState(() => toDateInput(seed));
  const [time, setTime] = useState(() => toTimeInput(seed));
  const [touched, setTouched] = useState(false);
  const chosen = fromInputs(date, time);
  const problem = scheduleTimeProblem(chosen, now);
  const ids = { date: useId(), time: useId(), status: useId() };
  const maxDate = toDateInput(new Date(now.getTime() + MAX_AHEAD_MS));

  return (
    <div className="schedule-picker">
      <ul className="schedule-picker__presets" aria-label="Horários sugeridos">
        {presets.map((preset) => (
          <li key={preset.id}>
            <button
              type="button"
              className="schedule-picker__preset"
              disabled={busy}
              data-testid={`schedule-preset-${preset.id}`}
              aria-label={`${preset.day}, ${longDate.format(preset.at)}, às ${preset.time}`}
              onClick={() => onPick(preset.at)}
            >
              <span className="schedule-picker__day">
                {preset.day}
                <span className="schedule-picker__date">{shortDate.format(preset.at)}</span>
              </span>
              <span className="schedule-picker__time">{preset.time}</span>
            </button>
          </li>
        ))}
      </ul>

      <form
        className="schedule-picker__custom"
        onSubmit={(event) => {
          event.preventDefault();
          setTouched(true);
          if (chosen && !problem) onPick(chosen);
        }}
      >
        <p className="schedule-picker__legend">Outro horário</p>
        <div className="schedule-picker__fields">
          <label className="schedule-picker__field" htmlFor={ids.date}>
            <span>Data</span>
            <input
              id={ids.date}
              type="date"
              value={date}
              min={toDateInput(now)}
              max={maxDate}
              required
              aria-describedby={ids.status}
              data-testid="schedule-custom-date"
              onChange={(event) => setDate(event.target.value)}
            />
          </label>
          <label className="schedule-picker__field" htmlFor={ids.time}>
            <span>Hora</span>
            <input
              id={ids.time}
              type="time"
              value={time}
              step={60}
              required
              aria-describedby={ids.status}
              data-testid="schedule-custom-time"
              onChange={(event) => setTime(event.target.value)}
            />
          </label>
        </div>
        <p
          id={ids.status}
          className={`schedule-picker__status${problem && touched ? " schedule-picker__status--problem" : ""}`}
          role={problem && touched ? "alert" : undefined}
          aria-live="polite"
        >
          {statusText(chosen, problem, touched, now)}
        </p>
        <p className="schedule-picker__zone">{capitalize(timeZoneLabel(now))}</p>
        <div className="schedule-picker__actions">
          <button type="button" className="schedule-btn" onClick={onCancel} disabled={busy}>
            Cancelar
          </button>
          <button
            type="submit"
            className="schedule-btn schedule-btn--primary"
            disabled={busy}
            data-testid="schedule-custom-confirm"
          >
            {confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
