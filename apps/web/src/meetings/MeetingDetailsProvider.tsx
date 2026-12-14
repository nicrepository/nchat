import { useCallback, useMemo, useRef, type ReactNode } from "react";
import { useSearchParams } from "react-router";

import { restoreOpenerFocus } from "../chat/restoreOpenerFocus";
import { MeetingCardActionsContext, useMeetingCardActions } from "./meetingCardActions";
import {
  MEETING_DETAILS_PARAM,
  meetingConversationLabel,
  meetingIdFromParam,
  type NamedConversation,
  type NamedDirectConversation,
} from "./meetingDetailsModel";
import MeetingDetailsDialog from "./MeetingDetailsDialog";
import type { MeetingSnapshot } from "./meetingTypes";

/**
 * Provides the meeting card's Detalhes (issue #1058) and shows the details.
 *
 * The open meeting lives in the URL, as `?meeting=<id>` on the conversation's
 * own route: that is the link Copiar link gives, a refresh keeps the details
 * open, and leaving the conversation closes them. Opening and closing replace
 * the entry rather than push one, so Back still leaves the conversation.
 *
 * What the details show is the authorized read: a link to a meeting this reader
 * may not see opens details that say so, and nothing more.
 */
export default function MeetingDetailsProvider({
  channels,
  dms,
  children,
}: Readonly<{
  channels: readonly NamedConversation[];
  dms: readonly NamedDirectConversation[];
  children: ReactNode;
}>) {
  const [params, setParams] = useSearchParams();
  const meetingId = meetingIdFromParam(params.get(MEETING_DETAILS_PARAM));
  const opener = useRef<HTMLElement | null>(null);
  const inherited = useMeetingCardActions();

  const openDetails = useCallback(
    (id: string) => {
      opener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setParams((current) => withMeeting(current, id), { replace: true });
    },
    [setParams],
  );
  const close = useCallback(
    (id: string) => {
      setParams((current) => withMeeting(current, null), { replace: true });
      // The card that opened the details may have left the virtualized timeline
      // and come back as another element: its Detalhes is the fallback.
      restoreOpenerFocus(opener.current, cardDetailsButton(id));
      opener.current = null;
    },
    [setParams],
  );

  const actions = useMemo(() => ({ ...inherited, openDetails }), [inherited, openDetails]);
  const conversationLabel = useCallback(
    (meeting: MeetingSnapshot) => meetingConversationLabel(meeting, channels, dms),
    [channels, dms],
  );
  return (
    <MeetingCardActionsContext.Provider value={actions}>
      {children}
      {meetingId && (
        <MeetingDetailsDialog
          key={meetingId}
          meetingId={meetingId}
          conversationLabel={conversationLabel}
          onClose={() => close(meetingId)}
        />
      )}
    </MeetingCardActionsContext.Provider>
  );
}

function withMeeting(current: URLSearchParams, meetingId: string | null): URLSearchParams {
  const next = new URLSearchParams(current);
  if (meetingId) next.set(MEETING_DETAILS_PARAM, meetingId);
  else next.delete(MEETING_DETAILS_PARAM);
  return next;
}

function cardDetailsButton(meetingId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    `[data-testid="meeting-card"][data-meeting-id="${meetingId}"] [data-action="details"]`,
  );
}
