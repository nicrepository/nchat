/**
 * meetingDetailsModel tests (issue #1058): the details decide nothing about the
 * domain, so what is tested here is translation — a meeting into the form, the
 * form back into the smallest PATCH, and the server's answers into words.
 */
import { describe, expect, it } from "vitest";

import { ApiRequestError } from "../lib/api";
import {
  canMeeting,
  draftFromMeeting,
  isStaleMeetingVersion,
  meetingConversationLabel,
  meetingDetailsError,
  meetingDetailsHref,
  meetingDurationText,
  meetingIdFromParam,
  meetingPatch,
  rsvpSummaryText,
} from "./meetingDetailsModel";
import type { MeetingSnapshot } from "./meetingTypes";

const MEETING = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
const CHANNEL = "22222222-2222-4222-8222-222222222222";

function snapshot(overrides: Partial<MeetingSnapshot> = {}): MeetingSnapshot {
  return {
    id: MEETING,
    workspace_id: "11111111-1111-4111-8111-111111111111",
    organizer_user_id: "organizer",
    conversation: { kind: "channel", id: CHANNEL },
    title: "Planejamento",
    description: "Pauta",
    starts_at: "2026-11-03T13:00:00Z",
    ends_at: "2026-11-03T14:00:00Z",
    timezone: "America/Sao_Paulo",
    join_policy: "invited_only",
    status: "scheduled",
    version: 4,
    created_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-01T10:00:00Z",
    ...overrides,
  };
}

describe("canMeeting", () => {
  it("grants only what the server listed, and nothing when it listed nothing", () => {
    const meeting = snapshot({ capabilities: ["meeting:update"] });
    expect(canMeeting(meeting, "meeting:update")).toBe(true);
    expect(canMeeting(meeting, "meeting:cancel")).toBe(false);
    // A server from before #1058 sends no list: no action is offered.
    expect(canMeeting(snapshot(), "meeting:update")).toBe(false);
  });
});

describe("draftFromMeeting", () => {
  it("reads the civil start in the meeting's own zone and a preset duration", () => {
    expect(draftFromMeeting(snapshot())).toMatchObject({
      title: "Planejamento",
      description: "Pauta",
      date: "2026-11-03",
      time: "10:00",
      timezone: "America/Sao_Paulo",
      duration: "60",
      customDuration: "",
      occurrence: "",
      joinPolicy: "invited_only",
    });
  });

  it("keeps a length no preset has as a custom duration", () => {
    const draft = draftFromMeeting(snapshot({ ends_at: "2026-11-03T14:40:00Z" }));
    expect(draft).toMatchObject({ duration: "custom", customDuration: "100" });
  });

  it("keeps which occurrence of a repeated hour the meeting is", () => {
    // New York falls back on 2026-11-01: 01:30 happens at -04:00 and at -05:00.
    const zone = { timezone: "America/New_York" };
    const first = snapshot({
      ...zone,
      starts_at: "2026-11-01T05:30:00Z",
      ends_at: "2026-11-01T06:00:00Z",
    });
    const second = snapshot({
      ...zone,
      starts_at: "2026-11-01T06:30:00Z",
      ends_at: "2026-11-01T07:00:00Z",
    });
    expect(draftFromMeeting(first)).toMatchObject({ time: "01:30", occurrence: "earlier" });
    expect(draftFromMeeting(second)).toMatchObject({ time: "01:30", occurrence: "later" });
    // An untouched edit of either changes nothing.
    for (const meeting of [first, second]) {
      const draft = draftFromMeeting(meeting);
      expect(meetingPatch(draft, draft)).toEqual({});
    }
  });
});

describe("meetingPatch", () => {
  const baseline = draftFromMeeting(snapshot());

  it("sends nothing for an untouched form, or one changed only in whitespace", () => {
    expect(meetingPatch(baseline, baseline)).toEqual({});
    expect(meetingPatch(baseline, { ...baseline, title: "  Planejamento\n" })).toEqual({});
  });

  it("sends only the text fields that changed, normalized", () => {
    expect(meetingPatch(baseline, { ...baseline, title: " Revisão " })).toEqual({
      title: "Revisão",
    });
    expect(meetingPatch(baseline, { ...baseline, description: "" })).toEqual({ description: "" });
    expect(meetingPatch(baseline, { ...baseline, joinPolicy: "conversation_members" })).toEqual({
      join_policy: "conversation_members",
    });
  });

  it("sends the interval when any part of when changed, and the zone only when it did", () => {
    expect(meetingPatch(baseline, { ...baseline, time: "11:15" })).toEqual({
      starts_at: "2026-11-03T14:15:00Z",
      ends_at: "2026-11-03T15:15:00Z",
    });
    expect(meetingPatch(baseline, { ...baseline, duration: "30" })).toEqual({
      starts_at: "2026-11-03T13:00:00Z",
      ends_at: "2026-11-03T13:30:00Z",
    });
    // The same civil time in another zone is another instant.
    expect(meetingPatch(baseline, { ...baseline, timezone: "UTC" })).toEqual({
      starts_at: "2026-11-03T10:00:00Z",
      ends_at: "2026-11-03T11:00:00Z",
      timezone: "UTC",
    });
  });
});

describe("words", () => {
  it("summarizes only the answers someone gave", () => {
    expect(rsvpSummaryText({ accepted: 2, tentative: 0, declined: 1, pending: 4 })).toBe(
      "2 confirmaram · 1 recusou · 4 sem resposta",
    );
    expect(rsvpSummaryText({ accepted: 1, tentative: 2, declined: 0, pending: 0 })).toBe(
      "1 confirmou · 2 talvez",
    );
    expect(rsvpSummaryText({ accepted: 0, tentative: 0, declined: 0, pending: 0 })).toBe(
      "Ninguém na lista de participantes",
    );
  });

  it("gives the length in hours and minutes", () => {
    expect(
      meetingDurationText({ starts_at: "2026-11-03T13:00:00Z", ends_at: "2026-11-03T13:45:00Z" }),
    ).toBe("45 min");
    expect(
      meetingDurationText({ starts_at: "2026-11-03T13:00:00Z", ends_at: "2026-11-03T15:00:00Z" }),
    ).toBe("2 h");
    expect(
      meetingDurationText({ starts_at: "2026-11-03T13:00:00Z", ends_at: "2026-11-03T14:30:00Z" }),
    ).toBe("1 h 30 min");
  });

  it("names the conversation as the reader's list does", () => {
    const channels = [{ id: CHANNEL, name: "produto" }];
    const dms = [
      { id: "dm-1", name: "Bruno", type: "1:1" },
      { id: "dm-2", name: "Squad", type: "group" },
    ];
    expect(meetingConversationLabel(snapshot(), channels, dms)).toBe("Canal #produto");
    expect(meetingConversationLabel(snapshot(), [], dms)).toBe("Canal indisponível para você");
    const dm = (id: string) => snapshot({ conversation: { kind: "dm", id } });
    expect(meetingConversationLabel(dm("dm-1"), channels, dms)).toBe("Conversa direta com Bruno");
    expect(meetingConversationLabel(dm("dm-2"), channels, dms)).toBe("Grupo Squad");
    expect(meetingConversationLabel(dm("dm-9"), channels, dms)).toBe(
      "Conversa indisponível para você",
    );
    expect(meetingConversationLabel(snapshot({ conversation: null }), channels, dms)).toBe(
      "Sem conversa vinculada",
    );
  });
});

describe("links", () => {
  it("opens the details in the meeting's conversation", () => {
    expect(meetingDetailsHref(snapshot())).toBe(`/chat/channel/${CHANNEL}?meeting=${MEETING}`);
    expect(meetingDetailsHref(snapshot({ conversation: null }))).toBeNull();
  });

  it("opens only a meeting id, whatever else the link carries", () => {
    expect(meetingIdFromParam(MEETING.toUpperCase())).toBe(MEETING);
    for (const value of [null, "", "not-a-uuid", `${MEETING}x`, "../meetings"])
      expect(meetingIdFromParam(value)).toBeNull();
  });
});

describe("errors", () => {
  it("tells a stale version apart from every other refusal", () => {
    expect(isStaleMeetingVersion(new ApiRequestError(412, "stale_version", ""))).toBe(true);
    expect(isStaleMeetingVersion(new ApiRequestError(409, "conflict", ""))).toBe(false);
    expect(isStaleMeetingVersion(new Error("network"))).toBe(false);
  });

  it("explains each refusal of an edit or a cancellation", () => {
    const say = (status: number) => meetingDetailsError(new ApiRequestError(status, "x", ""));
    expect(say(409)).toMatch(/encerrada ou cancelada/);
    expect(say(403)).toMatch(/permissão/);
    expect(say(404)).toMatch(/não está mais disponível/);
    expect(say(400)).toMatch(/Revise os campos/);
    expect(say(503)).toMatch(/Verifique sua conexão/);
    expect(meetingDetailsError(new TypeError("offline"))).toMatch(/Verifique sua conexão/);
    // What scheduling already words, it keeps.
    expect(say(429)).toMatch(/Muitas solicitações/);
  });
});
