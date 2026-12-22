import { describe, expect, it } from "vitest";

import {
  MAX_IMAGE_ZOOM,
  MIN_IMAGE_ZOOM,
  QUICK_ZOOM_LEVEL,
  canPanImage,
  clampImageZoom,
  clampPanOffset,
  computePanBounds,
  computePinchDistance,
  computePinchZoom,
  stepZoomIn,
  stepZoomOut,
  toggleQuickZoom,
} from "./imageZoomPan";

describe("zoom bounds and stepping", () => {
  it("clamps zoom into [1, 4] and defaults non-finite values to 1", () => {
    expect(clampImageZoom(0.5)).toBe(MIN_IMAGE_ZOOM);
    expect(clampImageZoom(1.75)).toBe(1.75);
    expect(clampImageZoom(9)).toBe(MAX_IMAGE_ZOOM);
    expect(clampImageZoom(Number.NaN)).toBe(MIN_IMAGE_ZOOM);
    expect(clampImageZoom(Number.POSITIVE_INFINITY)).toBe(MIN_IMAGE_ZOOM);
  });

  it("steps cleanly through zoom levels in both directions", () => {
    expect(stepZoomIn(1)).toBe(1.5);
    expect(stepZoomIn(1.5)).toBe(2);
    expect(stepZoomIn(2)).toBe(3);
    expect(stepZoomIn(3)).toBe(4);
    expect(stepZoomIn(4)).toBe(4);
    expect(stepZoomIn(2.2)).toBe(3);

    expect(stepZoomOut(4)).toBe(3);
    expect(stepZoomOut(3)).toBe(2);
    expect(stepZoomOut(2)).toBe(1.5);
    expect(stepZoomOut(1.5)).toBe(1);
    expect(stepZoomOut(1)).toBe(1);
    expect(stepZoomOut(2.4)).toBe(2);
  });

  it("toggles quick zoom between fit and 2x", () => {
    expect(toggleQuickZoom(1)).toBe(QUICK_ZOOM_LEVEL);
    expect(toggleQuickZoom(2)).toBe(MIN_IMAGE_ZOOM);
    expect(toggleQuickZoom(3.5)).toBe(MIN_IMAGE_ZOOM);
  });
});

describe("pan bounds and eligibility", () => {
  it("computes symmetric half-overflow bounds and ignores sub-pixel noise", () => {
    expect(computePanBounds({ width: 1000, height: 600 }, { width: 1400, height: 500 })).toEqual({
      maxX: 200,
      maxY: 0,
    });
    expect(
      computePanBounds({ width: 1000, height: 600 }, { width: 1000.4, height: 600.2 }),
    ).toEqual({ maxX: 0, maxY: 0 });
    expect(
      computePanBounds({ width: Number.NaN, height: 600 }, { width: 1200, height: 800 }),
    ).toEqual({ maxX: 0, maxY: 0 });
  });

  it("clamps pan offsets and guards non-finite values", () => {
    expect(clampPanOffset({ x: 350, y: -120 }, { maxX: 200, maxY: 80 })).toEqual({
      x: 200,
      y: -80,
    });
    expect(
      clampPanOffset({ x: Number.NaN, y: Number.POSITIVE_INFINITY }, { maxX: 100, maxY: 50 }),
    ).toEqual({
      x: 0,
      y: 0,
    });
  });

  it("enables pan strictly when the zoomed image exceeds the viewport", () => {
    const viewport = { width: 1000, height: 600 };
    const largeFit = { scale: 0.5, width: 1000, height: 500, scaledDown: true };
    const smallFit = { scale: 1, width: 64, height: 64, scaledDown: false };

    expect(canPanImage(viewport, largeFit, 1)).toBe(false);
    expect(canPanImage(viewport, largeFit, 1.5)).toBe(true);
    // Zoomed small image (128x128) still fits in 1000x600 viewport: never draggable.
    expect(canPanImage(viewport, smallFit, 2)).toBe(false);
    expect(canPanImage(viewport, smallFit, 4)).toBe(false);
  });
});

describe("pinch zoom math", () => {
  it("computes Euclidean distance and clamped pinch zoom ratio", () => {
    expect(computePinchDistance({ x: 0, y: 0 }, { x: 30, y: 40 })).toBe(50);
    expect(computePinchZoom(1, 100, 200)).toBe(2);
    expect(computePinchZoom(2, 100, 300)).toBe(MAX_IMAGE_ZOOM);
    expect(computePinchZoom(2, 100, 10)).toBe(MIN_IMAGE_ZOOM);
    expect(computePinchZoom(2, 0, 100)).toBe(2);
    expect(computePinchZoom(2, 100, Number.NaN)).toBe(2);
  });
});
