/**
 * meetingCardModel tests (issue #1057): the card's phase, the single boundary
 * its timer waits for, and how its interval reads in each zone.
 */
import { describe, expect, it } from "vitest";

import {
  MEETING_STARTING_SOON_MS,
  meetingCardPhase,
  meetingCardWhen,
  meetingJoinOpen,
  meetingZoneLabel,
  minutesUntilStart,
  nextMeetingCardChange,
} from "./meetingCardModel";

const START = Date.parse("2026-11-03T13:00:00Z");
const END = Date.parse("2026-11-03T14:00:00Z");
const scheduled = {
  status: "scheduled" as const,
  starts_at: "2026-11-03T13:00:00Z",
  ends_at: "2026-11-03T14:00:00Z",
};
const MINUTE = 60_000;

describe("meetingCardPhase", () => {
  it.each([
    [START - MEETING_STARTING_SOON_MS - 1, "scheduled"],
    [START - MEETING_STARTING_SOON_MS, "starting_soon"],
    [START - 1, "starting_soon"],
    [START, "in_progress"],
    [END - 1, "in_progress"],
    [END, "ended"],
  ])("a scheduled meeting at %i is %s", (now, phase) => {
    expect(meetingCardPhase(scheduled, now)).toBe(phase);
  });

  it("follows the server's status whatever the clock says", () => {
    const early = START - 2 * MEETING_STARTING_SOON_MS;
    expect(meetingCardPhase({ ...scheduled, status: "cancelled" }, START)).toBe("cancelled");
    expect(meetingCardPhase({ ...scheduled, status: "ended" }, early)).toBe("ended");
    expect(meetingCardPhase({ ...scheduled, status: "in_progress" }, END + MINUTE)).toBe(
      "in_progress",
    );
  });
});

describe("countdown", () => {
  it("rounds the minutes left up and never says zero", () => {
    expect(minutesUntilStart(scheduled, START - MEETING_STARTING_SOON_MS)).toBe(15);
    expect(minutesUntilStart(scheduled, START - 14 * MINUTE - 1)).toBe(15);
    expect(minutesUntilStart(scheduled, START - 14 * MINUTE)).toBe(14);
    expect(minutesUntilStart(scheduled, START - 1_000)).toBe(1);
  });

  it("waits for exactly the next boundary, and for nothing once time cannot change it", () => {
    expect(nextMeetingCardChange(scheduled, START - 2 * MEETING_STARTING_SOON_MS)).toBe(
      START - MEETING_STARTING_SOON_MS,
    );
    expect(nextMeetingCardChange(scheduled, START - MEETING_STARTING_SOON_MS)).toBe(
      START - 14 * MINUTE,
    );
    expect(nextMeetingCardChange(scheduled, START - 30_000)).toBe(START);
    expect(nextMeetingCardChange(scheduled, START)).toBe(END);
    expect(nextMeetingCardChange(scheduled, END)).toBeNull();
    expect(nextMeetingCardChange({ ...scheduled, status: "cancelled" }, START)).toBeNull();
  });
});

describe("meetingCardWhen", () => {
  const now = Date.parse("2026-10-01T12:00:00Z");

  it("reads the interval in the given zone, the end as a time on the same day", () => {
    expect(meetingCardWhen(scheduled, "America/Sao_Paulo", now)).toEqual({
      start: "ter., 3 de nov., 10:00",
      end: "11:00",
    });
    expect(meetingCardWhen(scheduled, "Asia/Tokyo", now)).toEqual({
      start: "ter., 3 de nov., 22:00",
      end: "23:00",
    });
  });

  it("dates the end when the zone puts it on another day, and adds a year that is not this one", () => {
    expect(
      meetingCardWhen({ ...scheduled, ends_at: "2026-11-03T15:30:00Z" }, "Asia/Tokyo", now),
    ).toEqual({
      start: "ter., 3 de nov., 22:00",
      end: "qua., 4 de nov., 00:30",
    });
    const nextYear = { starts_at: "2027-01-05T13:00:00Z", ends_at: "2027-01-05T14:00:00Z" };
    expect(meetingCardWhen(nextYear, "America/Sao_Paulo", now).start).toBe(
      "ter., 5 de jan. de 2027, 10:00",
    );
  });
});

describe("meetingZoneLabel", () => {
  it("names the zone with its offset at that instant", () => {
    expect(meetingZoneLabel("America/Sao_Paulo", scheduled.starts_at)).toBe(
      "America/Sao Paulo (GMT-3)",
    );
    expect(meetingZoneLabel("Europe/Berlin", "2026-07-01T10:00:00Z")).toBe("Europe/Berlin (GMT+2)");
  });
});

// Issue #1060: the reader's join window, as the server told it.
describe("join window", () => {
  const window = { join_opens_at: "2026-11-03T12:00:00Z", join_closes_at: "2026-11-03T14:30:00Z" };
  const OPENS = Date.parse(window.join_opens_at);
  const CLOSES = Date.parse(window.join_closes_at);

  it("is open from its first instant until just before it closes", () => {
    expect(meetingJoinOpen(window, OPENS - 1)).toBe(false);
    expect(meetingJoinOpen(window, OPENS)).toBe(true);
    expect(meetingJoinOpen(window, CLOSES - 1)).toBe(true);
    expect(meetingJoinOpen(window, CLOSES)).toBe(false);
  });

  it("is never open without a window", () => {
    expect(meetingJoinOpen({}, START)).toBe(false);
    expect(meetingJoinOpen({ join_opens_at: window.join_opens_at }, START)).toBe(false);
  });

  it("wakes the card at its edges as well as at the phases", () => {
    const meeting = { ...scheduled, ...window };
    // A host's window opens before the countdown does.
    expect(nextMeetingCardChange(meeting, OPENS - 60_000)).toBe(OPENS);
    expect(nextMeetingCardChange(meeting, OPENS)).toBe(START - MEETING_STARTING_SOON_MS);
    // After the end, the grace is the only thing left to wait for.
    expect(nextMeetingCardChange(meeting, END)).toBe(CLOSES);
    expect(nextMeetingCardChange(meeting, CLOSES)).toBeNull();
    // A cancelled meeting's window still closes; nothing else moves.
    expect(nextMeetingCardChange({ ...meeting, status: "cancelled" }, END)).toBe(CLOSES);
  });
});
