/**
 * MeetingRSVPControl tests (issue #1059). The meeting read is passed in, as the
 * store would; the API and the store's refresh are mocked at their functions.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../lib/api";
import { setMeetingRSVP } from "./meetingApi";
import { refreshMeeting } from "./meetingRealtime";
import MeetingRSVPControl from "./MeetingRSVPControl";
import type { MeetingAnswer, MeetingSnapshot } from "./meetingTypes";

vi.mock("./meetingRealtime", () => ({ refreshMeeting: vi.fn() }));
vi.mock("./meetingApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./meetingApi")>()),
  setMeetingRSVP: vi.fn(),
}));

const MEETING = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";

function meeting(overrides: Partial<MeetingSnapshot> = {}): MeetingSnapshot {
  return {
    id: MEETING,
    workspace_id: "w",
    organizer_user_id: "o",
    conversation: { kind: "channel", id: "c" },
    title: "Planejamento",
    description: "",
    starts_at: "2026-11-03T13:00:00Z",
    ends_at: "2026-11-03T14:00:00Z",
    timezone: "America/Sao_Paulo",
    join_policy: "invited_only",
    status: "scheduled",
    version: 1,
    created_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-01T10:00:00Z",
    capabilities: ["meeting:join", "meeting:rsvp"],
    viewer_rsvp: "pending",
    ...overrides,
  };
}

function deferred() {
  let resolve!: (value: MeetingAnswer) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<MeetingAnswer>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const pressed = () =>
  screen.queryAllByRole("button", { pressed: true }).map((button) => button.textContent);
const button = (name: string) => screen.getByRole("button", { name });

afterEach(() => vi.clearAllMocks());

describe("MeetingRSVPControl", () => {
  it("asks only a reader the server lets answer", () => {
    const { rerender } = render(
      <MeetingRSVPControl meeting={meeting({ capabilities: ["meeting:join"] })} />,
    );
    expect(screen.queryByRole("group")).toBeNull();
    rerender(<MeetingRSVPControl meeting={meeting({ capabilities: undefined })} />);
    expect(screen.queryByRole("group")).toBeNull();
    rerender(<MeetingRSVPControl meeting={meeting()} />);
    expect(screen.getByRole("group", { name: "Você vai participar?" })).toBeInTheDocument();
    expect(pressed()).toEqual([]);
  });

  it("shows the reader's own answer as a pressed toggle", () => {
    render(<MeetingRSVPControl meeting={meeting({ viewer_rsvp: "tentative" })} />);
    expect(pressed()).toEqual(["Talvez"]);
  });

  it("sends one answer at a time and keeps focus on it while it is sent", async () => {
    const pending = deferred();
    vi.mocked(setMeetingRSVP).mockReturnValue(pending.promise);
    render(<MeetingRSVPControl meeting={meeting()} />);
    const vou = button("Vou");
    vou.focus();
    fireEvent.click(vou);
    fireEvent.click(button("Não vou"));
    fireEvent.click(vou);
    expect(setMeetingRSVP).toHaveBeenCalledTimes(1);
    expect(setMeetingRSVP).toHaveBeenCalledWith(MEETING, "accepted");
    expect(pressed()).toEqual(["Vou"]);
    expect(vou).toHaveAttribute("aria-disabled", "true");
    expect(vou).toHaveFocus();
    await act(async () => pending.resolve("accepted"));
    expect(refreshMeeting).toHaveBeenCalledWith(MEETING);
    expect(vou).toHaveAttribute("aria-disabled", "false");
  });

  it("does not send the answer already given", () => {
    render(<MeetingRSVPControl meeting={meeting({ viewer_rsvp: "declined" })} />);
    fireEvent.click(button("Não vou"));
    expect(setMeetingRSVP).not.toHaveBeenCalled();
  });

  it("keeps the confirmed answer until the read moves, then shows the read", async () => {
    vi.mocked(setMeetingRSVP).mockResolvedValue("declined");
    const { rerender } = render(
      <MeetingRSVPControl meeting={meeting({ viewer_rsvp: "accepted" })} />,
    );
    await act(async () => fireEvent.click(button("Não vou")));
    // The read has not caught up yet: the answer just given stays.
    expect(pressed()).toEqual(["Não vou"]);
    rerender(<MeetingRSVPControl meeting={meeting({ viewer_rsvp: "declined" })} />);
    expect(pressed()).toEqual(["Não vou"]);
    // Another tab answered afterwards: the read wins.
    rerender(<MeetingRSVPControl meeting={meeting({ viewer_rsvp: "tentative" })} />);
    expect(pressed()).toEqual(["Talvez"]);
  });

  it("says why an answer was refused and shows the stored one again", async () => {
    vi.mocked(setMeetingRSVP).mockRejectedValue(new ApiRequestError(409, "conflict", ""));
    render(<MeetingRSVPControl meeting={meeting({ viewer_rsvp: "accepted" })} />);
    await act(async () => fireEvent.click(button("Talvez")));
    expect(screen.getByRole("alert")).toHaveTextContent("encerrada ou cancelada");
    expect(pressed()).toEqual(["Vou"]);
    expect(refreshMeeting).not.toHaveBeenCalled();
  });
});
