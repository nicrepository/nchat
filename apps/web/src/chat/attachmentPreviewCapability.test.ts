import { describe, expect, it } from "vitest";

import {
  parsePreviewCapability,
  resolvePreviewCapability,
  type PreviewCapability,
} from "./attachmentPreviewCapability";
import type { AttachmentPreviewStatus } from "./chatTypes";

describe("parsePreviewCapability", () => {
  it.each<PreviewCapability>(["FULL_PREVIEW", "METADATA_PREVIEW", "NO_PREVIEW"])(
    "accepts valid capability %s",
    (capability) => {
      expect(parsePreviewCapability(capability)).toBe(capability);
    },
  );

  it.each([undefined, null, "", "full_preview", "PARTIAL", 123, {}])(
    "fails closed to NO_PREVIEW for invalid value %p",
    (value) => {
      expect(parsePreviewCapability(value)).toBe("NO_PREVIEW");
    },
  );
});

describe("resolvePreviewCapability", () => {
  it("trusts an authoritative server previewCapability over contentType", () => {
    expect(
      resolvePreviewCapability({
        contentType: "application/octet-stream",
        previewStatus: "unsupported",
        previewCapability: "FULL_PREVIEW",
      }),
    ).toBe("FULL_PREVIEW");

    expect(
      resolvePreviewCapability({
        contentType: "application/pdf",
        previewStatus: "ready",
        previewCapability: "NO_PREVIEW",
      }),
    ).toBe("NO_PREVIEW");
  });

  it("ignores invalid server previewCapability values and falls back safely by MIME", () => {
    expect(
      resolvePreviewCapability({
        contentType: "application/pdf",
        previewStatus: "ready",
        previewCapability: "UNKNOWN_LEVEL",
      }),
    ).toBe("FULL_PREVIEW");
  });

  it.each([
    "image/png",
    "image/jpeg",
    "image/gif",
    "application/pdf",
    "text/csv; charset=utf-8",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.oasis.opendocument.text",
    "application/vnd.oasis.opendocument.spreadsheet",
  ])("resolves %s to FULL_PREVIEW when preview is not blocked/unsupported", (contentType) => {
    expect(resolvePreviewCapability({ contentType, previewStatus: "ready" })).toBe("FULL_PREVIEW");
    expect(resolvePreviewCapability({ contentType, previewStatus: "pending" })).toBe(
      "FULL_PREVIEW",
    );
  });

  it.each<AttachmentPreviewStatus>(["unsupported", "blocked"])(
    "degrades full-preview MIME to METADATA_PREVIEW when previewStatus is %s",
    (previewStatus) => {
      expect(resolvePreviewCapability({ contentType: "application/pdf", previewStatus })).toBe(
        "METADATA_PREVIEW",
      );
    },
  );

  it.each([
    "image/webp",
    "text/plain",
    "text/markdown",
    "text/tab-separated-values",
    "application/json",
    "application/xml",
    "application/zip",
    "message/rfc822",
    "application/vnd.oasis.opendocument.presentation",
    "audio/mpeg",
    "application/ogg",
    "audio/wave",
    "video/mp4",
    "video/webm",
    "video/quicktime",
    "video/x-msvideo",
  ])("resolves recognized non-rendered MIME %s to METADATA_PREVIEW", (contentType) => {
    expect(resolvePreviewCapability({ contentType, previewStatus: "unsupported" })).toBe(
      "METADATA_PREVIEW",
    );
  });

  it.each([
    "",
    "application/octet-stream",
    "image/svg+xml",
    "text/html",
    "application/javascript",
    "application/rtf",
    "image/vnd.dwg",
  ])("resolves %s to NO_PREVIEW without trusting filename extensions", (contentType) => {
    const attachment = {
      filename: "malicious-renamed.pdf",
      contentType,
      previewStatus: "unsupported" as const,
    };
    expect(resolvePreviewCapability(attachment)).toBe("NO_PREVIEW");
  });
});
