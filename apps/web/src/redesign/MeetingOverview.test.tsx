import { render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { meetingRoster } from "../meetings/meetingApi";
import MeetingDetailsDialog from "../meetings/MeetingDetailsDialog";
import type { MeetingRosterEntry, MeetingSnapshot } from "../meetings/meetingTypes";
import { setRedesign } from "./appearance";

const meeting: MeetingSnapshot = {
  id: "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d",
  workspace_id: "11111111-1111-4111-8111-111111111111",
  organizer_user_id: "ana",
  conversation: { kind: "channel", id: "22222222-2222-4222-8222-222222222222" },
  title: "Planejamento",
  description: "",
  starts_at: "2027-03-01T13:00:00Z",
  ends_at: "2027-03-01T14:00:00Z",
  timezone: "America/Sao_Paulo",
  join_policy: "invited_only",
  status: "scheduled",
  version: 1,
  created_at: "2026-11-01T10:00:00Z",
  updated_at: "2026-11-01T10:00:00Z",
  participant_count: 4,
  rsvp_summary: { accepted: 1, tentative: 1, declined: 1, pending: 1 },
  organizer_name: "Ana Souza",
  capabilities: [],
};

vi.mock("../meetings/useMeeting", () => ({
  useMeeting: () => ({ state: "ready", meeting }),
}));
vi.mock("../meetings/meetingRealtime", () => ({ refreshMeeting: vi.fn() }));
vi.mock("../meetings/meetingApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../meetings/meetingApi")>()),
  meetingRoster: vi.fn(),
}));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});
beforeEach(() => setRedesign(true));
afterEach(() => setRedesign(false));

it("shows the day first and each person's answer as an icon with its word", async () => {
  const person = (name: string, rsvp: MeetingRosterEntry["rsvp"]) =>
    ({ user_id: name, display_name: name, role: "attendee", rsvp }) as MeetingRosterEntry;
  vi.mocked(meetingRoster).mockResolvedValue({
    items: [
      { ...person("Ana", "accepted"), role: "organizer" },
      person("Bia", "tentative"),
      person("Caio", "declined"),
      person("Duda", "pending"),
    ],
  } as Awaited<ReturnType<typeof meetingRoster>>);
  render(
    <MeetingDetailsDialog
      meetingId={meeting.id}
      conversationLabel={() => "Canal #produto"}
      onClose={vi.fn()}
    />,
  );
  await screen.findByText("Duda");
  const dialog = screen.getByRole("dialog");
  expect(dialog.querySelector(".meeting-overview__day")).toHaveTextContent(/mar\.1/);
  expect(screen.getByText("Organização: Ana Souza")).toBeInTheDocument();
  const answers = [...dialog.querySelectorAll(".meeting-answer")].map((node) => node.textContent);
  expect(answers).toEqual([
    expect.stringMatching(/^check_circle./),
    expect.stringMatching(/^help./),
    expect.stringMatching(/^cancel./),
    expect.stringMatching(/^schedule./),
  ]);
});
