/**
 * What a meeting card says about time (issue #1057). Pure: every function takes
 * the instant it reasons about, so the card decides nothing on its own clock and
 * tests pin the boundaries exactly.
 *
 * The phase is presentation only. It reads the server's status first — a
 * cancelled, ended or started meeting is that, whatever the clock says — and
 * only refines a `scheduled` one by time. Reaching `starts_at` does not start a
 * meeting in the domain (#1052), so "Em andamento" here means "its time is now",
 * and the card never writes or assumes a transition.
 */

import type { MeetingSnapshot } from "./meetingTypes";

export type MeetingCardPhase =
  | "scheduled"
  | "starting_soon"
  | "in_progress"
  | "ended"
  | "cancelled";

/** How long before its start a scheduled meeting counts down. */
export const MEETING_STARTING_SOON_MS = 15 * 60_000;
const MINUTE_MS = 60_000;

type MeetingTimes = Pick<MeetingSnapshot, "status" | "starts_at" | "ends_at">;

export function meetingCardPhase(meeting: MeetingTimes, now: number): MeetingCardPhase {
  if (meeting.status !== "scheduled") return meeting.status;
  const start = Date.parse(meeting.starts_at);
  const end = Date.parse(meeting.ends_at);
  if (now >= end) return "ended";
  if (now >= start) return "in_progress";
  return now >= start - MEETING_STARTING_SOON_MS ? "starting_soon" : "scheduled";
}

/** Whole minutes left before the start, rounded up: "Começa em 1 min" at 59 s. */
export function minutesUntilStart(meeting: MeetingTimes, now: number): number {
  return Math.max(1, Math.ceil((Date.parse(meeting.starts_at) - now) / MINUTE_MS));
}

type MeetingJoinTimes = Pick<MeetingSnapshot, "join_opens_at" | "join_closes_at">;

/**
 * Whether this reader may enter the meeting's call at `now` (issue #1060), as
 * the window the server told them says. No window — the reader may not join,
 * or calls are closed — is never open.
 */
export function meetingJoinOpen(meeting: MeetingJoinTimes, now: number): boolean {
  if (!meeting.join_opens_at || !meeting.join_closes_at) return false;
  return now >= Date.parse(meeting.join_opens_at) && now < Date.parse(meeting.join_closes_at);
}

/**
 * The next instant at which what the card shows about time can change, or null
 * when it cannot change by time alone (only a server change moves it then).
 *
 * This is what replaces polling: a card waits for exactly one timer, to its
 * next boundary — the start of the countdown, each minute of it, the start, the
 * end, and the edges of the reader's join window — and nothing ticks in between.
 */
export function nextMeetingCardChange(
  meeting: MeetingTimes & MeetingJoinTimes,
  now: number,
): number | null {
  const joinEdges = [meeting.join_opens_at, meeting.join_closes_at]
    .filter((edge): edge is string => Boolean(edge))
    .map((edge) => Date.parse(edge));
  const upcoming = [nextPhaseChange(meeting, now), ...joinEdges].filter(
    (instant): instant is number => instant !== null && instant > now,
  );
  return upcoming.length ? Math.min(...upcoming) : null;
}

function nextPhaseChange(meeting: MeetingTimes, now: number): number | null {
  if (meeting.status !== "scheduled") return null;
  const start = Date.parse(meeting.starts_at);
  const end = Date.parse(meeting.ends_at);
  if (now >= end) return null;
  if (now >= start) return end;
  const countdown = start - MEETING_STARTING_SOON_MS;
  if (now < countdown) return countdown;
  return start - (minutesUntilStart(meeting, now) - 1) * MINUTE_MS;
}

export interface MeetingCardWhen {
  /** Start, with its date, in the zone it is read in. */
  start: string;
  /** End: only the time on the same day, with its date otherwise. */
  end: string;
}

function dateKey(instant: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" }).format(instant);
}

/**
 * The meeting's interval as read in `timeZone`. The year appears only when it is
 * not the reader's current one.
 */
export function meetingCardWhen(
  meeting: Pick<MeetingSnapshot, "starts_at" | "ends_at">,
  timeZone: string,
  now: number,
): MeetingCardWhen {
  const start = Date.parse(meeting.starts_at);
  const end = Date.parse(meeting.ends_at);
  const otherYear = dateKey(start, timeZone).slice(0, 4) !== dateKey(now, timeZone).slice(0, 4);
  const time: Intl.DateTimeFormatOptions = { timeZone, hour: "2-digit", minute: "2-digit" };
  const dated = new Intl.DateTimeFormat("pt-BR", {
    ...time,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: otherYear ? "numeric" : undefined,
  });
  const sameDay = dateKey(start, timeZone) === dateKey(end, timeZone);
  return {
    start: dated.format(start),
    end: sameDay ? new Intl.DateTimeFormat("pt-BR", time).format(end) : dated.format(end),
  };
}

/** "America/Sao Paulo (GMT-3)": the zone's name and its offset at that instant. */
export function meetingZoneLabel(timeZone: string, instant: string): string {
  const offset = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortOffset" })
    .formatToParts(Date.parse(instant))
    .find((part) => part.type === "timeZoneName")?.value;
  const name = timeZone.replaceAll("_", " ");
  return offset ? `${name} (${offset})` : name;
}

/** The zone this reader's clock is in, per the browser. */
export function viewerTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
