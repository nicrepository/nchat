import "./MeetingRSVPControl.css";

import { useId } from "react";

import { canMeeting } from "./meetingDetailsModel";
import type { MeetingAnswer, MeetingSnapshot } from "./meetingTypes";
import { useMeetingRSVP } from "./useMeetingRSVP";

const ANSWERS: { answer: MeetingAnswer; label: string }[] = [
  { answer: "accepted", label: "Vou" },
  { answer: "tentative", label: "Talvez" },
  { answer: "declined", label: "Não vou" },
];

/**
 * "Você vai participar? [Vou] [Talvez] [Não vou]" (issue #1059), for a reader
 * the server lets answer: a cohost or attendee of an open meeting. The
 * organizer's answer is always accepted and is not asked. The chosen answer is
 * a pressed toggle with a check mark, so it never depends on colour.
 */
export default function MeetingRSVPControl({ meeting }: Readonly<{ meeting: MeetingSnapshot }>) {
  const questionId = useId();
  if (!canMeeting(meeting, "meeting:rsvp")) return null;
  return <MeetingRSVPButtons meeting={meeting} questionId={questionId} />;
}

function MeetingRSVPButtons({
  meeting,
  questionId,
}: Readonly<{ meeting: MeetingSnapshot; questionId: string }>) {
  const rsvp = useMeetingRSVP(meeting);
  return (
    <div
      className="meeting-rsvp"
      role="group"
      aria-labelledby={questionId}
      aria-busy={rsvp.sending}
    >
      <p className="meeting-rsvp__question" id={questionId}>
        Você vai participar?
      </p>
      <div className="meeting-rsvp__answers">
        {ANSWERS.map(({ answer, label }) => (
          <button
            key={answer}
            type="button"
            className="meeting-rsvp__answer"
            aria-pressed={rsvp.current === answer}
            // Not disabled: the button keeps focus while its answer is sent,
            // and the hook ignores clicks until it is confirmed.
            aria-disabled={rsvp.sending}
            onClick={() => void rsvp.answer(answer)}
          >
            {label}
          </button>
        ))}
      </div>
      {rsvp.message && (
        <p role="alert" className="meeting-rsvp__error">
          {rsvp.message}
        </p>
      )}
    </div>
  );
}
