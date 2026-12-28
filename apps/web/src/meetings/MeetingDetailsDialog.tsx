/**
 * MeetingDetailsDialog — a meeting's details and the reader's actions on it
 * (issue #1058).
 *
 * It owns no domain rule. What it shows is the authorized meeting read
 * (useMeeting, #1056), so an edit or a cancellation made anywhere — here, in
 * another tab, by someone else — converges in it without F5; what it offers is
 * what the server says this reader may do; and every change goes through the
 * Meeting API's own contract: the version the reader saw, one request at a time.
 *
 * A modal dialog on desktop and a bottom sheet on small screens. Escape steps
 * back one layer — the cancellation question, then the edit, then the dialog —
 * and closing hands focus back to whoever opened it.
 */

import "./MeetingSchedulingDialog.css";
import "./MeetingDetailsDialog.css";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { DialogClose } from "../redesign/DialogClose";
import MeetingCancelConfirm from "./MeetingCancelConfirm";
import MeetingDetailsActions from "./MeetingDetailsActions";
import MeetingDetailsSummary from "./MeetingDetailsSummary";
import { trapMeetingFocus } from "./meetingDialogFocus";
import MeetingEditForm from "./MeetingEditForm";
import type { MeetingView } from "./meetingRealtime";
import type { MeetingSnapshot } from "./meetingTypes";
import { useMeeting } from "./useMeeting";
import { useMeetingCancellation } from "./useMeetingCancellation";
import { useMeetingEditor } from "./useMeetingEditor";

export default function MeetingDetailsDialog({
  meetingId,
  conversationLabel,
  onClose,
}: Readonly<{
  meetingId: string;
  conversationLabel: (meeting: MeetingSnapshot) => string;
  onClose: () => void;
}>) {
  const view = useMeeting(meetingId);
  const meeting = view.meeting;
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [notice, setNotice] = useState("");
  const [leavingEdit, setLeavingEdit] = useState(false);
  const settled = useCallback((message: string) => {
    setNotice(message);
    heading.current?.focus({ preventScroll: true });
  }, []);
  const editor = useMeetingEditor(
    meeting,
    useCallback(() => settled("Alterações salvas."), [settled]),
  );
  const cancellation = useMeetingCancellation(
    meeting,
    useCallback(
      () => settled("Reunião cancelada. Ela continua no histórico da conversa."),
      [settled],
    ),
  );
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    heading.current?.focus({ preventScroll: true });
    return () => element?.close();
  }, []);

  function leaveEdit() {
    setLeavingEdit(false);
    editor.stop();
    heading.current?.focus({ preventScroll: true });
  }
  function requestLeaveEdit() {
    if (editor.dirty) setLeavingEdit(true);
    else leaveEdit();
  }
  // Where focus goes once the next render has put it back on screen.
  const pendingFocus = useRef<string | null>(null);
  useEffect(() => {
    if (!pendingFocus.current) return;
    document.getElementById(pendingFocus.current)?.focus();
    pendingFocus.current = null;
  });
  function dismissCancellation() {
    cancellation.dismiss();
    pendingFocus.current = "meeting-details-cancel";
  }
  function stepBack() {
    if (cancellation.busy || editor.edit?.stage === "saving") return;
    if (cancellation.confirming) dismissCancellation();
    else if (editor.edit) requestLeaveEdit();
    else {
      // Closed before it unmounts, so focus can go back to the page behind it.
      dialog.current?.close();
      onClose();
    }
  }

  return createPortal(
    <dialog
      ref={dialog}
      className="meeting-dialog meeting-details"
      data-testid="meeting-details"
      onKeyDown={trapMeetingFocus}
      aria-labelledby="meeting-details-heading"
      onCancel={(event) => {
        event.preventDefault();
        stepBack();
      }}
    >
      <header>
        <div>
          <p className="meeting-hint">{editor.edit ? "Editar reunião" : "Detalhes da reunião"}</p>
          <h2 id="meeting-details-heading" ref={heading} tabIndex={-1}>
            {meeting?.title ?? "Reunião"}
          </h2>
        </div>
        <DialogClose label="Fechar detalhes da reunião" onClick={stepBack} />
      </header>
      {meeting && editor.edit ? (
        <MeetingEditForm
          meeting={meeting}
          editor={editor}
          leaving={leavingEdit}
          onRequestLeave={requestLeaveEdit}
          onLeave={leaveEdit}
          onStay={() => setLeavingEdit(false)}
        />
      ) : (
        <div className="meeting-content">
          <p role="status" className="meeting-details__notice">
            {notice}
          </p>
          <MeetingDetailsBody view={view} conversationLabel={conversationLabel} />
          {meeting && cancellation.confirming && (
            <MeetingCancelConfirm
              title={meeting.title}
              cancellation={{ ...cancellation, dismiss: dismissCancellation }}
            />
          )}
          {meeting && !cancellation.confirming && (
            <MeetingDetailsActions
              meeting={meeting}
              onEdit={() => {
                setNotice("");
                editor.start();
              }}
              onCancel={() => {
                setNotice("");
                cancellation.ask();
              }}
            />
          )}
        </div>
      )}
    </dialog>,
    document.body,
  );
}

/** What a view without a meeting says, as on the card. */
const EMPTY_NOTES: Record<MeetingView["state"], string> = {
  loading: "Carregando reunião…",
  ready: "Carregando reunião…",
  unavailable: "Esta reunião não está disponível para você.",
  error: "Não foi possível carregar a reunião. Tentaremos de novo automaticamente.",
};

function MeetingDetailsBody({
  view,
  conversationLabel,
}: Readonly<{ view: MeetingView; conversationLabel: (meeting: MeetingSnapshot) => string }>) {
  if (!view.meeting) return <p className="meeting-hint">{EMPTY_NOTES[view.state]}</p>;
  return (
    <>
      {view.state === "error" && (
        <p className="meeting-hint">
          Não foi possível atualizar a reunião. Os dados podem estar desatualizados.
        </p>
      )}
      <MeetingDetailsSummary
        meeting={view.meeting}
        conversationLabel={conversationLabel(view.meeting)}
      />
    </>
  );
}
