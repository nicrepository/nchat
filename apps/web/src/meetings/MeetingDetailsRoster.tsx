import { UserAvatar } from "../chat/UserAvatar";
import { useAppearance } from "../redesign/useAppearance";
import type { MeetingRole, MeetingRosterEntry, MeetingRSVP, MeetingSnapshot } from "./meetingTypes";
import { useMeetingRoster } from "./useMeetingRoster";

const ROLE_LABELS: Record<MeetingRole, string> = {
  organizer: "Organização",
  cohost: "Coanfitrião",
  attendee: "Participante",
};

const RSVP_LABELS: Record<MeetingRSVP, string> = {
  accepted: "Confirmado",
  tentative: "Talvez",
  declined: "Não vai",
  pending: "Pendente",
};

/** An answer is an icon and a word, never only a colour. */
const RSVP_ICONS: Record<MeetingRSVP, string> = {
  accepted: "check_circle",
  tentative: "help",
  declined: "cancel",
  pending: "schedule",
};

function RedesignedPerson({
  person,
  workspaceId,
}: Readonly<{ person: MeetingRosterEntry; workspaceId: string }>) {
  const name = person.display_name || "Conta indisponível";
  return (
    <>
      <span className="meeting-avatar">
        <UserAvatar
          userId={person.user_id}
          workspaceId={workspaceId}
          displayName={name}
          size="sm"
        />
      </span>
      <span className="meeting-details__person">
        {name}
        {person.role !== "attendee" && <small>{ROLE_LABELS[person.role]}</small>}
      </span>
      <span className={`meeting-answer meeting-answer--${person.rsvp}`}>
        <span className="material-symbols-outlined" aria-hidden="true">
          {RSVP_ICONS[person.rsvp]}
        </span>
        {RSVP_LABELS[person.rsvp]}
      </span>
    </>
  );
}

/** The roster, paged by the server; what each person is and answered, in words. */
export default function MeetingDetailsRoster({ meeting }: Readonly<{ meeting: MeetingSnapshot }>) {
  const { redesign } = useAppearance();
  // What the read says about the roster: when it changes, the list is re-read.
  const revision = JSON.stringify([meeting.participant_count, meeting.rsvp_summary]);
  const roster = useMeetingRoster(meeting.id, revision);
  const count = meeting.participant_count;
  return (
    <section
      aria-labelledby="meeting-details-people"
      aria-busy={roster.status === "loading" || roster.loadingMore}
      className="meeting-details__section"
    >
      <h3 id="meeting-details-people">Participantes{count === undefined ? "" : ` (${count})`}</h3>
      {roster.status === "loading" && <p className="meeting-hint">Carregando participantes…</p>}
      {roster.items.length > 0 && (
        <ul className="meeting-details__people">
          {roster.items.map((person) => (
            <li key={person.user_id}>
              {redesign ? (
                <RedesignedPerson person={person} workspaceId={meeting.workspace_id} />
              ) : (
                <>
                  <span className="meeting-details__person">
                    {person.display_name || "Conta indisponível"}
                  </span>
                  <span className="meeting-hint">
                    {ROLE_LABELS[person.role]} · {RSVP_LABELS[person.rsvp]}
                  </span>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {roster.status === "error" && (
        <p role="alert" className="meeting-error">
          Não foi possível carregar os participantes.{" "}
          <button type="button" onClick={roster.retry}>
            Tentar de novo
          </button>
        </p>
      )}
      {roster.status === "ready" && roster.hasMore && (
        <button type="button" disabled={roster.loadingMore} onClick={roster.loadMore}>
          {roster.loadingMore ? "Carregando…" : "Mostrar mais participantes"}
        </button>
      )}
    </section>
  );
}
