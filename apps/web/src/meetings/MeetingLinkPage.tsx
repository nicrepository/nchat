import "./MeetingLinkPage.css";

import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";

import { ApiRequestError } from "../lib/api";
import { getMeeting } from "./meetingApi";
import { meetingDetailsHref, meetingIdFromParam } from "./meetingDetailsModel";

/**
 * `/meet/<meeting-id>` (issue #1060): a meeting's stable address, whatever
 * conversation it belongs to. It reads the meeting through the authorized
 * read and moves to its details in its conversation — so it grants nothing
 * and reveals nothing the read would not, and carries no secret. A meeting this
 * reader may not see, and a malformed id, read the same.
 */
export default function MeetingLinkPage() {
  const meetingId = meetingIdFromParam(useParams()["meetingId"] ?? null);
  if (!meetingId) return <MeetingLinkNote state="unavailable" />;
  return <MeetingLink key={meetingId} meetingId={meetingId} />;
}

type LinkState = "loading" | "unavailable" | "error";

function MeetingLink({ meetingId }: Readonly<{ meetingId: string }>) {
  const navigate = useNavigate();
  const [state, setState] = useState<LinkState>("loading");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    getMeeting(meetingId, controller.signal).then(
      (meeting) => {
        const href = meetingDetailsHref(meeting);
        if (href) navigate(href, { replace: true });
        else setState("unavailable");
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setState(linkFailure(error));
      },
    );
    return () => controller.abort();
  }, [meetingId, navigate, attempt]);
  return (
    <MeetingLinkNote
      state={state}
      onRetry={() => {
        setState("loading");
        setAttempt((value) => value + 1);
      }}
    />
  );
}

function linkFailure(error: unknown): LinkState {
  const status = error instanceof ApiRequestError ? error.status : 0;
  return status === 404 || status === 403 ? "unavailable" : "error";
}

const NOTES: Record<LinkState, string> = {
  loading: "Abrindo reunião…",
  unavailable: "Esta reunião não está disponível para você.",
  error: "Não foi possível abrir a reunião.",
};

function MeetingLinkNote({ state, onRetry }: Readonly<{ state: LinkState; onRetry?: () => void }>) {
  return (
    <section
      className="meeting-link"
      aria-busy={state === "loading"}
      aria-labelledby="meeting-link-note"
    >
      <p id="meeting-link-note" role={state === "loading" ? "status" : "alert"}>
        {NOTES[state]}
      </p>
      {state === "error" && onRetry && (
        <button type="button" onClick={onRetry}>
          Tentar de novo
        </button>
      )}
      {state !== "loading" && <Link to="/chat">Voltar para as conversas</Link>}
    </section>
  );
}
