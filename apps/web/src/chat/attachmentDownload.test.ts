/**
 * attachmentDownload tests (issue #740).
 *
 * Obligations: the bytes come from file-service's authenticated routes and the
 * object URL never outlives the click; audio saves as MP3 (issue #1360) and
 * falls back to the original when only the conversion failed, never when
 * access was refused.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockContent = vi.hoisted(() => vi.fn());
const mockMP3 = vi.hoisted(() => vi.fn());
vi.mock("./filesApi", () => ({ fetchAttachmentContent: mockContent, fetchAttachmentMP3: mockMP3 }));

import { ApiRequestError } from "../lib/api";
import {
  MAX_MP3_DOWNLOAD_BYTES,
  attachmentDownloadFilename,
  saveAttachmentToDisk,
} from "./attachmentDownload";
import type { ChannelAttachment } from "./chatTypes";

const createObjectURL = vi.fn();
const revokeObjectURL = vi.fn();

function attachment(overrides: Partial<ChannelAttachment> = {}): ChannelAttachment {
  return {
    id: "att-voice",
    filename: "voice-message.webm",
    contentType: "video/webm",
    size: 4096,
    status: "clean",
    previewStatus: "unsupported",
    createdAt: "2026-07-15T12:04:00.000Z",
    audioKind: "voice",
    ...overrides,
  };
}

beforeEach(() => {
  mockContent.mockReset().mockResolvedValue(new Blob(["voice-bytes"]));
  mockMP3.mockReset().mockResolvedValue(new Blob(["mp3-bytes"]));
  createObjectURL.mockReset().mockReturnValue("blob:saved");
  revokeObjectURL.mockReset();
  vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const pdf = attachment({
  id: "att-pdf",
  filename: "relatório.pdf",
  contentType: "application/pdf",
  audioKind: undefined,
});

function savedAnchor(click: ReturnType<typeof vi.spyOn>): HTMLAnchorElement {
  return click.mock.instances[0] as unknown as HTMLAnchorElement;
}

describe("saveAttachmentToDisk", () => {
  it("saves a voice message as MP3 from the conversion route", async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    await saveAttachmentToDisk(attachment({ filename: "mensagem-de-voz-2026-07-15-1204.webm" }));

    expect(mockMP3).toHaveBeenCalledWith("att-voice");
    expect(mockContent).not.toHaveBeenCalled();
    expect(savedAnchor(click).href).toBe("blob:saved");
    expect(savedAnchor(click).download).toBe("mensagem-de-voz-2026-07-15-1204.mp3");
  });

  it("saves anything that is not audio from the content route, under its own name", async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    await saveAttachmentToDisk(pdf);

    expect(mockContent).toHaveBeenCalledWith("att-pdf");
    expect(mockMP3).not.toHaveBeenCalled();
    expect(savedAnchor(click).download).toBe("relatório.pdf");
  });

  it("saves audio above the converter's ceiling as stored", async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    await saveAttachmentToDisk(attachment({ size: MAX_MP3_DOWNLOAD_BYTES + 1 }));

    expect(mockMP3).not.toHaveBeenCalled();
    expect(mockContent).toHaveBeenCalledWith("att-voice");
    expect(savedAnchor(click).download).toBe("voice-message.webm");
  });

  it.each([
    ["a busy converter", new ApiRequestError(503, "unavailable", "busy")],
    ["a failed conversion", new ApiRequestError(500, "audio_transcode_failed", "failed")],
    ["a network failure", new TypeError("Failed to fetch")],
  ])("falls back to the original after %s", async (_label, failure) => {
    mockMP3.mockRejectedValue(failure);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    await saveAttachmentToDisk(attachment());

    expect(mockContent).toHaveBeenCalledWith("att-voice");
    expect(savedAnchor(click).download).toBe("voice-message.webm");
  });

  it.each([401, 403, 404])("does not fall back when access is refused (%i)", async (status) => {
    mockMP3.mockRejectedValue(new ApiRequestError(status, "refused", "refused"));

    await expect(saveAttachmentToDisk(attachment())).rejects.toThrow("refused");
    expect(mockContent).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it("revokes the object URL in the same task, so no address survives the click", async () => {
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    await saveAttachmentToDisk(attachment());

    expect(revokeObjectURL).toHaveBeenCalledWith("blob:saved");
  });

  it("revokes the object URL even when the browser refuses the click", async () => {
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {
      throw new Error("blocked");
    });

    await expect(saveAttachmentToDisk(attachment())).rejects.toThrow("blocked");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:saved");
  });

  it("rejects, and creates no URL at all, when the server refuses the original", async () => {
    mockContent.mockRejectedValue(new Error("403"));

    await expect(saveAttachmentToDisk(pdf)).rejects.toThrow();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(revokeObjectURL).not.toHaveBeenCalled();
  });
});

describe("attachmentDownloadFilename", () => {
  it.each([
    ["voice WebM", { filename: "mensagem-de-voz.webm" }, "mensagem-de-voz.mp3"],
    ["voice MP4", { filename: "voz.m4a", contentType: "video/mp4" }, "voz.mp3"],
    [
      "OGG file",
      { filename: "gravação.ogg", contentType: "audio/ogg", audioKind: undefined },
      "gravação.mp3",
    ],
    [
      "upper-case extension",
      { filename: "gravação.OGG", contentType: "application/ogg", audioKind: undefined },
      "gravação.mp3",
    ],
    [
      "WAV file",
      { filename: "reunião.wav", contentType: "audio/wav", audioKind: undefined },
      "reunião.mp3",
    ],
    [
      "MP3 already",
      { filename: "podcast.mp3", contentType: "audio/mpeg", audioKind: undefined },
      "podcast.mp3",
    ],
    ["dotted name", { filename: "ata.v2.final.webm" }, "ata.v2.final.mp3"],
    ["no extension", { filename: "gravacao" }, "gravacao.mp3"],
    ["extension only", { filename: ".webm" }, "audio.mp3"],
    ["no name", { filename: "" }, "audio.mp3"],
  ] as const)("names %s audio .mp3", (_label, overrides, expected) => {
    expect(attachmentDownloadFilename(attachment(overrides))).toBe(expected);
  });

  it("leaves a non-audio attachment's filename untouched", () => {
    expect(attachmentDownloadFilename(pdf)).toBe("relatório.pdf");
  });

  it("falls back to a fixed name when a non-audio attachment has no filename", () => {
    expect(attachmentDownloadFilename({ ...pdf, filename: "" })).toBe("arquivo");
  });

  it("keeps the stored name for audio above the converter's ceiling", () => {
    expect(attachmentDownloadFilename(attachment({ size: MAX_MP3_DOWNLOAD_BYTES + 1 }))).toBe(
      "voice-message.webm",
    );
  });
});
