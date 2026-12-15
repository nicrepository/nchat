import { useEffect, useState } from "react";

import type { Call } from "../chat/callState";
import { getMeeting } from "../meetings/meetingApi";

/**
 * The title of the meeting a dedicated call tab belongs to (issue #1060), read
 * through the meeting's own authorized GET. Undefined while that read is in
 * flight; "" once it failed, so the call still opens under a generic name: the
 * title only labels the tab, the server already authorized the call itself.
 */
export function useMeetingCallTitle(call: Call | null): string | undefined {
  const meetingId = call?.target_type === "meeting" ? (call.target_id ?? "") : "";
  const [read, setRead] = useState<{ meetingId: string; title: string } | null>(null);

  useEffect(() => {
    if (!meetingId) return;
    const controller = new AbortController();
    const settle = (title: string) => {
      if (!controller.signal.aborted) setRead({ meetingId, title });
    };
    getMeeting(meetingId, controller.signal).then(
      (meeting) => settle(meeting.title),
      () => settle(""),
    );
    return () => controller.abort();
  }, [meetingId]);

  return read?.meetingId === meetingId ? read.title : undefined;
}
