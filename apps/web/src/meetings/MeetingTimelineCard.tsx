/**
 * MeetingTimelineCard — a meeting's persistent card in its conversation (issue
 * #1057).
 *
 * The card is a projection, never a source of truth. Its row in the timeline is
 * the meeting_scheduled system message, which carries the meeting id and
 * nothing else; everything shown here comes from the authorized meeting read
 * (useMeeting, issue #1056), which re-authorizes for this reader and converges
 * after edits, cancellation, reconnects and lost hints. An edit therefore
 * changes this card — there is only ever one row per meeting — and a
 * cancellation keeps it in the history, marked cancelled.
 *
 * A reader the meeting is not visible to (a conversation member who was not
 * invited to an invited_only meeting) gets the row and nothing about the
 * meeting: the server answers 404, and the card says so without a title, a
 * time or a count.
 *
 * Everything server-provided reaches the DOM as React text. Status never
 * depends on colour: each phase has its own words and icon.
 */

import "./MeetingTimelineCard.css";

import { useId } from "react";

import type { Message } from "../chat/chatTypes";
import {
  systemMessagePresentation,
  type SystemMessageScope,
} from "../chat/conversationSystemMessage";
import { useMeetingCardActions } from "./meetingCardActions";
import { rsvpSummaryText } from "./meetingDetailsModel";
import MeetingRSVPControl from "./MeetingRSVPControl";
import {
  meetingCardPhase,
  meetingCardWhen,
  meetingJoinOpen,
  meetingZoneLabel,
  minutesUntilStart,
  viewerTimeZone,
  type MeetingCardPhase,
} from "./meetingCardModel";
import type { MeetingView, MeetingViewState } from "./meetingRealtime";
import type { MeetingSnapshot } from "./meetingTypes";
import { useMeeting } from "./useMeeting";
import { useMeetingCardNow } from "./useMeetingCardNow";

interface MeetingTimelineCardProps {
  message: Message;
  meetingId: string;
  scope: SystemMessageScope;
  viewerId?: string;
  /** Registers the row with the timeline's read tracking, as every row does. */
  setMessageRef?: (messageId: string, el: HTMLElement | null) => void;
}

export default function MeetingTimelineCard({
  message,
  meetingId,
  scope,
  viewerId,
  setMessageRef,
}: MeetingTimelineCardProps) {
  const view = useMeeting(meetingId);
  const originId = useId();
  const titleId = useId();
  const origin = systemMessagePresentation(message, scope, viewerId)?.text;
  return (
    <article
      ref={setMessageRef ? (el) => setMessageRef(message.id, el) : undefined}
      data-message-id={message.id}
      data-testid="meeting-card"
      data-meeting-id={meetingId}
      data-state={view.state}
      className="meeting-card"
      aria-labelledby={view.meeting ? titleId : originId}
      aria-busy={view.state === "loading"}
    >
      <p className="meeting-card__origin" id={originId}>
        <span className="material-symbols-outlined meeting-card__origin-icon" aria-hidden="true">
          event
        </span>
        {origin}
      </p>
      <MeetingCardBody view={view} titleId={titleId} />
    </article>
  );
}

/** What a view without a meeting says. A ready view always has one; were it
 * ever not to, it says what loading says rather than something it cannot know. */
const EMPTY_NOTES: Record<MeetingViewState, string> = {
  loading: "Carregando reunião…",
  ready: "Carregando reunião…",
  unavailable: "Esta reunião não está disponível para você.",
  error: "Não foi possível carregar a reunião. Tentaremos de novo automaticamente.",
};

function MeetingCardBody({ view, titleId }: { view: MeetingView; titleId: string }) {
  if (!view.meeting) return <p className="meeting-card__note">{EMPTY_NOTES[view.state]}</p>;
  return (
    <>
      <MeetingCardContent meeting={view.meeting} titleId={titleId} />
      {view.state === "error" && (
        <p className="meeting-card__note">Não foi possível atualizar a reunião.</p>
      )}
    </>
  );
}

function MeetingCardContent({ meeting, titleId }: { meeting: MeetingSnapshot; titleId: string }) {
  const now = useMeetingCardNow(meeting);
  const phase = meetingCardPhase(meeting, now);
  return (
    <>
      <p
        className={`meeting-card__title${phase === "cancelled" ? " meeting-card__title--cancelled" : ""}`}
        id={titleId}
      >
        {meeting.title}
      </p>
      <MeetingCardStatus meeting={meeting} phase={phase} now={now} />
      <MeetingCardTime meeting={meeting} now={now} />
      {meeting.participant_count !== undefined && (
        <p className="meeting-card__people">
          <span className="material-symbols-outlined" aria-hidden="true">
            group
          </span>
          {meeting.participant_count === 1
            ? "1 participante"
            : `${meeting.participant_count} participantes`}
        </p>
      )}
      {meeting.rsvp_summary && (
        <p className="meeting-card__answers">{rsvpSummaryText(meeting.rsvp_summary)}</p>
      )}
      <MeetingRSVPControl meeting={meeting} />
      <MeetingCardActionRow meeting={meeting} now={now} />
    </>
  );
}

const PHASES: Record<MeetingCardPhase, { icon: string; label: string }> = {
  scheduled: { icon: "schedule", label: "Agendada" },
  starting_soon: { icon: "alarm", label: "Começa em breve" },
  in_progress: { icon: "radio_button_checked", label: "Em andamento" },
  ended: { icon: "event_available", label: "Encerrada" },
  cancelled: { icon: "event_busy", label: "Cancelada" },
};

export function MeetingCardStatus({
  meeting,
  phase,
  now,
}: {
  meeting: MeetingSnapshot;
  phase: MeetingCardPhase;
  now: number;
}) {
  const label =
    phase === "starting_soon"
      ? `Começa em ${minutesUntilStart(meeting, now)} min`
      : PHASES[phase].label;
  return (
    <p className={`meeting-card__status meeting-card__status--${phase}`} data-phase={phase}>
      <span className="material-symbols-outlined" aria-hidden="true">
        {PHASES[phase].icon}
      </span>
      {label}
    </p>
  );
}

/**
 * The interval in the reader's own zone, as machine-readable <time> elements,
 * and the meeting's zone. When the two zones differ the meeting's own times are
 * given too, so neither reader has to convert.
 */
export function MeetingCardTime({ meeting, now }: { meeting: MeetingSnapshot; now: number }) {
  const viewerZone = viewerTimeZone();
  const local = meetingCardWhen(meeting, viewerZone, now);
  const zone = meetingZoneLabel(meeting.timezone, meeting.starts_at);
  const sameZone = viewerZone === meeting.timezone;
  const own = sameZone ? null : meetingCardWhen(meeting, meeting.timezone, now);
  return (
    <>
      <p className="meeting-card__when">
        <time dateTime={meeting.starts_at}>{local.start}</time>
        {" – "}
        <time dateTime={meeting.ends_at}>{local.end}</time>
        {sameZone ? null : <span className="meeting-card__hint"> (seu horário)</span>}
      </p>
      <p className="meeting-card__zone">
        {own ? `${own.start} – ${own.end} no fuso da reunião, ${zone}` : `Fuso: ${zone}`}
      </p>
    </>
  );
}

function MeetingCardActionRow({ meeting, now }: { meeting: MeetingSnapshot; now: number }) {
  const { openDetails, join } = useMeetingCardActions();
  // Entrar follows the window the server told this reader (issue #1060).
  const onJoin = meetingJoinOpen(meeting, now) ? join : undefined;
  if (!openDetails && !onJoin) return null;
  return (
    <div className="meeting-card__actions">
      {openDetails && (
        <button
          type="button"
          className="meeting-card__action"
          data-action="details"
          aria-label={`Detalhes da reunião ${meeting.title}`}
          onClick={() => openDetails(meeting.id)}
        >
          Detalhes
        </button>
      )}
      {onJoin && (
        <button
          type="button"
          className="meeting-card__action meeting-card__action--primary"
          aria-label={`Entrar na reunião ${meeting.title}`}
          onClick={() => onJoin(meeting.id)}
        >
          Entrar
        </button>
      )}
    </div>
  );
}
