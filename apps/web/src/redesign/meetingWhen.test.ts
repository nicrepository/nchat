import { Temporal } from "@js-temporal/polyfill";
import { describe, expect, it } from "vitest";

import type { MeetingDraft } from "../meetings/meetingTypes";
import { dayShortcuts, intervalText, timezoneName } from "./meetingWhen";

const at = (iso: string) => Temporal.Instant.from(iso);
const draft = (patch: Partial<MeetingDraft>) =>
  ({
    title: "Daily",
    description: "",
    date: "2026-12-18",
    time: "10:00",
    timezone: "America/Sao_Paulo",
    duration: "45",
    customDuration: "",
    occurrence: "",
    joinPolicy: "invited_only",
    participants: [],
    inviteAll: false,
    ...patch,
  }) satisfies MeetingDraft;

describe("when a meeting is, in the redesign", () => {
  it("counts the days where the meeting happens", () => {
    // Thursday night in São Paulo, already Friday in Tokyo.
    const now = at("2026-12-18T01:00:00Z");
    expect(dayShortcuts("America/Sao_Paulo", now)).toEqual([
      ["Hoje", "2026-12-17"],
      ["Amanhã", "2026-12-18"],
      ["Segunda", "2026-12-21"],
    ]);
    expect(dayShortcuts("Asia/Tokyo", now)[0]).toEqual(["Hoje", "2026-12-18"]);
  });

  it("offers Monday once: on Sunday it is Amanhã, on Monday it is the next one", () => {
    expect(dayShortcuts("UTC", at("2026-12-20T12:00:00Z")).map(([name]) => name)).toEqual([
      "Hoje",
      "Amanhã",
    ]);
    expect(dayShortcuts("UTC", at("2026-12-21T12:00:00Z"))[2]).toEqual(["Segunda", "2026-12-28"]);
  });

  it("calls the timezone by its common name", () => {
    expect(timezoneName("America/Sao_Paulo", Date.UTC(2026, 11, 18))).toBe(
      "Horário de Brasília (GMT-3)",
    );
    expect(timezoneName("Etc/GMT+5", Date.UTC(2026, 11, 18))).toBe("GMT-5");
  });

  it("says the interval, and nothing while there is none", () => {
    const now = Date.UTC(2026, 11, 17);
    expect(intervalText(draft({}), now)).toEqual({
      full: "sex., 18 de dez., 10:00 às 10:45",
      end: "10:45",
    });
    expect(intervalText(draft({ date: "" }), now)).toBeNull();
    // 02:30 does not exist that night in New York.
    expect(
      intervalText(draft({ date: "2027-03-14", time: "02:30", timezone: "America/New_York" }), now),
    ).toBeNull();
  });
});
