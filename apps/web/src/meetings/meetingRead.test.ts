/**
 * Issue #1056: the authorized read the realtime store converges through.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { refresh } from "../auth/authApi";
import { ApiRequestError } from "../lib/api";
import { _resetState } from "../lib/authClient";
import { setTokens } from "../lib/authSession";
import { getMeeting, isMeetingSnapshot } from "./meetingApi";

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
  version: 1,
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

describe("getMeeting", () => {
  it("reads one meeting with the session's bearer and the caller's signal", async () => {
    network.mockResolvedValue(respond({ data: meeting }));
    const controller = new AbortController();

    await expect(getMeeting(ID, controller.signal)).resolves.toEqual(meeting);

    const [url, init] = network.mock.calls[0];
    expect(url).toBe(`/api/chat/meetings/${ID}`);
    expect(init.method ?? "GET").toBe("GET");
    expect(init.signal).toBe(controller.signal);
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer test-meeting-token");
  });

  it("surfaces 404 as an ApiRequestError the store reads as unavailable", async () => {
    network.mockResolvedValue(respond({ error: { code: "not_found", message: "not found" } }, 404));
    await expect(getMeeting(ID, new AbortController().signal)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("refuses a response that is not this meeting", async () => {
    network.mockResolvedValue(respond({ data: { ...meeting, id: "another" } }));
    const error = await getMeeting(ID, new AbortController().signal).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiRequestError);
    expect(error).toMatchObject({ status: 0, code: "invalid_response" });
  });
});

describe("isMeetingSnapshot", () => {
  it("accepts the server representation, a null conversation and any id casing", () => {
    expect(isMeetingSnapshot(meeting, ID.toUpperCase())).toBe(true);
    expect(isMeetingSnapshot({ ...meeting, conversation: null }, ID)).toBe(true);
  });

  // Issue #1057: the roster size is optional, for a server from before it.
  it("accepts a participant count, or none at all", () => {
    expect(isMeetingSnapshot({ ...meeting, participant_count: 0 }, ID)).toBe(true);
    expect(isMeetingSnapshot({ ...meeting, participant_count: 12 }, ID)).toBe(true);
    expect(isMeetingSnapshot({ ...meeting, participant_count: undefined }, ID)).toBe(true);
  });

  it.each([
    ["no object", null],
    ["unknown status", { ...meeting, status: "deleted" }],
    ["unknown policy", { ...meeting, join_policy: "public" }],
    ["zero version", { ...meeting, version: 0 }],
    ["fractional version", { ...meeting, version: 1.5 }],
    ["unknown conversation kind", { ...meeting, conversation: { kind: "user", id: "c" } }],
    ["empty conversation id", { ...meeting, conversation: { kind: "dm", id: "" } }],
    ["missing title", { ...meeting, title: undefined }],
    ["numeric start", { ...meeting, starts_at: 1 }],
    ["negative participant count", { ...meeting, participant_count: -1 }],
    ["fractional participant count", { ...meeting, participant_count: 1.5 }],
    ["textual participant count", { ...meeting, participant_count: "3" }],
  ])("refuses %s", (_name, value) => {
    expect(isMeetingSnapshot(value, ID)).toBe(false);
  });
});
