/**
 * Issue #1367: the times a person can pick for a scheduled message, and how a
 * time reads back to them. Everything is in the device's own time zone; the
 * server only ever sees UTC instants.
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Earliest a custom time may be, so it is still in the future when it arrives. */
export const MIN_LEAD_MS = MINUTE;
/** Farthest ahead the server accepts. */
export const MAX_AHEAD_MS = 180 * DAY;
/** A preset closer than this to now would arrive in the past: it is not offered. */
const PRESET_MIN_LEAD_MS = 30 * MINUTE;

export interface SchedulePreset {
  id: "today" | "tomorrow" | "monday";
  day: string;
  time: string;
  at: Date;
}

function atLocal(now: Date, dayOffset: number, hour: number): Date {
  const d = new Date(now);
  d.setDate(d.getDate() + dayOffset);
  d.setHours(hour, 0, 0, 0);
  return d;
}

const timeFormat = new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" });

export function formatTime(at: Date): string {
  return timeFormat.format(at);
}

/** Today at 18:00 (while there is time), tomorrow at 09:00, next Monday at 09:00. */
export function schedulePresets(now: Date): SchedulePreset[] {
  const presets: SchedulePreset[] = [];
  const evening = atLocal(now, 0, 18);
  if (evening.getTime() - now.getTime() >= PRESET_MIN_LEAD_MS) {
    presets.push({ id: "today", day: "Hoje", time: formatTime(evening), at: evening });
  }
  const tomorrow = atLocal(now, 1, 9);
  presets.push({ id: "tomorrow", day: "Amanhã", time: formatTime(tomorrow), at: tomorrow });
  // Sunday's "next Monday" is tomorrow, already offered.
  const toMonday = (8 - now.getDay()) % 7 || 7;
  if (toMonday > 1) {
    const monday = atLocal(now, toMonday, 9);
    presets.push({ id: "monday", day: "Segunda-feira", time: formatTime(monday), at: monday });
  }
  return presets;
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

const weekdayFormat = new Intl.DateTimeFormat("pt-BR", { weekday: "long" });
const dateFormat = new Intl.DateTimeFormat("pt-BR", { day: "numeric", month: "short" });
const dateYearFormat = new Intl.DateTimeFormat("pt-BR", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

/** "hoje", "amanhã", "sexta-feira" (this week), "24 de dez." or "3 de jan. de 2028". */
export function formatDay(at: Date, now: Date): string {
  const days = Math.round((startOfDay(at) - startOfDay(now)) / DAY);
  if (days === 0) return "hoje";
  if (days === 1) return "amanhã";
  if (days > 1 && days < 7) return weekdayFormat.format(at);
  const format = at.getFullYear() === now.getFullYear() ? dateFormat : dateYearFormat;
  return format.format(at);
}

/** "amanhã às 09:00". */
export function formatSendAt(at: Date, now: Date): string {
  return `${formatDay(at, now)} às ${formatTime(at)}`;
}

export function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The device's zone in words, e.g. "Horário Padrão de Brasília". */
export function timeZoneLabel(now: Date): string {
  const part = new Intl.DateTimeFormat("pt-BR", { timeZoneName: "long" })
    .formatToParts(now)
    .find((p) => p.type === "timeZoneName");
  return part?.value ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** The value a native date input takes for this local day. */
export function toDateInput(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function toTimeInput(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Local date and time inputs back to an instant, or null when incomplete. */
export function fromInputs(date: string, time: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^(\d{2}):(\d{2})$/.exec(time);
  if (!m || !t) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(t[1]), Number(t[2]));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Why a chosen time cannot be used, or null when it can. */
export function scheduleTimeProblem(at: Date | null, now: Date): string | null {
  if (!at) return "Escolha a data e a hora.";
  if (at.getTime() < now.getTime() + MIN_LEAD_MS)
    return "Escolha um horário daqui a pelo menos 1 minuto.";
  if (at.getTime() > now.getTime() + MAX_AHEAD_MS)
    return "O envio pode ser agendado para até 180 dias.";
  return null;
}
