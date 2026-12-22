import { describe, expect, it } from "vitest";

import { computeImageFitLayout, formatFitPercentage } from "./imageFitLayout";

describe("computeImageFitLayout", () => {
  it("scales a large landscape image down to fit width without cropping", () => {
    const layout = computeImageFitLayout(
      { width: 1000, height: 600 },
      { width: 2000, height: 1000 },
    );
    expect(layout).toEqual({
      scale: 0.5,
      width: 1000,
      height: 500,
      scaledDown: true,
    });
  });

  it("scales a large portrait image down to fit height without cropping", () => {
    const layout = computeImageFitLayout(
      { width: 1000, height: 600 },
      { width: 1200, height: 2400 },
    );
    expect(layout).toEqual({
      scale: 0.25,
      width: 300,
      height: 600,
      scaledDown: true,
    });
  });

  it("scales a large square image uniformly using the tightest axis", () => {
    const layout = computeImageFitLayout(
      { width: 1000, height: 600 },
      { width: 1200, height: 1200 },
    );
    expect(layout).toEqual({
      scale: 0.5,
      width: 600,
      height: 600,
      scaledDown: true,
    });
  });

  it("never upscales images smaller than the viewport", () => {
    const layout = computeImageFitLayout({ width: 1280, height: 720 }, { width: 120, height: 80 });
    expect(layout).toEqual({
      scale: 1,
      width: 120,
      height: 80,
      scaledDown: false,
    });
  });

  it("keeps exact-fit images at 100% scale", () => {
    const layout = computeImageFitLayout({ width: 800, height: 600 }, { width: 800, height: 600 });
    expect(layout).toEqual({
      scale: 1,
      width: 800,
      height: 600,
      scaledDown: false,
    });
  });

  it("handles ultra-wide, ultra-tall, and mobile portrait viewports", () => {
    const wide = computeImageFitLayout({ width: 1000, height: 600 }, { width: 4000, height: 200 });
    expect(wide).toEqual({ scale: 0.25, width: 1000, height: 50, scaledDown: true });

    const tall = computeImageFitLayout({ width: 1000, height: 600 }, { width: 300, height: 4000 });
    expect(tall?.scale).toBeCloseTo(0.15, 6);
    expect(tall?.width).toBeCloseTo(45, 6);
    expect(tall?.height).toBeCloseTo(600, 6);

    const mobile = computeImageFitLayout(
      { width: 390, height: 700 },
      { width: 1560, height: 1040 },
    );
    expect(mobile).toEqual({ scale: 0.25, width: 390, height: 260, scaledDown: true });
  });

  it("applies symmetric positive padding and ignores negative or oversized padding", () => {
    expect(
      computeImageFitLayout({ width: 1000, height: 600 }, { width: 1800, height: 900 }, 50),
    ).toEqual({
      scale: 0.5,
      width: 900,
      height: 450,
      scaledDown: true,
    });

    expect(
      computeImageFitLayout({ width: 1000, height: 600 }, { width: 2000, height: 1000 }, -20),
    ).toEqual({
      scale: 0.5,
      width: 1000,
      height: 500,
      scaledDown: true,
    });

    // Padding consuming the entire viewport falls back to the raw viewport dimensions.
    expect(
      computeImageFitLayout({ width: 100, height: 100 }, { width: 200, height: 200 }, 60),
    ).toEqual({
      scale: 0.5,
      width: 100,
      height: 100,
      scaledDown: true,
    });
  });

  it.each([
    [
      { width: 0, height: 600 },
      { width: 100, height: 100 },
    ],
    [
      { width: 800, height: -1 },
      { width: 100, height: 100 },
    ],
    [
      { width: 800, height: 600 },
      { width: 0, height: 100 },
    ],
    [
      { width: 800, height: 600 },
      { width: 100, height: Number.NaN },
    ],
    [
      { width: Number.POSITIVE_INFINITY, height: 600 },
      { width: 100, height: 100 },
    ],
  ])("returns null for invalid dimensions %j / %j", (viewport, image) => {
    expect(computeImageFitLayout(viewport, image)).toBeNull();
  });
});

describe("formatFitPercentage", () => {
  it("rounds positive scales and defaults invalid values to 100%", () => {
    expect(formatFitPercentage(1)).toBe("100%");
    expect(formatFitPercentage(0.4167)).toBe("42%");
    expect(formatFitPercentage(0)).toBe("100%");
    expect(formatFitPercentage(Number.NaN)).toBe("100%");
  });
});
