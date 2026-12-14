/**
 * MeetingLinkPage tests (issue #1060): `/meet/<id>` resolves through the
 * authorized read to the meeting's details in its conversation.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../lib/api";
import { getMeeting } from "./meetingApi";
import MeetingLinkPage from "./MeetingLinkPage";
import type { MeetingSnapshot } from "./meetingTypes";

vi.mock("./meetingApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./meetingApi")>()),
  getMeeting: vi.fn(),
}));

const MEETING = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
const CHANNEL = "22222222-2222-4222-8222-222222222222";

const meeting: MeetingSnapshot = {
  id: MEETING,
  workspace_id: "w",
  organizer_user_id: "o",
  conversation: { kind: "channel", id: CHANNEL },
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

function Where() {
  const { pathname, search } = useLocation();
  return <output aria-label="where">{pathname + search}</output>;
}

function open(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/meet/:meetingId" element={<MeetingLinkPage />} />
        <Route path="*" element={null} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

const where = () => screen.getByRole("status", { name: "where" });

afterEach(() => vi.clearAllMocks());

describe("MeetingLinkPage", () => {
  it("moves to the meeting's details in its conversation", async () => {
    vi.mocked(getMeeting).mockResolvedValue(meeting);
    open(`/meet/${MEETING.toUpperCase()}`);
    expect(screen.getByText("Abrindo reunião…")).toBeInTheDocument();
    expect(await screen.findByText(`/chat/channel/${CHANNEL}?meeting=${MEETING}`)).toBe(where());
    expect(getMeeting).toHaveBeenCalledWith(MEETING, expect.any(AbortSignal));
  });

  it("says the same for a meeting the reader may not see as for a malformed id", async () => {
    vi.mocked(getMeeting).mockRejectedValue(new ApiRequestError(404, "not_found", ""));
    open(`/meet/${MEETING}`);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Esta reunião não está disponível para você.",
    );
    expect(screen.getByRole("link", { name: "Voltar para as conversas" })).toHaveAttribute(
      "href",
      "/chat",
    );

    vi.mocked(getMeeting).mockClear();
    open("/meet/nao-e-um-id");
    expect(screen.getAllByRole("alert").at(-1)).toHaveTextContent(
      "Esta reunião não está disponível para você.",
    );
    expect(getMeeting).not.toHaveBeenCalled();
  });

  it("says a meeting without a conversation has nowhere to open", async () => {
    vi.mocked(getMeeting).mockResolvedValue({ ...meeting, conversation: null });
    open(`/meet/${MEETING}`);
    expect(await screen.findByRole("alert")).toHaveTextContent("não está disponível");
  });

  it("offers a retry when the read failed for another reason", async () => {
    vi.mocked(getMeeting)
      .mockRejectedValueOnce(new ApiRequestError(503, "unavailable", ""))
      .mockResolvedValueOnce(meeting);
    open(`/meet/${MEETING}`);
    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível abrir a reunião.");
    fireEvent.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText(`/chat/channel/${CHANNEL}?meeting=${MEETING}`)).toBe(where());
  });
});
