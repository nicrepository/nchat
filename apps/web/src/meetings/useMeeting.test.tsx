import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getMeetingView, subscribeMeeting, type MeetingView } from "./meetingRealtime";
import { useMeeting } from "./useMeeting";

vi.mock("./meetingRealtime", () => ({
  getMeetingView: vi.fn(),
  subscribeMeeting: vi.fn(),
}));

const listeners = new Map<string, () => void>();
const views = new Map<string, MeetingView>();
const release = vi.fn();
// Stable, like the store's own: useSyncExternalStore requires it.
const LOADING: MeetingView = { state: "loading", meeting: null };

beforeEach(() => {
  vi.mocked(subscribeMeeting).mockImplementation((id, listener) => {
    listeners.set(id, listener);
    return () => release(id);
  });
  vi.mocked(getMeetingView).mockImplementation((id) => views.get(id) ?? LOADING);
});

afterEach(() => {
  listeners.clear();
  views.clear();
  vi.clearAllMocks();
});

describe("useMeeting", () => {
  it("renders the store's view and follows its changes", () => {
    const { result } = renderHook(() => useMeeting("m-1"));
    expect(result.current.state).toBe("loading");

    act(() => {
      views.set("m-1", { state: "unavailable", meeting: null });
      listeners.get("m-1")?.();
    });
    expect(result.current.state).toBe("unavailable");
  });

  it("moves its interest when the meeting changes and drops it on unmount", () => {
    const { rerender, unmount } = renderHook(({ id }) => useMeeting(id), {
      initialProps: { id: "m-1" },
    });
    rerender({ id: "m-2" });
    expect(release).toHaveBeenCalledWith("m-1");
    expect(subscribeMeeting).toHaveBeenLastCalledWith("m-2", expect.any(Function));
    unmount();
    expect(release).toHaveBeenCalledWith("m-2");
  });
});
