import { afterEach, describe, expect, it, vi } from "vitest";

const { mockClosePage } = vi.hoisted(() => ({ mockClosePage: vi.fn() }));
vi.mock("../chat/browserNotification", () => ({ closeBrowserMessageNotification: mockClosePage }));

import { withdrawConversationNotifications } from "./withdrawConversationNotifications";

function shown(conversation: unknown) {
  return { data: conversation === undefined ? null : { conversation }, close: vi.fn() };
}

describe("withdrawConversationNotifications", () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, "serviceWorker");
    vi.clearAllMocks();
  });

  it("closes this page's notification and the worker's for that conversation only", async () => {
    const mine = shown("dm:dm-1");
    const other = shown("dm:dm-2");
    const untagged = shown(undefined);
    const getNotifications = vi.fn(async () => [mine, other, untagged]);
    Object.defineProperty(navigator, "serviceWorker", {
      value: { getRegistration: async () => ({ getNotifications }) },
      configurable: true,
    });

    await withdrawConversationNotifications("dm", "dm-1");

    expect(mockClosePage).toHaveBeenCalledWith("dm", "dm-1");
    expect(mine.close).toHaveBeenCalledTimes(1);
    expect(other.close).not.toHaveBeenCalled();
    expect(untagged.close).not.toHaveBeenCalled();
  });

  it("is harmless without a Service Worker", async () => {
    await expect(withdrawConversationNotifications("channel", "ch-1")).resolves.toBeUndefined();
    expect(mockClosePage).toHaveBeenCalledWith("channel", "ch-1");
  });
});
