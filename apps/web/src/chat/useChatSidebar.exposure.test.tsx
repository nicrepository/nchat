import { act, renderHook } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../lib/api";
import { clearTokens, setTokens } from "../lib/authSession";
import { EXPOSURE_WINDOW_MS } from "./exposureWriter";
import { useChatSidebar } from "./useChatSidebar";

const { fetchSidebar, record, markRead, socket } = vi.hoisted(() => ({
  fetchSidebar: vi.fn(),
  record: vi.fn(),
  markRead: vi.fn(),
  socket: { onSubscribed: null as (() => void) | null },
}));
vi.mock("./chatApi", () => ({
  fetchSidebarData: fetchSidebar,
  recordExposures: record,
  markConversationRead: markRead,
}));
vi.mock("./useChatWebSocket", () => ({
  useChatWebSocket: ({ onSubscribed }: { onSubscribed: () => void }) => {
    socket.onSubscribed = onSubscribed;
    return { toggleReaction: vi.fn() };
  },
}));

const KEY = "nchat.chat.pending-exposures.v1";
const target = { kind: "channel" as const, targetId: "c-1" };
const sidebar = (context?: string, user = "user-a", workspace = "workspace-1") => ({
  currentUserId: user,
  workspaceId: workspace,
  preciseReadCursor: true,
  exposureContexts: new Map(context ? [["channel:c-1", context]] : []),
  channels: [{ id: "c-1", name: "C", type: "public", canWrite: true, unreadCount: 3 }],
  dms: [],
  categories: [],
});

const elapse = (ms = EXPOSURE_WINDOW_MS) =>
  act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

async function ready() {
  const hook = renderHook(() => useChatSidebar(), {
    wrapper: ({ children }: PropsWithChildren) => <MemoryRouter>{children}</MemoryRouter>,
  });
  await elapse(0);
  expect(hook.result.current.state.status).toBe("ready");
  return hook;
}
type Hook = Awaited<ReturnType<typeof ready>>;
const contextOf = ({ result }: Hook) => result.current.exposureContexts.get("channel:c-1");
const report = ({ result }: Hook, context: string, ...ids: string[]) =>
  act(() => void result.current.reportExposure(target, context, ids));

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  localStorage.clear();
  setTokens("session-a");
  fetchSidebar.mockReset().mockResolvedValue(sidebar("ctx-1"));
  record.mockReset().mockResolvedValue(undefined);
  markRead.mockReset();
});
afterEach(() => {
  clearTokens();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("useChatSidebar — individual exposure (#1364)", () => {
  it("publishes the sidebar's context and sends under it, moving no cursor", async () => {
    const hook = await ready();
    expect(contextOf(hook)).toBe("ctx-1");
    const before = hook.result.current.state;
    report(hook, "ctx-1", "m-1", "m-2");
    await elapse();
    expect(record.mock.calls).toEqual([
      ["channel", "c-1", "ctx-1", ["m-1", "m-2"], { keepalive: false }],
    ]);
    expect(markRead).not.toHaveBeenCalled();
    expect(hook.result.current.state).toBe(before);
  });

  it("collects and sends nothing for a sidebar without contexts", async () => {
    fetchSidebar.mockResolvedValue({ ...sidebar(), exposureContexts: undefined });
    const hook = await ready();
    expect(contextOf(hook)).toBeUndefined();
    report(hook, "ctx-1", "m-1");
    await elapse(60_000);
    expect(record).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it.each([404, 409])("asks the sidebar once on a %i, and takes its new context", async (s) => {
    record.mockRejectedValueOnce(new ApiRequestError(s, "x", "x"));
    const hook = await ready();
    fetchSidebar.mockResolvedValue(sidebar("ctx-2"));
    report(hook, "ctx-1", "m-1");
    await elapse();
    expect(fetchSidebar).toHaveBeenCalledTimes(2);
    expect(contextOf(hook)).toBe("ctx-2");
    await elapse(60_000);
    expect(record).toHaveBeenCalledTimes(1);
    expect(fetchSidebar).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["the network is back", () => void window.dispatchEvent(new Event("online"))],
    ["the socket is back", () => socket.onSubscribed?.()],
    [
      "the page is restored",
      () => void window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
    ],
  ])("waits for the sidebar when %s", async (_name, back) => {
    const hook = await ready();
    report(hook, "ctx-1", "m-1");
    let answer!: (data: unknown) => void;
    fetchSidebar.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    act(back);
    await elapse();
    expect(record).not.toHaveBeenCalled();
    await act(async () => answer(sidebar("ctx-1")));
    await elapse();
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("sends nothing gathered before a revocation, though access is back", async () => {
    const hook = await ready();
    report(hook, "ctx-1", "m-1");
    fetchSidebar.mockResolvedValue(sidebar("ctx-after"));
    act(() => void window.dispatchEvent(new Event("online")));
    await elapse(60_000);
    expect(record).not.toHaveBeenCalled();
    expect(contextOf(hook)).toBe("ctx-after");
  });

  it("flushes with keepalive on pagehide", async () => {
    const hook = await ready();
    report(hook, "ctx-1", "m-1");
    await act(async () => void window.dispatchEvent(new Event("pagehide")));
    expect(record.mock.calls).toEqual([["channel", "c-1", "ctx-1", ["m-1"], { keepalive: true }]]);
  });

  it("resends after a reload once the sidebar has answered", async () => {
    const first = await ready();
    report(first, "ctx-1", "m-1");
    first.unmount();
    await elapse(10_000);
    expect(record).not.toHaveBeenCalled();
    await ready();
    await elapse();
    expect(record).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a logout", () => clearTokens()],
    ["another login", () => setTokens("session-b")],
  ])("forgets everything on %s", async (_name, end) => {
    const hook = await ready();
    report(hook, "ctx-1", "m-1");
    fetchSidebar.mockResolvedValue(sidebar("ctx-1", "user-b"));
    act(end);
    expect(sessionStorage.getItem(KEY)).toBeNull();
    await elapse(60_000);
    expect(record).not.toHaveBeenCalled();
  });

  it("waits for a rotated token to be this user's, and sends nothing if it is not", async () => {
    const hook = await ready();
    report(hook, "ctx-1", "m-1");
    let answer!: (data: unknown) => void;
    fetchSidebar.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    act(() => setTokens("rotated", "refresh"));
    await elapse(10_000);
    expect(record).not.toHaveBeenCalled();
    fetchSidebar.mockResolvedValue(sidebar("ctx-b", "user-b"));
    await act(async () => answer(sidebar("ctx-b", "user-b")));
    await elapse(60_000);
    expect(record).not.toHaveBeenCalled();
    expect(contextOf(hook)).toBe("ctx-b");
  });

  it("sends it, once, when the rotated token is still this user's", async () => {
    const hook = await ready();
    report(hook, "ctx-1", "m-1");
    act(() => setTokens("rotated", "refresh"));
    await elapse(10_000);
    expect(record).toHaveBeenCalledTimes(1);
  });
});
