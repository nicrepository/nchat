import { describe, expect, it } from "vitest";

import {
  canOpenFallbackInViewer,
  canOpenImageInViewerWithoutInlinePreview,
  resolveAttachmentCardFamily,
  resolveAttachmentFormatBadge,
  resolveAttachmentFormatTone,
  resolveAttachmentPreviewNotice,
} from "./attachmentCardModel";
import { fileIconFor, normalizeAttachmentMime } from "./attachmentKinds";
import { MAX_INLINE_ORIGINAL_IMAGE_BYTES } from "./attachmentImageRules";
import type { ChannelAttachment } from "./chatTypes";

function makeAttachment(overrides: Partial<ChannelAttachment> = {}): ChannelAttachment {
  return {
    id: "att-1",
    filename: "arquivo.bin",
    contentType: "application/octet-stream",
    size: 1024,
    status: "clean",
    previewStatus: "blocked",
    createdAt: "2026-12-22T10:00:00.000Z",
    ...overrides,
  };
}

describe("attachmentKinds", () => {
  it("normalizes MIME parameters and casing", () => {
    expect(normalizeAttachmentMime(" Text/CSV ; charset=utf-8 ")).toBe("text/csv");
  });

  it.each([
    ["image/png", "image"],
    ["video/mp4", "movie"],
    ["audio/mpeg", "graphic_eq"],
    ["application/ogg", "graphic_eq"],
    ["application/pdf", "picture_as_pdf"],
    ["text/csv", "table_chart"],
    ["text/tab-separated-values", "table_chart"],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "table_chart"],
    ["application/vnd.ms-excel", "table_chart"],
    ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "slideshow"],
    ["application/vnd.ms-powerpoint", "slideshow"],
    ["application/zip", "folder_zip"],
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "description"],
    ["application/vnd.oasis.opendocument.text", "description"],
    ["application/json", "description"],
    ["application/xml", "description"],
    ["text/plain", "description"],
    ["application/octet-stream", "draft"],
  ])("maps %s to icon %s", (mime, icon) => {
    expect(fileIconFor(mime)).toBe(icon);
  });
});

describe("resolveAttachmentCardFamily", () => {
  it.each([
    ["voice", { contentType: "audio/ogg", audioKind: "voice" as const }],
    ["image", { contentType: "image/png" }],
    ["image", { contentType: "image/webp" }],
    ["video", { contentType: "video/mp4" }],
    ["audio", { contentType: "audio/mpeg" }],
    ["audio", { contentType: "application/ogg" }],
    [
      "document",
      { filename: "rel.pdf", contentType: "application/pdf", previewStatus: "available" as const },
    ],
    [
      "document",
      {
        filename: "slides.pptx",
        contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        previewStatus: "available" as const,
      },
    ],
    [
      "spreadsheet",
      { filename: "dados.csv", contentType: "text/csv", previewStatus: "available" as const },
    ],
    [
      "spreadsheet",
      { filename: "legacy.csv", contentType: "text/plain", previewStatus: "available" as const },
    ],
    [
      "text",
      { filename: "notas.txt", contentType: "text/plain", previewStatus: "blocked" as const },
    ],
    [
      "text",
      {
        filename: "dados.json",
        contentType: "application/json",
        previewStatus: "blocked" as const,
      },
    ],
    [
      "text",
      { filename: "readme.md", contentType: "text/markdown", previewStatus: "blocked" as const },
    ],
    [
      "text",
      { filename: "config.xml", contentType: "application/xml", previewStatus: "blocked" as const },
    ],
    ["file", { filename: "pacote.bin", contentType: "application/octet-stream" }],
    [
      "file",
      {
        filename: "arquivo.zip",
        contentType: "application/zip",
        previewStatus: "blocked" as const,
      },
    ],
    [
      "document",
      {
        filename: "costs.bin",
        contentType: "application/zip",
        previewStatus: "available" as const,
      },
    ],
    // MIME spoofing: SVG or .pdf with octet-stream never becomes an image or document viewer card.
    ["file", { filename: "evil.svg", contentType: "image/svg+xml" }],
    ["file", { filename: "fake.pdf", contentType: "application/octet-stream" }],
  ])("classifies %s correctly", (expected, overrides) => {
    expect(resolveAttachmentCardFamily(makeAttachment(overrides))).toBe(expected);
  });
});

describe("resolveAttachmentFormatTone and badge", () => {
  it.each([
    ["pdf", "application/pdf"],
    ["spreadsheet", "text/csv"],
    ["spreadsheet", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["presentation", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
    ["document", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["archive", "application/zip"],
    ["media", "image/png"],
    ["media", "video/mp4"],
    ["media", "audio/mpeg"],
    ["text", "text/plain"],
    ["text", "application/json"],
    ["default", "application/octet-stream"],
  ])("maps tone %s for %s", (expected, contentType) => {
    expect(resolveAttachmentFormatTone(makeAttachment({ contentType }))).toBe(expected);
  });

  it("derives short uppercase badge labels", () => {
    expect(
      resolveAttachmentFormatBadge(
        makeAttachment({ filename: "Relatório.pdf", contentType: "application/pdf" }),
      ),
    ).toBe("PDF");
  });
});

describe("canOpenImageInViewerWithoutInlinePreview", () => {
  it("allows clean WebP within the inline original cap only", () => {
    expect(
      canOpenImageInViewerWithoutInlinePreview(
        makeAttachment({ contentType: "image/webp", size: 1024, status: "clean" }),
      ),
    ).toBe(true);
    expect(
      canOpenImageInViewerWithoutInlinePreview(
        makeAttachment({
          contentType: "image/webp",
          size: MAX_INLINE_ORIGINAL_IMAGE_BYTES + 1,
          status: "clean",
        }),
      ),
    ).toBe(false);
    expect(
      canOpenImageInViewerWithoutInlinePreview(
        makeAttachment({ contentType: "image/webp", size: 1024, status: "pending_scan" }),
      ),
    ).toBe(false);
    expect(
      canOpenImageInViewerWithoutInlinePreview(
        makeAttachment({ contentType: "image/webp", size: 1024, status: "rejected" }),
      ),
    ).toBe(false);
    expect(
      canOpenImageInViewerWithoutInlinePreview(
        makeAttachment({ contentType: "image/png", size: 1024, status: "clean" }),
      ),
    ).toBe(false);
  });
});

describe("canOpenFallbackInViewer", () => {
  it("offers fallback details only for clean files without an active renderer", () => {
    // Text opens in its own viewer (issue #1212).
    expect(
      canOpenFallbackInViewer(
        makeAttachment({
          contentType: "application/json",
          status: "clean",
          previewStatus: "blocked",
        }),
        "text",
      ),
    ).toBe(false);
    expect(
      canOpenFallbackInViewer(
        makeAttachment({ contentType: "application/octet-stream", status: "clean" }),
        "file",
      ),
    ).toBe(true);
    expect(
      canOpenFallbackInViewer(
        makeAttachment({
          contentType: "application/vnd.oasis.opendocument.presentation",
          status: "clean",
          previewStatus: "blocked",
        }),
        "file",
      ),
    ).toBe(true);
    expect(
      canOpenFallbackInViewer(
        makeAttachment({
          filename: "relatorio.docx",
          contentType: "application/zip",
          status: "clean",
          previewStatus: "blocked",
        }),
        "document",
      ),
    ).toBe(true);
    // Scan-gated files never open fallback viewer.
    expect(
      canOpenFallbackInViewer(
        makeAttachment({ contentType: "application/json", status: "pending_scan" }),
        "text",
      ),
    ).toBe(false);
    expect(
      canOpenFallbackInViewer(
        makeAttachment({ contentType: "application/json", status: "rejected" }),
        "text",
      ),
    ).toBe(false);
    // Failed document previews offer retry, not fallback viewer.
    expect(
      canOpenFallbackInViewer(
        makeAttachment({
          filename: "rel.pdf",
          contentType: "application/pdf",
          status: "clean",
          previewStatus: "failed",
        }),
        "document",
      ),
    ).toBe(false);
    // Ready document previews open DocumentPreviewViewer instead.
    expect(
      canOpenFallbackInViewer(
        makeAttachment({
          filename: "rel.pdf",
          contentType: "application/pdf",
          status: "clean",
          previewStatus: "available",
        }),
        "document",
      ),
    ).toBe(false);
  });
});

describe("resolveAttachmentPreviewNotice", () => {
  it("produces coherent notices across lifecycle states without duplicating scan or media notices", () => {
    expect(
      resolveAttachmentPreviewNotice(
        makeAttachment({ status: "pending_scan", previewStatus: "pending" }),
        "document",
      ),
    ).toBeNull();
    expect(
      resolveAttachmentPreviewNotice(
        makeAttachment({ status: "clean", previewStatus: "pending" }),
        "video",
      ),
    ).toBeNull();
    expect(
      resolveAttachmentPreviewNotice(
        makeAttachment({
          contentType: "image/png",
          status: "clean",
          previewStatus: "pending",
        }),
        "image",
      ),
    ).toEqual({ kind: "preparing", text: "Preparando visualização…" });
    expect(
      resolveAttachmentPreviewNotice(
        makeAttachment({
          contentType: "image/webp",
          status: "clean",
          previewStatus: "pending",
        }),
        "image",
      ),
    ).toBeNull();
    expect(
      resolveAttachmentPreviewNotice(
        makeAttachment({
          filename: "custos.xlsx",
          contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          status: "clean",
          previewStatus: "pending",
        }),
        "spreadsheet",
      ),
    ).toEqual({ kind: "preparing", text: "Preparando visualização…" });
    expect(
      resolveAttachmentPreviewNotice(
        makeAttachment({
          filename: "custos.xlsx",
          contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          status: "clean",
          previewStatus: "expired",
        }),
        "spreadsheet",
      ),
    ).toEqual({ kind: "preparing", text: "Preparando visualização…" });
    expect(
      resolveAttachmentPreviewNotice(
        makeAttachment({
          filename: "custos.xlsx",
          contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          status: "clean",
          previewStatus: "blocked",
        }),
        "spreadsheet",
      ),
    ).toEqual({ kind: "unavailable", text: "Pré-visualização indisponível." });
    expect(
      resolveAttachmentPreviewNotice(
        makeAttachment({
          filename: "convite.eml",
          contentType: "message/rfc822",
          status: "clean",
          previewStatus: "blocked",
        }),
        "file",
      ),
    ).toEqual({ kind: "unavailable", text: "Sem pré-visualização inline" });
    for (const [contentType, family] of [
      ["application/json", "text"],
      ["text/csv", "spreadsheet"],
    ] as const) {
      expect(
        resolveAttachmentPreviewNotice(
          makeAttachment({ contentType, status: "clean", previewStatus: "blocked" }),
          family,
        ),
      ).toBeNull();
    }
    expect(
      resolveAttachmentPreviewNotice(
        makeAttachment({
          filename: "rel.pdf",
          contentType: "application/pdf",
          status: "clean",
          previewStatus: "available",
        }),
        "document",
      ),
    ).toBeNull();
  });
});
