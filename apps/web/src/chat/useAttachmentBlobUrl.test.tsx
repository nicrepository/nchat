/**
 * useAttachmentBlobUrl — transient failures (issue #1305).
 *
 * A busy file-service answers 503 for a moment. One such answer used to leave
 * the file icon in place of the image until the row was remounted; now a
 * transient failure is retried a bounded number of times, only while the row is
 * active, and a definitive one (404, 409…) still draws the fallback at once.
 * The real preview scheduler runs underneath.
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../lib/api";
import { resetPreviewScheduler } from "./previewScheduler";
import {
  ATTACHMENT_RETRY_DELAYS_MS,
  isTransientAttachmentError,
  useAttachmentBlobUrl,
  type AttachmentBlobFetcher,
} from "./useAttachmentBlobUrl";

const unavailable = () => new ApiRequestError(503, "service_unavailable", "busy");

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function render(fetcher: AttachmentBlobFetcher, active = true) {
  return renderHook(
    ({ isActive }: { isActive: boolean }) =>
      useAttachmentBlobUrl("att-1", true, fetcher, { active: isActive }),
    { initialProps: { isActive: active } },
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  resetPreviewScheduler();
  vi.stubGlobal("URL", {
    ...URL,
    createObjectURL: vi.fn(() => "blob:preview"),
    revokeObjectURL: vi.fn(),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("isTransientAttachmentError", () => {
  it.each([
    [new ApiRequestError(0, "network_error", "x"), true],
    [new ApiRequestError(408, "timeout", "x"), true],
    [new ApiRequestError(429, "rate_limited", "x"), true],
    [new ApiRequestError(503, "unavailable", "x"), true],
    [new ApiRequestError(500, "internal", "x"), true],
    [new ApiRequestError(404, "not_found", "x"), false],
    [new ApiRequestError(409, "preview_unavailable", "x"), false],
    [new ApiRequestError(403, "forbidden", "x"), false],
    [new Error("decode"), false],
  ])("%s is transient: %s", (error, transient) => {
    expect(isTransientAttachmentError(error)).toBe(transient);
  });
});

describe("useAttachmentBlobUrl transient failures", () => {
  it("retries a 503 and shows the bytes once the service answers", async () => {
    const fetcher = vi
      .fn<AttachmentBlobFetcher>()
      .mockRejectedValueOnce(unavailable())
      .mockResolvedValueOnce(new Blob(["img"]));
    const { result } = render(fetcher);
    await flush();
    expect(result.current).toMatchObject({ url: null, failed: false });

    await advance(ATTACHMENT_RETRY_DELAYS_MS[0]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({ url: "blob:preview", failed: false });
  });

  it("gives up after its retries and draws the fallback", async () => {
    const fetcher = vi.fn<AttachmentBlobFetcher>().mockRejectedValue(unavailable());
    const { result } = render(fetcher);
    await flush();
    for (const delay of ATTACHMENT_RETRY_DELAYS_MS) await advance(delay);

    expect(fetcher).toHaveBeenCalledTimes(ATTACHMENT_RETRY_DELAYS_MS.length + 1);
    expect(result.current.failed).toBe(true);
    await advance(60_000);
    expect(fetcher).toHaveBeenCalledTimes(ATTACHMENT_RETRY_DELAYS_MS.length + 1);
  });

  it("never retries an answer that will not change", async () => {
    const fetcher = vi
      .fn<AttachmentBlobFetcher>()
      .mockRejectedValue(new ApiRequestError(404, "not_found", "gone"));
    const { result } = render(fetcher);
    await flush();
    expect(result.current.failed).toBe(true);
    await advance(10_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not retry for a row that left the window, and starts afresh when it returns", async () => {
    const fetcher = vi
      .fn<AttachmentBlobFetcher>()
      .mockRejectedValueOnce(unavailable())
      .mockResolvedValueOnce(new Blob(["img"]));
    const { result, rerender } = render(fetcher);
    await flush();

    rerender({ isActive: false });
    await advance(10_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.current.failed).toBe(false);

    rerender({ isActive: true });
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(result.current.url).toBe("blob:preview");
  });

  it("asks nothing more once unmounted", async () => {
    const fetcher = vi.fn<AttachmentBlobFetcher>().mockRejectedValue(unavailable());
    const { unmount } = render(fetcher);
    await flush();
    unmount();
    await advance(10_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
