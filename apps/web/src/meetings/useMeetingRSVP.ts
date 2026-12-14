import { useCallback, useRef, useState } from "react";

import { setMeetingRSVP } from "./meetingApi";
import { meetingDetailsError } from "./meetingDetailsModel";
import { refreshMeeting } from "./meetingRealtime";
import type { MeetingAnswer, MeetingRSVP, MeetingSnapshot } from "./meetingTypes";

interface Answered {
  answer: MeetingAnswer;
  /** The reader's answer as the meeting read said when this one was sent. */
  over: MeetingRSVP | undefined;
}

/**
 * The reader's own answer to a meeting (issue #1059).
 *
 * What is shown is the meeting read's `viewer_rsvp`, so every tab and every
 * other reader converge to the same answer through the store. Between a
 * confirmed write and the read that reflects it, the answer just given is shown
 * instead — but only until the read moves at all, so an answer given meanwhile
 * in another tab is never hidden. One request at a time; the same answer again
 * sends nothing.
 */
export function useMeetingRSVP(meeting: MeetingSnapshot) {
  const [sending, setSending] = useState<MeetingAnswer | null>(null);
  const [answered, setAnswered] = useState<Answered | null>(null);
  const [message, setMessage] = useState("");
  const inFlight = useRef(false);
  const stored = meeting.viewer_rsvp;
  const current = sending ?? (answered && answered.over === stored ? answered.answer : stored);

  const answer = useCallback(
    async (next: MeetingAnswer) => {
      if (inFlight.current || next === current) return;
      inFlight.current = true;
      setSending(next);
      setMessage("");
      try {
        await setMeetingRSVP(meeting.id, next);
        setAnswered({ answer: next, over: stored });
        refreshMeeting(meeting.id);
      } catch (error) {
        setMessage(meetingDetailsError(error));
      } finally {
        inFlight.current = false;
        setSending(null);
      }
    },
    [meeting.id, current, stored],
  );

  return { current, sending: sending !== null, message, answer };
}
