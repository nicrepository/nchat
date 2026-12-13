import { useCallback, useSyncExternalStore } from "react";

import { getMeetingView, subscribeMeeting, type MeetingView } from "./meetingRealtime";

/**
 * The meeting as this reader may see it now, kept converged with the server by
 * meetingRealtime (issue #1056). Mounting tracks it; unmounting the last view
 * stops tracking, and mounting it again reads it again, so a virtualized card
 * that left the viewport never shows state older than its return.
 */
export function useMeeting(meetingId: string): MeetingView {
  const subscribe = useCallback(
    (listener: () => void) => subscribeMeeting(meetingId, listener),
    [meetingId],
  );
  const getSnapshot = useCallback(() => getMeetingView(meetingId), [meetingId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
