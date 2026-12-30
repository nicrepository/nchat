import { describe, expect, it } from "vitest";

import {
  MAX_PDF_PAGE_DIMENSION_PX,
  PDF_DEFAULT_ASPECT_RATIO,
  PDF_PAGE_GAP_PX,
  PDF_PAGE_MAX_WIDTH_PX,
  buildPdfPageLayout,
  computePdfPageHeight,
  computePdfPageWidth,
  computePdfRenderWindow,
  findDominantPdfPage,
  parsePdfPageDimensions,
  tierForPdfPage,
  scrollToReveal,
  scrollTopForPage,
} from "./pdfPageLayout";

describe("parsePdfPageDimensions", () => {
  it("returns an empty map when pages are absent", () => {
    const parsed = parsePdfPageDimensions(undefined, 10);
    expect(parsed).toBeInstanceOf(Map);
    expect(parsed?.size).toBe(0);
  });

  it("accepts valid sparse page dimensions and ignores entries without dimensions", () => {
    const parsed = parsePdfPageDimensions(
      [
        { number: 1, width: 905, height: 1280 },
        { number: 2 },
        { number: 5, width: 1280, height: 720 },
      ],
      10,
    );
    expect(parsed?.get(1)).toEqual({ width: 905, height: 1280 });
    expect(parsed?.has(2)).toBe(false);
    expect(parsed?.get(5)).toEqual({ width: 1280, height: 720 });
  });

  it.each([
    ["not an array", "bad"],
    ["more entries than pageCount", [{ number: 1 }, { number: 2 }, { number: 3 }]],
    ["primitive item", [42]],
    ["array item", [[]]],
    ["page number 0", [{ number: 0, width: 100, height: 100 }]],
    ["page number out of bounds", [{ number: 3, width: 100, height: 100 }]],
    ["non-integer page number", [{ number: 1.5, width: 100, height: 100 }]],
    [
      "duplicate page number",
      [
        { number: 1, width: 100, height: 100 },
        { number: 1, width: 200, height: 200 },
      ],
    ],
    ["only width present", [{ number: 1, width: 905 }]],
    ["only height present", [{ number: 1, height: 1280 }]],
    ["zero dimension", [{ number: 1, width: 0, height: 1280 }]],
    ["negative dimension", [{ number: 1, width: 905, height: -10 }]],
    ["oversized dimension", [{ number: 1, width: MAX_PDF_PAGE_DIMENSION_PX + 1, height: 1280 }]],
    ["non-integer dimension", [{ number: 1, width: 905.5, height: 1280 }]],
  ])("rejects %s fail-closed", (_label, input) => {
    expect(parsePdfPageDimensions(input, 2)).toBeNull();
  });
});

describe("geometry calculations", () => {
  it("clamps width to PDF_PAGE_MAX_WIDTH_PX and floors fractional widths", () => {
    expect(computePdfPageWidth(1400, 1)).toBe(PDF_PAGE_MAX_WIDTH_PX);
    expect(computePdfPageWidth(296, 1)).toBe(296);
    expect(computePdfPageWidth(296.9, 1)).toBe(296);
    expect(computePdfPageWidth(296, 1.25)).toBe(370);
    expect(computePdfPageWidth(0, 1)).toBe(PDF_PAGE_MAX_WIDTH_PX);
    expect(computePdfPageWidth(1, 0.5)).toBe(1);
  });

  it("computes scaled height from dimensions or falls back to A4 default ratio", () => {
    expect(computePdfPageHeight(800, { width: 1280, height: 720 })).toBe(450);
    expect(computePdfPageHeight(800, { width: 905, height: 1280 })).toBe(1131);
    expect(computePdfPageHeight(800)).toBe(Math.round(800 / PDF_DEFAULT_ASPECT_RATIO));
  });

  it("builds mixed portrait and landscape offsets and total height", () => {
    const dims = new Map([
      [1, { width: 900, height: 1200 }],
      [2, { width: 1200, height: 600 }],
    ]);
    const layout = buildPdfPageLayout(3, 600, dims, 16);
    expect(layout.heights[0]).toBe(800);
    expect(layout.heights[1]).toBe(300);
    expect(layout.heights[2]).toBe(Math.round(600 / PDF_DEFAULT_ASPECT_RATIO));
    expect(layout.offsets).toEqual([0, 816, 1132]);
    expect(layout.totalHeight).toBe(1132 + layout.heights[2]);
  });

  it("handles zero pages safely", () => {
    const empty = buildPdfPageLayout(0, 600, new Map());
    expect(empty.totalHeight).toBe(0);
    expect(findDominantPdfPage(0, 500, 20, empty)).toBe(1);
    expect(computePdfRenderWindow(0, 500, 20, empty)).toEqual({
      visibleStart: 1,
      visibleEnd: 0,
      prefetchStart: 1,
      prefetchEnd: 0,
      keepStart: 1,
      keepEnd: 0,
    });
  });
});

describe("dominant page and render window", () => {
  const mixedDims = new Map(
    Array.from({ length: 120 }, (_, i) => [
      i + 1,
      i % 2 === 0 ? { width: 905, height: 1280 } : { width: 1280, height: 720 },
    ]),
  );
  const layout = buildPdfPageLayout(120, 800, mixedDims, PDF_PAGE_GAP_PX);

  it("finds dominant page accurately at top, middle, and bottom", () => {
    expect(findDominantPdfPage(0, 700, 20, layout)).toBe(1);
    const page60Top = 20 + layout.offsets[59];
    expect(findDominantPdfPage(page60Top, 700, 20, layout)).toBe(60);
    const maxScroll = 20 + layout.totalHeight - 700;
    expect(findDominantPdfPage(maxScroll, 700, 20, layout)).toBe(120);
  });

  it("bounds visible, prefetch, and retained windows on a 120-page PDF", () => {
    const midScroll = 20 + layout.offsets[49];
    const window = computePdfRenderWindow(midScroll, 700, 20, layout);
    expect(window.visibleStart).toBe(50);
    expect(window.keepEnd - window.keepStart + 1).toBeLessThanOrEqual(12);
    expect(tierForPdfPage(window.visibleStart, window)).toBe("visible");
    expect(tierForPdfPage(window.prefetchStart, window)).toBe("prefetch");
    expect(tierForPdfPage(window.keepStart, window)).toBe("retained");
    expect(tierForPdfPage(window.keepEnd, window)).toBe("retained");
  });

  it("clamps window to valid bounds for tiny PDFs and zero viewport height", () => {
    const tiny = buildPdfPageLayout(2, 600, new Map());
    const window = computePdfRenderWindow(0, 0, 0, tiny);
    expect(window.visibleStart).toBe(1);
    expect(window.keepStart).toBe(1);
    expect(window.keepEnd).toBe(2);
  });

  it("applies hysteresis near page boundaries and switches when clearly dominant", () => {
    const uniformDims = new Map([
      [1, { width: 800, height: 800 }],
      [2, { width: 800, height: 800 }],
      [3, { width: 800, height: 800 }],
    ]);
    const uniform = buildPdfPageLayout(3, 800, uniformDims, 16);
    // Boundary midpoint between page 1 (0..800) and page 2 (816..1616) inside a 600px viewport.
    const midpointScroll = 20 + 808 - 300;
    // Slight nudge past midpoint stays on page 1 due to hysteresis.
    expect(findDominantPdfPage(midpointScroll + 10, 600, 20, uniform, 1)).toBe(1);
    // Scrolling further so page 2 clearly dominates switches to page 2.
    expect(findDominantPdfPage(midpointScroll + 60, 600, 20, uniform, 1)).toBe(2);
    // When currentPage is no longer visible, switch immediately without hysteresis.
    expect(findDominantPdfPage(20 + uniform.offsets[2], 600, 20, uniform, 1)).toBe(3);
  });

  it("falls back to first visible page when viewport height is zero", () => {
    const page3Top = 20 + layout.offsets[2];
    expect(findDominantPdfPage(page3Top, 0, 20, layout, 1)).toBe(3);
  });
});

describe("scrollTopForPage", () => {
  const landscape = new Map([1, 2, 3].map((page) => [page, { width: 1280, height: 720 }]));
  const layout = buildPdfPageLayout(3, 960, landscape);
  const second = 20 + 540 + PDF_PAGE_GAP_PX;

  it("starts a page that does not fit at its top", () => {
    const viewport = { height: 400, paddingTop: 20, margin: 20 };
    expect(scrollTopForPage(1, layout, viewport)).toBe(0);
    expect(scrollTopForPage(2, layout, viewport)).toBe(second);
  });

  it("centres a page that fits, below an open search", () => {
    expect(scrollTopForPage(2, layout, { height: 740, paddingTop: 20, margin: 20 })).toBe(
      second - 100,
    );
    // The search takes 56px: the page is centred in the 684px under it.
    expect(scrollTopForPage(2, layout, { height: 740, paddingTop: 76, margin: 20 })).toBe(
      second + 56 - 56 - 72,
    );
  });
});

describe("scrollToReveal", () => {
  it("stays while the target is comfortably in view and otherwise brings it there", () => {
    expect(scrollToReveal(1000, 800, 1400)).toBe(1000);
    // Behind the search bar, below the screen and above it.
    expect(scrollToReveal(1000, 800, 1100)).toBe(820);
    expect(scrollToReveal(1000, 800, 5000)).toBe(4720);
    expect(scrollToReveal(1000, 800, 100)).toBe(0);
  });
});
