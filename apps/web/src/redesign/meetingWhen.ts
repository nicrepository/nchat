import { Temporal } from "@js-temporal/polyfill";

import { meetingCardWhen } from "../meetings/meetingCardModel";
import { meetingInterval, normalizeMeetingText, validTimezone } from "../meetings/meetingTime";
import type { MeetingDraft } from "../meetings/meetingTypes";

/** How the redesign says when a meeting is (issue #1386). Shows; never decides. */

function zoneOf(timezone: string): string {
  const zone = normalizeMeetingText(timezone);
  return validTimezone(zone) ? zone : Temporal.Now.timeZoneId();
}

/** The days one touch away, counted where the meeting happens and not where the reader is. */
export function dayShortcuts(timezone: string, now = Temporal.Now.instant()): [string, string][] {
  const today = now.toZonedDateTimeISO(zoneOf(timezone)).toPlainDate();
  const tomorrow = today.add({ days: 1 });
  const monday = today.add({ days: 8 - today.dayOfWeek });
  const days: [string, string][] = [
    ["Hoje", today.toString()],
    ["Amanhã", tomorrow.toString()],
  ];
  if (!monday.equals(tomorrow)) days.push(["Segunda", monday.toString()]);
  return days;
}

/** "Horário de Brasília (GMT-3)": the zone as people call it, at that moment. */
export function timezoneName(timezone: string, at: Date | number = Date.now()): string {
  const timeZone = zoneOf(timezone);
  const name = (style: "longGeneric" | "shortOffset") =>
    new Intl.DateTimeFormat("pt-BR", { timeZone, timeZoneName: style })
      .formatToParts(at)
      .find((part) => part.type === "timeZoneName")?.value ?? timeZone;
  const offset = name("shortOffset");
  const common = name("longGeneric").replace(" Padrão", "");
  return common.startsWith("GMT") ? offset : `${common} (${offset})`;
}

/** "sex., 18 de dez., 10:00 às 10:45", or null while there is no valid interval. */
export function intervalText(
  draft: MeetingDraft,
  now = Date.now(),
): { full: string; end: string } | null {
  try {
    const when = meetingCardWhen(meetingInterval(draft), zoneOf(draft.timezone), now);
    return { full: `${when.start} às ${when.end}`, end: when.end };
  } catch {
    return null;
  }
}
