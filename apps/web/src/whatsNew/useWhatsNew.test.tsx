import { act, renderHook } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockClaim = vi.hoisted(() => vi.fn());
vi.mock("./whatsNewApi", () => ({ claimWhatsNew: mockClaim }));

import { useWhatsNew } from "./useWhatsNew";
import { LATEST_WHATS_NEW_SEQ } from "./whatsNewEdition";
import { settledWhatsNewSeq } from "./whatsNewSeen";

const strict = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>;

async function settle() {
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  window.localStorage.clear();
  mockClaim.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  window.localStorage.clear();
});

describe("useWhatsNew (issue #1362)", () => {
  it("opens when the server answers show, claiming once even under StrictMode", async () => {
    const { result } = renderHook(() => useWhatsNew("user-1", true), { wrapper: strict });
    await settle();
    expect(mockClaim).toHaveBeenCalledTimes(1);
    expect(mockClaim).toHaveBeenCalledWith(LATEST_WHATS_NEW_SEQ);
    expect(result.current.open).toBe(true);
    expect(settledWhatsNewSeq("user-1")).toBe(LATEST_WHATS_NEW_SEQ);

    act(() => result.current.close());
    expect(result.current.open).toBe(false);
  });

  it("stays closed when another device already showed the edition", async () => {
    mockClaim.mockResolvedValue(false);
    const { result } = renderHook(() => useWhatsNew("user-1", true));
    await settle();
    expect(result.current.open).toBe(false);
    expect(settledWhatsNewSeq("user-1")).toBe(LATEST_WHATS_NEW_SEQ);
  });

  it("does not claim again from a browser that already settled the edition", async () => {
    window.localStorage.setItem(`nchat.whatsNew.settled.user-1`, String(LATEST_WHATS_NEW_SEQ));
    renderHook(() => useWhatsNew("user-1", true));
    await settle();
    expect(mockClaim).not.toHaveBeenCalled();
  });

  it("waits for the profile and for calls to end", async () => {
    const { rerender, result } = renderHook(({ id, ready }) => useWhatsNew(id, ready), {
      initialProps: { id: null as string | null, ready: true },
    });
    await settle();
    rerender({ id: "user-1", ready: false });
    await settle();
    expect(mockClaim).not.toHaveBeenCalled();

    rerender({ id: "user-1", ready: true });
    await settle();
    expect(mockClaim).toHaveBeenCalledTimes(1);
    expect(result.current.open).toBe(true);
  });

  it("shows nothing and settles nothing when the claim fails", async () => {
    mockClaim.mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useWhatsNew("user-1", true));
    await settle();
    expect(result.current.open).toBe(false);
    expect(settledWhatsNewSeq("user-1")).toBe(0);
  });
});
