import { useMemo, type ReactNode } from "react";

import { useOptionalCallSession } from "../calls/CallSessionProvider";
import { MeetingCardActionsContext, useMeetingCardActions } from "./meetingCardActions";
import { getMeetingView } from "./meetingRealtime";

/**
 * Provides a meeting's Entrar (issue #1060): the meeting's call is the
 * session's own resource call, entered through the same one entry point every
 * fresh, user-initiated join takes — the floating window, the dedicated tab and
 * the handoff between them come with it.
 *
 * Whether the reader may enter is the server's: the card and the details offer
 * Entrar only inside the window the meeting read told them, and the admission
 * decides again. Without a call session nothing is provided, so nothing is
 * offered.
 */
export default function MeetingCallActions({ children }: Readonly<{ children: ReactNode }>) {
  const joinResource = useOptionalCallSession()?.joinResourceParticipation;
  const inherited = useMeetingCardActions();
  const actions = useMemo(() => {
    if (!joinResource) return inherited;
    const join = (meetingId: string) => {
      // The panel's title, never sent to the server.
      const name = getMeetingView(meetingId).meeting?.title ?? "Reunião";
      void joinResource({ kind: "meeting", id: meetingId, name });
    };
    return { ...inherited, join };
  }, [inherited, joinResource]);
  return (
    <MeetingCardActionsContext.Provider value={actions}>
      {children}
    </MeetingCardActionsContext.Provider>
  );
}
