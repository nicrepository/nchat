import { viewerTimeZone } from "../meetings/meetingCardModel";
import { meetingDurationText } from "../meetings/meetingDetailsModel";
import { MeetingCardTime } from "../meetings/MeetingTimelineCard";
import type { MeetingSnapshot } from "../meetings/meetingTypes";
import type { ReactNode } from "react";

/** When a meeting is, seen before anything else about it (issue #1386). */
export function MeetingOverview({
  meeting,
  now,
  status,
}: {
  meeting: MeetingSnapshot;
  now: number;
  status: ReactNode;
}) {
  const part = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("pt-BR", { ...options, timeZone: viewerTimeZone() }).format(
      new Date(meeting.starts_at),
    );
  return (
    <div className="meeting-overview">
      {/* The same day is in the text beside it. */}
      <p className="meeting-overview__day" aria-hidden="true">
        <span>{part({ month: "short" })}</span>
        <strong>{part({ day: "numeric" })}</strong>
      </p>
      <div className="meeting-overview__text">
        <MeetingCardTime meeting={meeting} now={now} />
        <p>Duração: {meetingDurationText(meeting)}</p>
        <p>Organização: {meeting.organizer_name || "Pessoa organizadora indisponível"}</p>
      </div>
      {status}
    </div>
  );
}
