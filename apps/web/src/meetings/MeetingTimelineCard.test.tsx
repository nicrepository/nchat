/**
 * MeetingTimelineCard tests (issue #1057).
 *
 * The view the card renders is controlled directly: what the store does with
 * reads and hints is meetingRealtime's suite. These prove what each view looks
 * like, that a change of view changes the same card, that the countdown moves
 * at its boundaries without polling, and that the actions follow the phase.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Message } from "../chat/chatTypes";
import MeetingTimelineCard from "./MeetingTimelineCard";
import { MeetingCardActionsContext, type MeetingCardActions } from "./meetingCardActions";
import { viewerTimeZone } from "./meetingCardModel";
import type { MeetingView } from "./meetingRealtime";
import type { MeetingSnapshot } from "./meetingTypes";
import { useMeeting } from "./useMeeting";

vi.mock("./useMeeting", () => ({ useMeeting: vi.fn() }));
vi.mock("./meetingCardModel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./meetingCardModel")>()),
  viewerTimeZone: vi.fn(() => "America/Sao_Paulo"),
}));

const MEETING = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
const useMeetingMock = vi.mocked(useMeeting);
const viewerZoneMock = vi.mocked(viewerTimeZone);

const anchor = (overrides: Partial<Message> = {}): Message =>
  ({
    id: "msg-meeting",
    senderId: "organizer",
    senderDisplayName: "Ana Lima",
    senderEmail: "",
    kind: "system",
    eventType: "meeting_scheduled",
    eventPayload: { meetingId: MEETING },
    bodyText: "",
    bodyFormat: 1,
    isRemoved: false,
    status: "active",
    createdAt: "2026-11-01T10:00:00Z",
    updatedAt: "2026-11-01T10:00:00Z",
    ...overrides,
  }) as Message;

function snapshot(overrides: Partial<MeetingSnapshot> = {}): MeetingSnapshot {
  return {
    id: MEETING,
    workspace_id: "11111111-1111-4111-8111-111111111111",
    organizer_user_id: "organizer",
    conversation: { kind: "channel", id: "22222222-2222-4222-8222-222222222222" },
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
    participant_count: 3,
    ...overrides,
  };
}

let view: MeetingView;

function showing(next: MeetingView) {
  view = next;
}

function renderCard(actions: MeetingCardActions = {}, viewerId = "reader") {
  const setMessageRef = vi.fn();
  const utils = render(
    <MeetingCardActionsContext.Provider value={actions}>
      <MeetingTimelineCard
        message={anchor()}
        meetingId={MEETING}
        scope="channel"
        viewerId={viewerId}
        setMessageRef={setMessageRef}
      />
    </MeetingCardActionsContext.Provider>,
  );
  const rerender = () =>
    utils.rerender(
      <MeetingCardActionsContext.Provider value={actions}>
        <MeetingTimelineCard
          message={anchor()}
          meetingId={MEETING}
          scope="channel"
          viewerId={viewerId}
          setMessageRef={setMessageRef}
        />
      </MeetingCardActionsContext.Provider>,
    );
  return { ...utils, rerender, setMessageRef };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-11-01T12:00:00Z"));
  showing({ state: "ready", meeting: snapshot() });
  useMeetingMock.mockImplementation(() => view);
  viewerZoneMock.mockReturnValue("America/Sao_Paulo");
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("MeetingTimelineCard", () => {
  it("shows the meeting from the authorized read, with semantic times", () => {
    const { setMessageRef } = renderCard();

    const card = screen.getByRole("article", { name: "Planejamento" });
    expect(card).toHaveAttribute("data-message-id", "msg-meeting");
    expect(card).toHaveTextContent("Ana Lima agendou uma reunião");
    expect(screen.getByText("Agendada")).toBeInTheDocument();
    expect(screen.getByText("ter., 3 de nov., 10:00").closest("time")).toHaveAttribute(
      "dateTime",
      "2026-11-03T13:00:00Z",
    );
    expect(screen.getByText("11:00").closest("time")).toHaveAttribute(
      "dateTime",
      "2026-11-03T14:00:00Z",
    );
    expect(screen.getByText("Fuso: America/Sao Paulo (GMT-3)")).toBeInTheDocument();
    expect(screen.getByText("3 participantes")).toBeInTheDocument();
    expect(useMeetingMock).toHaveBeenCalledWith(MEETING);
    expect(setMessageRef).toHaveBeenCalledWith("msg-meeting", card);
  });

  it("says who scheduled it from the reader's point of view", () => {
    renderCard({}, "organizer");
    expect(screen.getByRole("article")).toHaveTextContent("Você agendou uma reunião");
  });

  it("gives a reader in another zone both their own time and the meeting's", () => {
    viewerZoneMock.mockReturnValue("Asia/Tokyo");
    renderCard();
    expect(screen.getByText("ter., 3 de nov., 22:00")).toBeInTheDocument();
    expect(screen.getByText("(seu horário)")).toBeInTheDocument();
    expect(
      screen.getByText(
        "ter., 3 de nov., 10:00 – 11:00 no fuso da reunião, America/Sao Paulo (GMT-3)",
      ),
    ).toBeInTheDocument();
  });

  it("an edit changes the same card, and a cancellation stays in it as history", () => {
    const { rerender } = renderCard();
    showing({ state: "ready", meeting: snapshot({ title: "Planejamento Q4", version: 2 }) });
    rerender();
    expect(screen.getAllByTestId("meeting-card")).toHaveLength(1);
    expect(screen.getByRole("article", { name: "Planejamento Q4" })).toBeInTheDocument();

    showing({
      state: "ready",
      meeting: snapshot({ title: "Planejamento Q4", status: "cancelled", version: 3 }),
    });
    rerender();
    expect(screen.getAllByTestId("meeting-card")).toHaveLength(1);
    expect(screen.getByText("Cancelada")).toBeInTheDocument();
    expect(screen.getByText("Planejamento Q4")).toHaveClass("meeting-card__title--cancelled");
  });

  it("states what it is while loading, and says nothing about a meeting it may not see", () => {
    showing({ state: "loading", meeting: null });
    const { rerender } = renderCard();
    const card = screen.getByRole("article", { name: "Ana Lima agendou uma reunião" });
    expect(card).toHaveAttribute("aria-busy", "true");
    expect(card).toHaveTextContent("Carregando reunião…");

    showing({ state: "unavailable", meeting: null });
    rerender();
    expect(card).toHaveAttribute("aria-busy", "false");
    expect(card).toHaveTextContent("Esta reunião não está disponível para você.");
    expect(card).not.toHaveTextContent("Planejamento");
    expect(card.querySelector("time")).toBeNull();
  });

  it("keeps the last confirmed meeting when a refresh fails, and says so", () => {
    showing({ state: "error", meeting: null });
    const { rerender } = renderCard();
    expect(screen.getByRole("article")).toHaveTextContent("Não foi possível carregar a reunião.");

    showing({ state: "error", meeting: snapshot() });
    rerender();
    expect(screen.getByRole("article", { name: "Planejamento" })).toHaveTextContent(
      "Não foi possível atualizar a reunião.",
    );
  });

  it("counts one participant in the singular and omits a count the server did not send", () => {
    showing({ state: "ready", meeting: snapshot({ participant_count: 1 }) });
    const { rerender } = renderCard();
    expect(screen.getByText("1 participante")).toBeInTheDocument();

    showing({ state: "ready", meeting: snapshot({ participant_count: undefined }) });
    rerender();
    expect(screen.queryByText(/participante/)).toBeNull();
  });

  // Issue #1059: how the roster answered, and the reader's own question.
  it("summarizes the answers and asks a participant theirs", () => {
    showing({
      state: "ready",
      meeting: snapshot({
        rsvp_summary: { accepted: 4, tentative: 0, declined: 0, pending: 1 },
        capabilities: ["meeting:rsvp"],
        viewer_rsvp: "accepted",
      }),
    });
    renderCard();
    const card = screen.getByRole("article");
    expect(card).toHaveTextContent("4 confirmados · 1 pendente");
    expect(screen.getByRole("group", { name: "Você vai participar?" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Vou", pressed: true })).toBeInTheDocument();
  });

  it("does not ask the organizer, nor anyone the server does not let answer", () => {
    renderCard();
    expect(screen.queryByRole("group", { name: "Você vai participar?" })).toBeNull();
  });

  it("counts down at its boundaries and then starts, with one timer and no polling", () => {
    vi.setSystemTime(Date.parse("2026-11-03T12:44:00Z"));
    renderCard();
    expect(screen.getByText("Agendada")).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(1);

    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByText("Começa em 15 min")).toBeInTheDocument();
    // Each boundary re-renders, and the render arms the next one.
    for (let minute = 0; minute < 13; minute++) act(() => vi.advanceTimersByTime(60_000));
    act(() => vi.advanceTimersByTime(59_999));
    expect(screen.getByText("Começa em 2 min")).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(1);
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByText("Começa em 1 min")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByText("Em andamento")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(60 * 60_000));
    expect(screen.getByText("Encerrada")).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for nothing once only the server can change it", () => {
    showing({ state: "ready", meeting: snapshot({ status: "cancelled" }) });
    renderCard();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("re-evaluates at once when an edit moves the meeting onto the reader's clock", () => {
    const { rerender } = renderCard();
    showing({
      state: "ready",
      meeting: snapshot({
        starts_at: "2026-11-01T11:30:00Z",
        ends_at: "2026-11-01T12:30:00Z",
        version: 2,
      }),
    });
    rerender();
    act(() => vi.advanceTimersByTime(0));
    expect(screen.getByText("Em andamento")).toBeInTheDocument();
  });

  describe("actions", () => {
    it("offers nothing nobody provides", () => {
      vi.setSystemTime(Date.parse("2026-11-03T13:10:00Z"));
      renderCard();
      expect(screen.queryByRole("button")).toBeNull();
    });

    // Issue #1060: Entrar follows the window the server told this reader, and
    // the card's one timer wakes at its edges — never by polling.
    it("offers details while readable, and entry only inside the reader's join window", () => {
      const openDetails = vi.fn();
      const join = vi.fn();
      const window = {
        join_opens_at: "2026-11-03T12:00:00Z",
        join_closes_at: "2026-11-03T14:30:00Z",
      };
      showing({ state: "ready", meeting: snapshot(window) });
      const { rerender } = renderCard({ openDetails, join });
      expect(screen.queryByRole("button", { name: /Entrar/ })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Detalhes da reunião Planejamento" }));
      expect(openDetails).toHaveBeenCalledWith(MEETING);

      // A host's window opens an hour early, before the countdown: the timer
      // is armed for that edge.
      act(() => vi.setSystemTime(Date.parse("2026-11-03T11:59:59Z")));
      showing({ state: "ready", meeting: snapshot({ ...window, version: 2 }) });
      rerender();
      act(() => vi.advanceTimersByTime(0));
      expect(screen.queryByRole("button", { name: /Entrar/ })).toBeNull();
      act(() => vi.advanceTimersByTime(1_000));
      fireEvent.click(screen.getByRole("button", { name: "Entrar na reunião Planejamento" }));
      expect(join).toHaveBeenCalledWith(MEETING);

      // Past the end, until the grace closes.
      act(() => vi.setSystemTime(Date.parse("2026-11-03T14:29:59Z")));
      showing({ state: "ready", meeting: snapshot({ ...window, version: 3 }) });
      rerender();
      act(() => vi.advanceTimersByTime(0));
      expect(screen.getByRole("button", { name: /Entrar/ })).toBeInTheDocument();
      act(() => vi.advanceTimersByTime(1_000));
      expect(screen.queryByRole("button", { name: /Entrar/ })).toBeNull();
    });

    it("offers no entry without a window, whatever the time", () => {
      act(() => vi.setSystemTime(Date.parse("2026-11-03T13:10:00Z")));
      renderCard({ join: vi.fn() });
      expect(screen.queryByRole("button", { name: /Entrar/ })).toBeNull();
    });

    it("offers nothing about a meeting the reader cannot see", () => {
      showing({ state: "unavailable", meeting: null });
      renderCard({ openDetails: vi.fn(), join: vi.fn() });
      expect(screen.queryByRole("button")).toBeNull();
    });
  });
});
