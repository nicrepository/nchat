import { describe, expect, it } from "vitest";

import { PREVIEW_MANIFEST_SCHEMA_VERSION, parsePreviewManifest } from "./previewManifest";

const VALID_ID = "11111111-1111-4111-8111-111111111111";

describe("parsePreviewManifest", () => {
  it("parses valid manifests across all five preview kinds", () => {
    const doc = parsePreviewManifest({
      schema_version: PREVIEW_MANIFEST_SCHEMA_VERSION,
      attachment_id: VALID_ID,
      preview_status: "available",
      preview_kind: "document",
      mime_type: "application/pdf",
      file_name: "relatorio.pdf",
      size: 4829130,
      page_count: 2,
      pages: [
        { number: 1, width: 1240, height: 1754 },
        { number: 2, width: 1240, height: 1754 },
      ],
    });
    expect(doc).toEqual({
      schema_version: 1,
      attachment_id: VALID_ID,
      preview_status: "available",
      preview_kind: "document",
      mime_type: "application/pdf",
      file_name: "relatorio.pdf",
      size: 4829130,
      page_count: 2,
      pages: [
        { number: 1, width: 1240, height: 1754 },
        { number: 2, width: 1240, height: 1754 },
      ],
    });

    const image = parsePreviewManifest({
      schema_version: 1,
      attachment_id: VALID_ID,
      preview_status: "available",
      preview_kind: "image",
      mime_type: "image/png",
      file_name: "foto.png",
      size: 1024,
      width: 1920,
      height: 1080,
      variants: ["thumbnail", "timeline", "viewer"],
    });
    expect(image?.variants).toEqual(["thumbnail", "timeline", "viewer"]);

    const sheet = parsePreviewManifest({
      schema_version: 1,
      attachment_id: VALID_ID,
      preview_status: "available",
      preview_kind: "spreadsheet",
      mime_type: "text/csv",
      file_name: "dados.csv",
      size: 2048,
      sheets: [{ id: "sheet-1", name: "Janeiro" }],
    });
    expect(sheet?.sheets).toEqual([{ id: "sheet-1", name: "Janeiro" }]);

    expect(
      parsePreviewManifest({
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "text",
        mime_type: "text/plain",
        file_name: "app.log",
        size: 512,
      })?.preview_kind,
    ).toBe("text");

    expect(
      parsePreviewManifest({
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "pending",
        preview_kind: "document",
        mime_type: "application/pdf",
        file_name: "pendente.pdf",
        size: 100,
      }),
    ).toEqual({
      schema_version: 1,
      attachment_id: VALID_ID,
      preview_status: "pending",
      preview_kind: "document",
      mime_type: "application/pdf",
      file_name: "pendente.pdf",
      size: 100,
    });

    expect(
      parsePreviewManifest({
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "image",
        mime_type: "image/webp",
        file_name: "minimal.webp",
        size: 100,
      }),
    ).toEqual({
      schema_version: 1,
      attachment_id: VALID_ID,
      preview_status: "available",
      preview_kind: "image",
      mime_type: "image/webp",
      file_name: "minimal.webp",
      size: 100,
    });

    expect(
      parsePreviewManifest({
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "pending",
        preview_kind: "spreadsheet",
        mime_type: "text/csv",
        file_name: "empty.csv",
        size: 100,
      })?.sheets,
    ).toBeUndefined();

    expect(
      parsePreviewManifest({
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "blocked",
        preview_kind: "none",
        mime_type: "application/octet-stream",
        file_name: "arquivo.dwg",
        size: 0,
      })?.preview_kind,
    ).toBe("none");
  });

  it("strips unknown URL or storage fields from parsed manifest", () => {
    const parsed = parsePreviewManifest({
      schema_version: 1,
      attachment_id: VALID_ID,
      preview_status: "available",
      preview_kind: "image",
      mime_type: "image/jpeg",
      file_name: "img.jpg",
      size: 500,
      width: 800,
      height: 600,
      variants: ["viewer"],
      url: "https://evil.example/leak",
      signed_url: "https://storage.local/secret",
    });
    expect(parsed).not.toBeNull();
    expect("url" in (parsed as object)).toBe(false);
    expect("signed_url" in (parsed as object)).toBe(false);
  });

  it.each([
    ["non-object", "not-an-object"],
    ["array", []],
    ["missing schema_version", { attachment_id: VALID_ID }],
    ["unsupported schema_version", { schema_version: 2, attachment_id: VALID_ID }],
    [
      "invalid status",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "ready",
        preview_kind: "none",
        mime_type: "application/octet-stream",
        file_name: "a.bin",
        size: 10,
      },
    ],
    [
      "negative size",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "text",
        mime_type: "text/plain",
        file_name: "a.txt",
        size: -1,
      },
    ],
    [
      "non-increasing document pages",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "document",
        mime_type: "application/pdf",
        file_name: "a.pdf",
        size: 10,
        page_count: 2,
        pages: [{ number: 2 }, { number: 1 }],
      },
    ],
    [
      "partial image dimensions",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "image",
        mime_type: "image/png",
        file_name: "a.png",
        size: 10,
        width: 100,
      },
    ],
    [
      "duplicate image variants",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "image",
        mime_type: "image/png",
        file_name: "a.png",
        size: 10,
        variants: ["viewer", "viewer"],
      },
    ],
    [
      "sheet id containing URL scheme",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "spreadsheet",
        mime_type: "text/csv",
        file_name: "a.csv",
        size: 10,
        sheets: [{ id: "https://cdn.example/s1", name: "Sheet1" }],
      },
    ],
    [
      "none kind carrying pages",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "blocked",
        preview_kind: "none",
        mime_type: "application/octet-stream",
        file_name: "a.bin",
        size: 10,
        page_count: 1,
      },
    ],
    [
      "control char in file_name",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "text",
        mime_type: "text/plain",
        file_name: "a\n.txt",
        size: 10,
      },
    ],
    [
      "document with incompatible width",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "document",
        mime_type: "application/pdf",
        file_name: "a.pdf",
        size: 10,
        width: 100,
      },
    ],
    [
      "document with invalid page dimensions",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "document",
        mime_type: "application/pdf",
        file_name: "a.pdf",
        size: 10,
        page_count: 1,
        pages: [{ number: 1, width: 100, height: 0 }],
      },
    ],
    [
      "image with page_count",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "image",
        mime_type: "image/png",
        file_name: "a.png",
        size: 10,
        page_count: 1,
      },
    ],
    [
      "image with unknown variant",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "image",
        mime_type: "image/png",
        file_name: "a.png",
        size: 10,
        variants: ["public"],
      },
    ],
    [
      "spreadsheet with width",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "spreadsheet",
        mime_type: "text/csv",
        file_name: "a.csv",
        size: 10,
        width: 10,
      },
    ],
    [
      "spreadsheet with non-array sheets",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "spreadsheet",
        mime_type: "text/csv",
        file_name: "a.csv",
        size: 10,
        sheets: "invalid",
      },
    ],
    [
      "spreadsheet with duplicate sheet id",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "spreadsheet",
        mime_type: "text/csv",
        file_name: "a.csv",
        size: 10,
        sheets: [
          { id: "s1", name: "A" },
          { id: "s1", name: "B" },
        ],
      },
    ],
    [
      "spreadsheet with non-string sheet entry",
      {
        schema_version: 1,
        attachment_id: VALID_ID,
        preview_status: "available",
        preview_kind: "spreadsheet",
        mime_type: "text/csv",
        file_name: "a.csv",
        size: 10,
        sheets: [{ id: 123, name: "A" }],
      },
    ],
  ])("returns null fail-closed for %s", (_label, payload) => {
    expect(parsePreviewManifest(payload)).toBeNull();
  });
});
