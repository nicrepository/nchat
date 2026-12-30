import { describe, expect, it } from "vitest";

import {
  MAX_DOCUMENT_ZOOM,
  MIN_DOCUMENT_ZOOM,
  MIN_MANUAL_DOCUMENT_ZOOM,
  capturePdfScrollAnchor,
  clampDocumentZoom,
  computeFitPageZoom,
  parsePageJumpInput,
  resolveEffectiveDocumentZoom,
  restorePdfScrollTop,
  stepDocumentZoomIn,
  stepDocumentZoomOut,
} from "./documentZoom";
import { PDF_PAGE_GAP_PX, buildPdfPageLayout } from "./pdfPageLayout";

describe("zoom bounds and stepping", () => {
  it("clamps finite values and recovers from non-finite inputs", () => {
    expect(clampDocumentZoom(0.1)).toBe(MIN_DOCUMENT_ZOOM);
    expect(clampDocumentZoom(5)).toBe(MAX_DOCUMENT_ZOOM);
    expect(clampDocumentZoom(1.25)).toBe(1.25);
    expect(clampDocumentZoom(Number.NaN)).toBe(1);
    expect(clampDocumentZoom(Number.POSITIVE_INFINITY)).toBe(1);
  });

  it("steps cleanly up and down through document zoom steps", () => {
    expect(stepDocumentZoomIn(1)).toBe(1.25);
    expect(stepDocumentZoomIn(1.25)).toBe(1.5);
    expect(stepDocumentZoomIn(0.41)).toBe(0.5);
    expect(stepDocumentZoomIn(MAX_DOCUMENT_ZOOM)).toBe(MAX_DOCUMENT_ZOOM);

    expect(stepDocumentZoomOut(1.25)).toBe(1);
    expect(stepDocumentZoomOut(1)).toBe(0.75);
    expect(stepDocumentZoomOut(0.41)).toBe(MIN_MANUAL_DOCUMENT_ZOOM);
    expect(stepDocumentZoomOut(MIN_MANUAL_DOCUMENT_ZOOM)).toBe(MIN_MANUAL_DOCUMENT_ZOOM);
  });
});

describe("fit-page and effective zoom resolution", () => {
  it("fits a tall portrait page inside the available viewport height", () => {
    const zoom = computeFitPageZoom(1128, 640, 20, { width: 905, height: 1280 });
    expect(zoom).toBeCloseTo(600 / 1358, 3);
    expect(zoom).toBeGreaterThanOrEqual(MIN_DOCUMENT_ZOOM);
  });

  it("limits landscape fit-page upscale to the available content width", () => {
    const zoom = computeFitPageZoom(1128, 900, 20, { width: 1280, height: 720 });
    expect(zoom).toBeCloseTo(1128 / 960, 4);
  });

  it("stops growing where the picture would only get blurred", () => {
    const zoom = computeFitPageZoom(1768, 1016, 20, { width: 1280, height: 720 });
    expect(zoom).toBeCloseTo(1280 / 960, 4);
  });

  it("falls back to 1 when viewport height is unavailable", () => {
    expect(computeFitPageZoom(960, 0, 20, { width: 905, height: 1280 })).toBe(1);
    expect(computeFitPageZoom(960, Number.NaN, 20)).toBe(1);
  });

  it("resolves fit-width, fit-page, and custom zoom modes", () => {
    expect(
      resolveEffectiveDocumentZoom({ mode: "fit-width", customZoom: 1.5 }, 1128, 640, 20, {
        width: 905,
        height: 1280,
      }),
    ).toBe(1);
    expect(
      resolveEffectiveDocumentZoom({ mode: "fit-page", customZoom: 1.5 }, 1128, 640, 20, {
        width: 905,
        height: 1280,
      }),
    ).toBeCloseTo(600 / 1358, 3);
    expect(resolveEffectiveDocumentZoom({ mode: "custom", customZoom: 1.75 }, 1128, 640, 20)).toBe(
      1.75,
    );
  });
});

describe("parsePageJumpInput", () => {
  it("accepts trimmed integers within 1..pageCount", () => {
    expect(parsePageJumpInput("1", 12)).toBe(1);
    expect(parsePageJumpInput(" 12 ", 12)).toBe(12);
    expect(parsePageJumpInput("07", 12)).toBe(7);
  });

  it.each([
    ["empty", ""],
    ["whitespace", "   "],
    ["zero", "0"],
    ["negative", "-3"],
    ["above range", "13"],
    ["decimal", "2.5"],
    ["letters", "abc"],
    ["mixed", "4p"],
    ["overflow", "999999999999999999999"],
  ])("rejects %s fail-closed", (_label, raw) => {
    expect(parsePageJumpInput(raw, 12)).toBeNull();
  });

  it("rejects invalid pageCount bounds", () => {
    expect(parsePageJumpInput("1", 0)).toBeNull();
    expect(parsePageJumpInput("1", 1.5)).toBeNull();
  });
});

describe("scroll anchor capture and restore", () => {
  const dims = new Map([
    [1, { width: 905, height: 1280 }],
    [2, { width: 905, height: 1280 }],
    [3, { width: 905, height: 1280 }],
    [4, { width: 905, height: 1280 }],
  ]);
  const baseLayout = buildPdfPageLayout(4, 800, dims, PDF_PAGE_GAP_PX);
  const zoomedLayout = buildPdfPageLayout(4, 1200, dims, PDF_PAGE_GAP_PX);

  it("keeps the same page and relative progress across zoom changes", () => {
    const page2Top = 20 + baseLayout.offsets[1];
    const scrollTop = page2Top + Math.round(baseLayout.heights[1] * 0.5);
    const anchor = capturePdfScrollAnchor(scrollTop, 20, baseLayout, 2);

    expect(anchor.page).toBe(2);
    expect(anchor.pageProgress).toBeCloseTo(0.5, 2);

    const restored = restorePdfScrollTop(anchor, 20, 700, zoomedLayout);
    const expected = Math.round(20 + zoomedLayout.offsets[1] + zoomedLayout.heights[1] * 0.5);
    expect(restored).toBe(expected);
  });

  it("handles empty layouts and clamps out-of-range anchors safely", () => {
    const empty = buildPdfPageLayout(0, 800, new Map());
    expect(capturePdfScrollAnchor(100, 20, empty, 3)).toEqual({ page: 1, pageProgress: 0 });
    expect(restorePdfScrollTop({ page: 3, pageProgress: 0.5 }, 20, 700, empty)).toBe(0);

    const clamped = capturePdfScrollAnchor(Number.NaN, 20, baseLayout, 99);
    expect(clamped).toEqual({ page: 4, pageProgress: 0 });

    const maxScroll = Math.round(20 + baseLayout.totalHeight - 700);
    expect(restorePdfScrollTop({ page: 4, pageProgress: Number.NaN }, 20, 700, baseLayout)).toBe(
      20 + baseLayout.offsets[3],
    );
    expect(restorePdfScrollTop({ page: 4, pageProgress: 2 }, 20, 700, baseLayout)).toBe(maxScroll);
  });
});
