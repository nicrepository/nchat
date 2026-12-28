import { MeetingOverview } from "../redesign/MeetingOverview";
import { useAppearance } from "../redesign/useAppearance";
import { meetingCardPhase } from "./meetingCardModel";
import { JOIN_POLICY_LABELS, meetingDurationText, rsvpSummaryText } from "./meetingDetailsModel";
import MeetingDetailsRoster from "./MeetingDetailsRoster";
import MeetingRSVPControl from "./MeetingRSVPControl";
import { MeetingCardStatus, MeetingCardTime } from "./MeetingTimelineCard";
import type { MeetingSnapshot } from "./meetingTypes";
import { useMeetingCardNow } from "./useMeetingCardNow";

/**
 * What a meeting is, as its authorized read says (issue #1058). Everything
 * server-provided reaches the DOM as React text; the description keeps its
 * line breaks and nothing in it is interpreted.
 */
export default function MeetingDetailsSummary({
  meeting,
  conversationLabel,
}: Readonly<{ meeting: MeetingSnapshot; conversationLabel: string }>) {
  const now = useMeetingCardNow(meeting);
  const { redesign } = useAppearance();
  const status = (
    <MeetingCardStatus meeting={meeting} phase={meetingCardPhase(meeting, now)} now={now} />
  );
  return (
    <>
      {redesign ? <MeetingOverview meeting={meeting} now={now} status={status} /> : status}
      <dl className="meeting-details__facts">
        {!redesign && (
          <>
            <dt>Quando</dt>
            <dd>
              <MeetingCardTime meeting={meeting} now={now} />
            </dd>
            <dt>Duração</dt>
            <dd>{meetingDurationText(meeting)}</dd>
            <dt>Organização</dt>
            <dd>{meeting.organizer_name || "Pessoa organizadora indisponível"}</dd>
          </>
        )}
        <dt>Conversa</dt>
        <dd>{conversationLabel}</dd>
        <dt>Quem pode entrar</dt>
        <dd>{JOIN_POLICY_LABELS[meeting.join_policy]}</dd>
        {meeting.rsvp_summary && (
          <>
            <dt>Respostas</dt>
            <dd>{rsvpSummaryText(meeting.rsvp_summary)}</dd>
          </>
        )}
      </dl>
      <MeetingRSVPControl meeting={meeting} />
      {meeting.description && (
        <section aria-labelledby="meeting-details-description" className="meeting-details__section">
          <h3 id="meeting-details-description">Descrição</h3>
          <p className="meeting-details__description">{meeting.description}</p>
        </section>
      )}
      <MeetingDetailsRoster meeting={meeting} />
    </>
  );
}
