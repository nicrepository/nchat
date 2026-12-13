import { useEffect, useState } from "react";

import { nextMeetingCardChange } from "./meetingCardModel";
import type { MeetingSnapshot } from "./meetingTypes";

/** Long waits are re-armed rather than handed to setTimeout's 32-bit delay. */
const MAX_WAIT_MS = 24 * 60 * 60_000;

/**
 * The instant a meeting card renders at (issue #1057), advanced only at the
 * card's next boundary: one timer per mounted card, none at all once nothing
 * can change by time, and nothing for a card the virtualizer unmounted.
 *
 * The boundary is taken after the instant last rendered, so a snapshot that
 * moved the meeting — or a timer that fired late after the machine slept — is
 * corrected at once: a boundary already behind the real clock fires now.
 */
export function useMeetingCardNow(meeting: MeetingSnapshot): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const due = nextMeetingCardChange(meeting, now);
    if (due === null) return;
    const wait = Math.min(Math.max(0, due - Date.now()), MAX_WAIT_MS);
    const timer = setTimeout(() => setNow(Date.now()), wait);
    return () => clearTimeout(timer);
  }, [meeting, now]);
  return now;
}
