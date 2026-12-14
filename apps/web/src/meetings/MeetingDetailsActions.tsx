import { useState } from "react";

import { useMeetingCardActions } from "./meetingCardActions";
import { meetingCardPhase } from "./meetingCardModel";
import { canMeeting, meetingDetailsHref } from "./meetingDetailsModel";
import type { MeetingSnapshot } from "./meetingTypes";
import { useMeetingCardNow } from "./useMeetingCardNow";

/**
 * What the reader may do with the meeting, and only that: each action is the
 * server's capability for this reader (Editar, Cancelar, Entrar) or needs none
 * (Copiar link). Entrar also needs someone to provide joining (#1060) and the
 * meeting's time window, as on the card. Adicionar ao calendário (#1061) and
 * RSVP (#1059) appear once those exist.
 */
export default function MeetingDetailsActions({
  meeting,
  onEdit,
  onCancel,
}: Readonly<{ meeting: MeetingSnapshot; onEdit: () => void; onCancel: () => void }>) {
  const { join } = useMeetingCardActions();
  const now = useMeetingCardNow(meeting);
  const phase = meetingCardPhase(meeting, now);
  const joinable =
    (phase === "starting_soon" || phase === "in_progress") && canMeeting(meeting, "meeting:join");
  const href = meetingDetailsHref(meeting);
  return (
    <div className="meeting-actions meeting-details__actions">
      {href && <CopyLink href={href} />}
      {canMeeting(meeting, "meeting:cancel") && (
        <button type="button" id="meeting-details-cancel" onClick={onCancel}>
          Cancelar reunião
        </button>
      )}
      {canMeeting(meeting, "meeting:update") && (
        <button type="button" id="meeting-details-edit" onClick={onEdit}>
          Editar
        </button>
      )}
      {joinable && join && (
        <button type="button" className="meeting-primary" onClick={() => join(meeting.id)}>
          Entrar
        </button>
      )}
    </div>
  );
}

type CopyState = "idle" | "copied" | "failed";

/** Copies the link that opens these details; says so, or shows it to copy by hand. */
function CopyLink({ href }: Readonly<{ href: string }>) {
  const [state, setState] = useState<CopyState>("idle");
  const url = new URL(href, window.location.origin).toString();
  function copy() {
    const clipboard = navigator.clipboard as Clipboard | undefined;
    if (!clipboard) {
      setState("failed");
      return;
    }
    clipboard.writeText(url).then(
      () => setState("copied"),
      () => setState("failed"),
    );
  }
  return (
    <>
      <button type="button" onClick={copy}>
        Copiar link
      </button>
      <p role="status" className="meeting-hint meeting-details__copy">
        {state === "copied" && "Link copiado."}
        {state === "failed" && "Não foi possível copiar. Copie o link abaixo:"}
      </p>
      {state === "failed" && (
        <input
          className="meeting-details__link"
          aria-label="Link da reunião"
          readOnly
          value={url}
          onFocus={(event) => event.currentTarget.select()}
        />
      )}
    </>
  );
}
