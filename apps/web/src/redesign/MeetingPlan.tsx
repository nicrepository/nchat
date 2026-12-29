import { useRef, useState, type ReactNode } from "react";

import {
  durationPresets,
  normalizeMeetingText,
  startChoices,
  validTimezone,
} from "../meetings/meetingTime";
import type { JoinPolicy, MeetingDraft, MeetingErrors } from "../meetings/meetingTypes";
import { dayShortcuts, intervalText, timezoneName } from "./meetingWhen";

/**
 * The scheduling fields in the redesign (issue #1386): the common choice is one
 * touch, what is rare stays folded, and the draft, its validation and what is
 * sent are the same as before (meetingTime.ts).
 */

export interface MeetingPlanProps {
  draft: MeetingDraft;
  errors: MeetingErrors;
  change: <K extends keyof MeetingDraft>(key: K, value: MeetingDraft[K]) => void;
  joinPolicyLocked?: boolean;
}

const Icon = ({ name }: { name: string }) => (
  <span className="material-symbols-outlined" aria-hidden="true">
    {name}
  </span>
);

const errorId = (name: keyof MeetingDraft) => `meeting-${name}-error`;

function FieldError({ name, errors }: { name: keyof MeetingDraft; errors: MeetingErrors }) {
  if (!errors[name]) return null;
  return (
    <p className="meeting-error" id={errorId(name)}>
      <Icon name="error" />
      <span>{errors[name]}</span>
    </p>
  );
}

const a11y = (name: keyof MeetingDraft, errors: MeetingErrors) => ({
  id: `meeting-${name}`,
  name,
  "aria-invalid": Boolean(errors[name]),
  "aria-describedby": errors[name] ? errorId(name) : undefined,
});

function Field({
  name,
  label,
  errors,
  children,
}: {
  name: keyof MeetingDraft;
  label: string;
  errors: MeetingErrors;
  children: ReactNode;
}) {
  return (
    <div className="meeting-field">
      <label htmlFor={`meeting-${name}`}>{label}</label>
      {children}
      <FieldError name={name} errors={errors} />
    </div>
  );
}

function DayShortcuts({ draft, change }: Pick<MeetingPlanProps, "draft" | "change">) {
  const days = dayShortcuts(draft.timezone);
  const known = days.some(([, date]) => date === draft.date);
  const chip = (label: string, pressed: boolean, onClick: () => void) => (
    <button
      key={label}
      type="button"
      className="meeting-chip"
      aria-pressed={pressed}
      onClick={onClick}
    >
      {pressed && <Icon name="check" />}
      {label}
    </button>
  );
  function openCalendar() {
    const input = document.getElementById("meeting-date") as HTMLInputElement | null;
    input?.focus();
    try {
      input?.showPicker();
    } catch {
      /* Not every browser opens it from here; the field has the focus. */
    }
  }
  return (
    <div className="meeting-chips" role="group" aria-label="Atalhos de data">
      {days.map(([label, date]) => chip(label, draft.date === date, () => change("date", date)))}
      {chip("Outra data", !known, openCalendar)}
    </div>
  );
}

const durations = [...durationPresets.slice(0, -1), ["90", "1h30"], ["custom", "Outra"]] as const;

function Duration({ draft, errors, change }: MeetingPlanProps) {
  return (
    <fieldset
      className="meeting-duration"
      id="meeting-duration"
      tabIndex={-1}
      aria-describedby={errors.duration ? errorId("duration") : undefined}
    >
      <legend className="meeting-sr-only">Duração</legend>
      <div className="meeting-chips">
        {durations.map(([value, label]) => (
          <label key={value} className="meeting-chip">
            <input
              type="radio"
              name="duration"
              value={value}
              checked={draft.duration === value}
              onChange={() => change("duration", value)}
            />
            {draft.duration === value && <Icon name="check" />}
            {label}
          </label>
        ))}
      </div>
      {draft.duration === "custom" && (
        <label className="meeting-minutes">
          Duração em minutos
          <input
            id="meeting-customDuration"
            name="duration"
            type="number"
            min="1"
            step="1"
            inputMode="numeric"
            value={draft.customDuration}
            aria-invalid={Boolean(errors.duration)}
            aria-describedby={errors.duration ? errorId("duration") : undefined}
            onChange={(event) => change("customDuration", event.target.value)}
          />
        </label>
      )}
      <FieldError name="duration" errors={errors} />
    </fieldset>
  );
}

const commonZones = ["America/Sao_Paulo", "America/New_York", "Europe/Lisbon", "UTC"];

function Timezone({ draft, errors, change }: MeetingPlanProps) {
  // A draft kept with a zone that does not exist has nothing to be named by.
  const [open, setOpen] = useState(() => !validTimezone(normalizeMeetingText(draft.timezone)));
  if (!open)
    return (
      <p className="meeting-timezone">
        {timezoneName(draft.timezone)}{" "}
        <button
          type="button"
          className="meeting-link"
          aria-label="Alterar fuso horário"
          onClick={() => setOpen(true)}
        >
          Alterar
        </button>
      </p>
    );
  return (
    <Field name="timezone" label="Fuso horário" errors={errors}>
      <input
        {...a11y("timezone", errors)}
        required
        autoFocus
        list="meeting-timezones"
        value={draft.timezone}
        onChange={(event) => change("timezone", event.target.value)}
      />
      <datalist id="meeting-timezones">
        {commonZones.map((zone) => (
          <option key={zone} value={zone}>
            {timezoneName(zone)}
          </option>
        ))}
      </datalist>
    </Field>
  );
}

function Occurrence({ draft, errors, change }: MeetingPlanProps) {
  let choices: ReturnType<typeof startChoices> = [];
  try {
    choices = startChoices(draft);
  } catch {
    /* The date and time say what is wrong with them. */
  }
  if (choices.length !== 2) return null;
  return (
    <Field name="occurrence" label="Este horário acontece duas vezes" errors={errors}>
      <select
        {...a11y("occurrence", errors)}
        value={draft.occurrence}
        onChange={(event) => change("occurrence", event.target.value as MeetingDraft["occurrence"])}
      >
        <option value="">Escolha qual deles</option>
        <option value="earlier">Primeira vez ({choices[0].offset})</option>
        <option value="later">Segunda vez ({choices[1].offset})</option>
      </select>
    </Field>
  );
}

export function MeetingWhen(props: MeetingPlanProps) {
  const { draft, errors, change } = props;
  const end = intervalText(draft)?.end;
  return (
    <div className="meeting-plan">
      <Field name="title" label="Título" errors={errors}>
        <input
          {...a11y("title", errors)}
          required
          value={draft.title}
          onChange={(event) => change("title", event.target.value)}
        />
      </Field>
      <div className="meeting-when" role="group" aria-labelledby="meeting-when-heading">
        <h3 id="meeting-when-heading">Quando</h3>
        <DayShortcuts draft={draft} change={change} />
        <div className="meeting-when__row">
          <input
            {...a11y("date", errors)}
            type="date"
            required
            aria-label="Data"
            min="0001-01-01"
            max="9999-12-31"
            value={draft.date}
            onChange={(event) => change("date", event.target.value)}
          />
          <input
            {...a11y("time", errors)}
            type="time"
            required
            aria-label="Hora"
            value={draft.time}
            onChange={(event) => change("time", event.target.value)}
          />
          <p role="status" className="meeting-when__end">
            {end && (
              <>
                até <strong>{end}</strong>
              </>
            )}
          </p>
        </div>
        <FieldError name="date" errors={errors} />
        <FieldError name="time" errors={errors} />
        <Occurrence {...props} />
        <Duration {...props} />
        <Timezone {...props} />
      </div>
    </div>
  );
}

const policies: [JoinPolicy, string, string, string][] = [
  ["invited_only", "lock", "Só quem for convidado", "Quem não está na lista não entra"],
  ["conversation_members", "chat_bubble", "Quem está na conversa", "Todos com acesso a ela"],
  [
    "workspace_members_with_link",
    "person",
    "Quem tiver o link",
    "Qualquer pessoa da empresa, exceto convidados externos",
  ],
];

function JoinPolicyChoice({ draft, errors, change, joinPolicyLocked }: MeetingPlanProps) {
  return (
    <fieldset
      className="meeting-policy"
      id="meeting-joinPolicy"
      tabIndex={-1}
      disabled={joinPolicyLocked}
      aria-describedby={joinPolicyLocked ? "meeting-joinPolicy-hint" : undefined}
    >
      <legend>Quem pode entrar</legend>
      {policies.map(([value, icon, title, text]) => (
        <label key={value} className="meeting-policy__choice">
          <Icon name={icon} />
          <strong>{title}</strong>
          <small id={`meeting-policy-${value}`}>{text}</small>
          <input
            type="radio"
            name="joinPolicy"
            value={value}
            aria-label={title}
            aria-describedby={`meeting-policy-${value}`}
            checked={draft.joinPolicy === value}
            onChange={() => change("joinPolicy", value)}
          />
        </label>
      ))}
      {joinPolicyLocked && (
        <p className="meeting-hint" id="meeting-joinPolicy-hint">
          Somente quem organiza a reunião altera quem pode entrar.
        </p>
      )}
      <FieldError name="joinPolicy" errors={errors} />
    </fieldset>
  );
}

function Description({ draft, errors, change }: MeetingPlanProps) {
  const [open, setOpen] = useState(Boolean(draft.description));
  const asked = useRef(false);
  if (!open)
    return (
      <button
        type="button"
        className="meeting-link meeting-link--add"
        onClick={() => {
          asked.current = true;
          setOpen(true);
        }}
      >
        <Icon name="add" />
        Adicionar descrição
      </button>
    );
  return (
    <Field name="description" label="Descrição (opcional)" errors={errors}>
      <textarea
        {...a11y("description", errors)}
        ref={(node) => {
          if (node && asked.current) node.focus();
          asked.current = false;
        }}
        rows={3}
        value={draft.description}
        onChange={(event) => change("description", event.target.value)}
      />
    </Field>
  );
}

export function MeetingAccess(props: MeetingPlanProps) {
  return (
    <div className="meeting-plan meeting-plan--access">
      <JoinPolicyChoice {...props} />
      <Description {...props} />
    </div>
  );
}
