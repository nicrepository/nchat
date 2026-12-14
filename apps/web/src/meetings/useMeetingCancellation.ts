import { useCallback, useRef, useState } from "react";

import { cancelMeeting } from "./meetingApi";
import { isStaleMeetingVersion, meetingDetailsError } from "./meetingDetailsModel";
import { refreshMeeting } from "./meetingRealtime";
import type { MeetingSnapshot } from "./meetingTypes";

interface Cancellation {
  busy: boolean;
  message: string;
  /**
   * After a 412, the version the reader confirmed against. They confirm again
   * only once the current version has been read, so a cancellation never goes
   * out against a meeting they have not seen.
   */
  staleVersion: number;
}

const IDLE: Cancellation = { busy: false, message: "", staleVersion: 0 };

/**
 * Cancelling a meeting from its details (issue #1058): always behind an explicit
 * confirmation, one request at a time, against the version on screen. The
 * meeting stays in history, cancelled; the details then show it so.
 */
export function useMeetingCancellation(meeting: MeetingSnapshot | null, onCancelled: () => void) {
  const [state, setState] = useState<Cancellation | null>(null);
  const inFlight = useRef(false);

  const confirm = useCallback(async () => {
    if (!meeting || !state || inFlight.current || meeting.version <= state.staleVersion) return;
    inFlight.current = true;
    setState({ ...state, busy: true, message: "" });
    try {
      await cancelMeeting(meeting.id, meeting.version);
      refreshMeeting(meeting.id);
      setState(null);
      onCancelled();
    } catch (error) {
      const stale = isStaleMeetingVersion(error);
      setState({
        busy: false,
        staleVersion: stale ? meeting.version : 0,
        message: stale
          ? "A reunião mudou desde que você a abriu. Confira os dados atualizados e confirme de novo."
          : meetingDetailsError(error),
      });
      refreshMeeting(meeting.id);
    } finally {
      inFlight.current = false;
    }
  }, [meeting, state, onCancelled]);

  return {
    confirming: state !== null,
    busy: state?.busy ?? false,
    message: state?.message ?? "",
    /** Waiting for the version that replaced a stale one. */
    refreshing: Boolean(state && meeting && meeting.version <= state.staleVersion),
    ask: useCallback(() => setState(IDLE), []),
    dismiss: useCallback(() => {
      if (!inFlight.current) setState(null);
    }, []),
    confirm,
  };
}
