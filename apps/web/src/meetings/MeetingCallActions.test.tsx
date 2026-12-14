/**
 * MeetingCallActions tests (issue #1060): a meeting's Entrar is the call
 * session's own resource join, with the meeting as its target.
 */
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useOptionalCallSession, type CallSessionContextValue } from "../calls/CallSessionProvider";
import MeetingCallActions from "./MeetingCallActions";
import { MeetingCardActionsContext, useMeetingCardActions } from "./meetingCardActions";
import { getMeetingView } from "./meetingRealtime";
import type { MeetingSnapshot } from "./meetingTypes";

vi.mock("../calls/CallSessionProvider", () => ({ useOptionalCallSession: vi.fn() }));
vi.mock("./meetingRealtime", () => ({ getMeetingView: vi.fn() }));

const MEETING = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";

const meeting: MeetingSnapshot = {
  id: MEETING,
  workspace_id: "w",
  organizer_user_id: "o",
  conversation: { kind: "channel", id: "c" },
  title: "Planejamento",
  description: "",
  starts_at: "2026-11-03T13:00:00Z",
  ends_at: "2026-11-03T14:00:00Z",
  timezone: "UTC",
  join_policy: "invited_only",
  status: "scheduled",
  version: 1,
  created_at: "2026-11-01T10:00:00Z",
  updated_at: "2026-11-01T10:00:00Z",
};

/** The one member of the session this component uses; the session has dozens. */
function sessionJoining(
  joinResourceParticipation: CallSessionContextValue["joinResourceParticipation"],
) {
  return {
    joinResourceParticipation,
  } as Partial<CallSessionContextValue> as CallSessionContextValue;
}

function Probe() {
  const { join, openDetails } = useMeetingCardActions();
  return (
    <>
      {join && (
        <button type="button" onClick={() => join(MEETING)}>
          Entrar
        </button>
      )}
      {openDetails && <span>details inherited</span>}
    </>
  );
}

function renderActions() {
  return render(
    <MeetingCardActionsContext.Provider value={{ openDetails: vi.fn() }}>
      <MeetingCallActions>
        <Probe />
      </MeetingCallActions>
    </MeetingCardActionsContext.Provider>,
  );
}

afterEach(() => vi.clearAllMocks());

describe("MeetingCallActions", () => {
  it("joins the meeting's call through the session, titled by the meeting", () => {
    const joinResourceParticipation = vi.fn().mockResolvedValue("call-1");
    vi.mocked(useOptionalCallSession).mockReturnValue(sessionJoining(joinResourceParticipation));
    vi.mocked(getMeetingView).mockReturnValue({ state: "ready", meeting });
    renderActions();
    screen.getByRole("button", { name: "Entrar" }).click();
    expect(joinResourceParticipation).toHaveBeenCalledWith({
      kind: "meeting",
      id: MEETING,
      name: "Planejamento",
    });
    expect(screen.getByText("details inherited")).toBeInTheDocument();
  });

  it("names the panel generically while the meeting is not read yet", () => {
    const joinResourceParticipation = vi.fn().mockResolvedValue(undefined);
    vi.mocked(useOptionalCallSession).mockReturnValue(sessionJoining(joinResourceParticipation));
    vi.mocked(getMeetingView).mockReturnValue({ state: "loading", meeting: null });
    renderActions();
    screen.getByRole("button", { name: "Entrar" }).click();
    expect(joinResourceParticipation).toHaveBeenCalledWith({
      kind: "meeting",
      id: MEETING,
      name: "Reunião",
    });
  });

  it("offers no Entrar without a call session, and keeps what it inherits", () => {
    vi.mocked(useOptionalCallSession).mockReturnValue(null);
    renderActions();
    expect(screen.queryByRole("button", { name: "Entrar" })).toBeNull();
    expect(screen.getByText("details inherited")).toBeInTheDocument();
  });
});
