/**
 * Issue #1058: what the details send and what they accept back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { refresh } from "../auth/authApi";
import { _resetState } from "../lib/authClient";
import { setTokens } from "../lib/authSession";
import {
  cancelMeeting,
  isMeetingSnapshot,
  meetingRoster,
  setMeetingRSVP,
  updateMeeting,
} from "./meetingApi";

vi.mock("../auth/authApi", async (original) => ({
  ...(await original<typeof import("../auth/authApi")>()),
  refresh: vi.fn(),
}));

const ID = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
const meeting = {
  id: ID,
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
  version: 5,
  created_at: "2026-11-01T10:00:00Z",
  updated_at: "2026-11-01T10:00:00Z",
};

const network = vi.fn();
beforeEach(() => {
  _resetState();
  vi.mocked(refresh).mockReset();
  setTokens("test-meeting-token");
  vi.stubGlobal("fetch", network);
  network.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

const respond = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("updateMeeting and cancelMeeting", () => {
  it("patches only the given fields against the version the reader saw", async () => {
    network.mockResolvedValue(respond({ data: { ...meeting, title: "Revisão" } }));
    await expect(updateMeeting(ID, 4, { title: "Revisão" })).resolves.toMatchObject({
      title: "Revisão",
    });
    const [url, init] = network.mock.calls[0];
    expect(url).toBe(`/api/chat/meetings/${ID}`);
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body)).toEqual({ title: "Revisão" });
    const headers = new Headers(init.headers);
    expect(headers.get("If-Match")).toBe('"4"');
    expect(headers.get("Authorization")).toBe("Bearer test-meeting-token");
  });

  it("cancels with an empty body and the version", async () => {
    network.mockResolvedValue(respond({ data: { ...meeting, status: "cancelled" } }));
    await expect(cancelMeeting(ID, 5)).resolves.toMatchObject({ status: "cancelled" });
    const [url, init] = network.mock.calls[0];
    expect(url).toBe(`/api/chat/meetings/${ID}/cancel`);
    expect(init.method).toBe("POST");
    expect(init.body).toBe("{}");
    expect(new Headers(init.headers).get("If-Match")).toBe('"5"');
  });

  it("surfaces a stale version as 412 and never replays it after a token refresh", async () => {
    network.mockResolvedValueOnce(
      respond({ error: { code: "stale_version", message: "stale" } }, 412),
    );
    await expect(updateMeeting(ID, 4, { title: "x" })).rejects.toMatchObject({ status: 412 });
    network.mockResolvedValueOnce(respond({ error: { code: "unauthorized", message: "x" } }, 401));
    vi.mocked(refresh).mockResolvedValue({
      accessToken: "rotated",
      tokenType: "Bearer",
      expiresIn: 300,
    });
    await expect(cancelMeeting(ID, 5)).rejects.toMatchObject({ status: 401 });
    expect(network).toHaveBeenCalledTimes(2);
  });

  it("refuses an answer about another meeting", async () => {
    network.mockResolvedValue(respond({ data: { ...meeting, id: "another" } }));
    await expect(updateMeeting(ID, 4, { title: "x" })).rejects.toMatchObject({
      code: "invalid_response",
    });
  });
});

describe("what a read adds for the details", () => {
  it("accepts the fields absent, from an older server", () => {
    expect(isMeetingSnapshot(meeting, ID)).toBe(true);
  });

  it("accepts them well formed", () => {
    const details = {
      ...meeting,
      rsvp_summary: { accepted: 1, tentative: 0, declined: 2, pending: 3 },
      organizer_name: "",
      capabilities: ["meeting:update", "meeting:join"],
      viewer_rsvp: "tentative",
      join_opens_at: "2026-11-03T12:45:00Z",
      join_closes_at: "2026-11-03T14:30:00Z",
    };
    expect(isMeetingSnapshot(details, ID)).toBe(true);
  });

  it.each([
    ["a summary missing an answer", { rsvp_summary: { accepted: 1, tentative: 0, declined: 0 } }],
    ["a negative count", { rsvp_summary: { accepted: -1, tentative: 0, declined: 0, pending: 0 } }],
    ["a summary that is not an object", { rsvp_summary: 3 }],
    ["an organizer that is not text", { organizer_name: 7 }],
    ["capabilities that are not a list", { capabilities: "meeting:update" }],
    ["a capability that is not text", { capabilities: [1] }],
    ["an own answer that is not one", { viewer_rsvp: "maybe" }],
    ["a join window edge that is not an instant", { join_opens_at: "soon" }],
    ["a join window edge that is not text", { join_closes_at: 5 }],
  ])("refuses %s", (_, field) => {
    expect(isMeetingSnapshot({ ...meeting, ...field }, ID)).toBe(false);
  });
});

describe("meetingRoster", () => {
  const person = {
    user_id: "u1",
    role: "attendee",
    rsvp: "pending",
    display_name: "Bruno",
    invited_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-01T10:00:00Z",
  };

  it("reads a page after the cursor, with the caller's signal", async () => {
    network.mockResolvedValue(respond({ data: { items: [person], next_cursor: "u1" } }));
    const controller = new AbortController();
    await expect(meetingRoster(ID, "u0", controller.signal)).resolves.toEqual({
      items: [person],
      next_cursor: "u1",
    });
    const [url, init] = network.mock.calls[0];
    expect(url).toBe(`/api/chat/meetings/${ID}/participants?limit=50&cursor=u0`);
    expect(init.signal).toBe(controller.signal);
  });

  it("says when there is no next page", async () => {
    network.mockResolvedValue(respond({ data: { items: [] } }));
    await expect(meetingRoster(ID, "", new AbortController().signal)).resolves.toEqual({
      items: [],
      next_cursor: undefined,
    });
    expect(network.mock.calls[0][0]).toBe(`/api/chat/meetings/${ID}/participants?limit=50`);
  });

  it.each([
    ["no items", {}],
    ["an unknown role", { items: [{ ...person, role: "owner" }] }],
    ["an unknown answer", { items: [{ ...person, rsvp: "maybe" }] }],
    ["a missing name", { items: [{ ...person, display_name: undefined }] }],
  ])("refuses %s", async (_, data) => {
    network.mockResolvedValue(respond({ data }));
    await expect(meetingRoster(ID, "", new AbortController().signal)).rejects.toMatchObject({
      code: "invalid_response",
    });
  });
});

describe("setMeetingRSVP (issue #1059)", () => {
  it("puts only the answer, for the session's own participant", async () => {
    network.mockResolvedValue(
      respond({ data: { user_id: "me", role: "attendee", rsvp: "declined" } }),
    );
    await expect(setMeetingRSVP(ID, "declined")).resolves.toBe("declined");
    const [url, init] = network.mock.calls[0];
    expect(url).toBe(`/api/chat/meetings/${ID}/rsvp`);
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body)).toEqual({ rsvp: "declined" });
    const headers = new Headers(init.headers);
    expect(headers.get("If-Match")).toBeNull();
    expect(headers.get("Content-Type")).toBe("application/json");
  });

  it("refuses an answer the server did not record", async () => {
    network.mockResolvedValue(respond({ data: { user_id: "me", rsvp: "accepted" } }));
    await expect(setMeetingRSVP(ID, "declined")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("never replays an answer under a refreshed identity", async () => {
    network.mockResolvedValue(respond({ error: { code: "unauthorized", message: "x" } }, 401));
    vi.mocked(refresh).mockResolvedValue({
      accessToken: "rotated",
      tokenType: "Bearer",
      expiresIn: 300,
    });
    await expect(setMeetingRSVP(ID, "accepted")).rejects.toMatchObject({ status: 401 });
    expect(network).toHaveBeenCalledTimes(1);
  });
});
