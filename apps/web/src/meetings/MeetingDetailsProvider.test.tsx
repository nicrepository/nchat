/**
 * MeetingDetailsProvider tests (issue #1058): the open meeting is the URL's
 * `?meeting=`, so a link, a refresh and leaving the conversation all do the
 * right thing, and closing hands focus back.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MeetingCardActionsContext, useMeetingCardActions } from "./meetingCardActions";
import MeetingDetailsProvider from "./MeetingDetailsProvider";

vi.mock("./MeetingDetailsDialog", () => ({
  default: ({
    meetingId,
    conversationLabel,
    onClose,
  }: {
    meetingId: string;
    conversationLabel: (meeting: unknown) => string;
    onClose: () => void;
  }) => (
    <div role="dialog" aria-label={`details ${meetingId}`}>
      <p>{conversationLabel({ conversation: { kind: "channel", id: "c1" } })}</p>
      <button type="button" onClick={onClose}>
        close
      </button>
    </div>
  ),
}));

const MEETING = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";

function Location() {
  const { pathname, search } = useLocation();
  return <output aria-label="location">{pathname + search}</output>;
}

function Card({ id = MEETING }: { id?: string }) {
  const { openDetails, join } = useMeetingCardActions();
  return (
    <article data-testid="meeting-card" data-meeting-id={id}>
      <button type="button" data-action="details" onClick={() => openDetails?.(id)}>
        Detalhes
      </button>
      {join && <span>join inherited</span>}
    </article>
  );
}

function renderAt(entry: string, card = <Card />) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <MeetingCardActionsContext.Provider value={{ join: vi.fn() }}>
        <MeetingDetailsProvider channels={[{ id: "c1", name: "produto" }]} dms={[]}>
          {card}
        </MeetingDetailsProvider>
      </MeetingCardActionsContext.Provider>
      <Location />
    </MemoryRouter>,
  );
}

const location = () => screen.getByRole("status", { name: "location" });

afterEach(() => vi.clearAllMocks());

describe("MeetingDetailsProvider", () => {
  it("opens from the card into the URL and closes back to the card", () => {
    renderAt("/chat/channel/c1?draft=1");
    const details = screen.getByRole("button", { name: "Detalhes" });
    details.focus();
    fireEvent.click(details);
    expect(screen.getByRole("dialog", { name: `details ${MEETING}` })).toBeInTheDocument();
    expect(location()).toHaveTextContent(`/chat/channel/c1?draft=1&meeting=${MEETING}`);
    expect(screen.getByText("Canal #produto")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(location()).toHaveTextContent("/chat/channel/c1?draft=1");
    expect(details).toHaveFocus();
  });

  it("opens from a link, lowercasing the id", () => {
    renderAt(`/chat/channel/c1?meeting=${MEETING.toUpperCase()}`);
    expect(screen.getByRole("dialog", { name: `details ${MEETING}` })).toBeInTheDocument();
  });

  it("opens nothing for a link that is not a meeting id", () => {
    renderAt("/chat/channel/c1?meeting=..%2Fadmin");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("hands focus to the card's Detalhes when the opener is gone", () => {
    const { rerender } = renderAt(`/chat/channel/c1?meeting=${MEETING}`, <></>);
    // The card scrolled back into the virtualized timeline as a new element.
    rerender(
      <MemoryRouter initialEntries={[`/chat/channel/c1?meeting=${MEETING}`]}>
        <MeetingDetailsProvider channels={[]} dms={[]}>
          <Card />
        </MeetingDetailsProvider>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "close" }));
    expect(screen.getByRole("button", { name: "Detalhes" })).toHaveFocus();
  });

  it("falls back to the card's Detalhes when what had focus was not an HTML control", () => {
    renderAt(
      "/chat/channel/c1",
      <>
        <svg data-testid="icon" tabIndex={0} />
        <Card />
      </>,
    );
    screen.getByTestId("icon").focus();
    fireEvent.click(screen.getByRole("button", { name: "Detalhes" }));
    fireEvent.click(screen.getByRole("button", { name: "close" }));
    expect(screen.getByRole("button", { name: "Detalhes" })).toHaveFocus();
  });

  it("keeps the actions it inherits, such as joining", () => {
    renderAt("/chat/channel/c1");
    expect(screen.getByText("join inherited")).toBeInTheDocument();
  });
});
