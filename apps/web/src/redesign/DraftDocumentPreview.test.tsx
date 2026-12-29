/** Issue #1396: the first page of a document that was not sent yet. */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChannelAttachment } from "../chat/chatTypes";
import { ApiRequestError } from "../lib/api";
import { DraftDocumentPreview } from "./DraftDocumentPreview";
import { draftPreviewDelaysMs } from "./useDraftAttachment";

const { fetchAttachment, fetchAttachmentPreview } = vi.hoisted(() => ({
  fetchAttachment: vi.fn(),
  fetchAttachmentPreview: vi.fn(),
}));
vi.mock("../chat/filesApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../chat/filesApi")>()),
  fetchAttachment,
  fetchAttachmentPreview,
}));

const uploaded: ChannelAttachment = {
  id: "f1",
  filename: "relatorio.pdf",
  contentType: "application/pdf",
  size: 2048,
  status: "pending_scan",
  previewStatus: "pending",
  createdAt: "",
};
const ready = { ...uploaded, status: "clean", previewStatus: "ready" } as const;

const show = (attachment: ChannelAttachment = uploaded) =>
  render(<DraftDocumentPreview attachment={attachment} fallback={<span>ícone</span>} />);
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** Long past the last question it could ask. */
const waitItOut = async () => {
  for (const delay of [...draftPreviewDelaysMs, 60_000, 60_000]) await wait(delay);
};

beforeEach(() => {
  vi.useFakeTimers();
  fetchAttachment.mockReset().mockResolvedValue(uploaded);
  fetchAttachmentPreview.mockReset().mockResolvedValue(new Blob(["page"]));
  vi.stubGlobal(
    "URL",
    Object.assign(URL, { createObjectURL: () => "blob:page", revokeObjectURL: vi.fn() }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("DraftDocumentPreview", () => {
  it("shows the icon until the page is ready, then the page", async () => {
    fetchAttachment.mockResolvedValueOnce({ ...uploaded, status: "clean" });
    fetchAttachment.mockResolvedValueOnce(ready);
    show();
    expect(screen.getByText("ícone")).toBeInTheDocument();
    await wait(1_500);
    expect(fetchAttachmentPreview).not.toHaveBeenCalled();
    await wait(3_000);
    expect(screen.getByTestId("composer-file-page")).toHaveAttribute("src", "blob:page");
    await waitItOut();
    expect(fetchAttachment).toHaveBeenCalledTimes(2);
  });

  it("asks nothing when the page is already there", async () => {
    show(ready);
    await wait(0);
    expect(screen.getByTestId("composer-file-page")).toBeInTheDocument();
    expect(fetchAttachment).not.toHaveBeenCalled();
  });

  it("never asks for the page of a file the scan refused", async () => {
    fetchAttachment.mockResolvedValue({
      ...uploaded,
      status: "rejected",
      previewStatus: "unsupported",
    });
    show();
    await waitItOut();
    expect(fetchAttachment).toHaveBeenCalledOnce();
    expect(fetchAttachmentPreview).not.toHaveBeenCalled();
    expect(screen.getByText("ícone")).toBeInTheDocument();
  });

  it("gives up after a while", async () => {
    show();
    await waitItOut();
    expect(fetchAttachment).toHaveBeenCalledTimes(draftPreviewDelaysMs.length);
  });

  it("stops at a refusal, and goes on after a passing failure", async () => {
    fetchAttachment.mockRejectedValueOnce(new ApiRequestError(503, "unavailable", ""));
    fetchAttachment.mockRejectedValueOnce(new ApiRequestError(404, "not_found", ""));
    show();
    await waitItOut();
    expect(fetchAttachment).toHaveBeenCalledTimes(2);
  });

  it("asks nothing more once the file is taken off or sent", async () => {
    const { unmount } = show();
    await wait(1_500);
    unmount();
    await waitItOut();
    expect(fetchAttachment).toHaveBeenCalledOnce();
    expect(fetchAttachment.mock.lastCall![1].aborted).toBe(true);
  });

  it("goes back to the icon when the page does not decode", async () => {
    show(ready);
    await wait(0);
    fireEvent.error(screen.getByTestId("composer-file-page"));
    expect(screen.getByText("ícone")).toBeInTheDocument();
  });
});
