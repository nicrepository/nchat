/**
 * Pure zoom and pan math for ImageRenderer (issue #1203, epic #806).
 *
 * Keeps zoom bounded relative to the fit-to-screen baseline (1x..4x) and
 * restricts pan strictly to the overflow beyond the viewport so an image that
 * already fits on screen can never be dragged around uselessly.
 */

import type { Dimensions, ImageFitLayout } from "./imageFitLayout";

export const MIN_IMAGE_ZOOM = 1;
export const MAX_IMAGE_ZOOM = 4;
export const QUICK_ZOOM_LEVEL = 2;
export const IMAGE_ZOOM_STEPS: readonly number[] = [1, 1.5, 2, 3, 4];

const ZOOM_EPSILON = 0.01;
const OVERFLOW_EPSILON_PX = 0.5;

export interface Point {
  x: number;
  y: number;
}

export interface PanBounds {
  maxX: number;
  maxY: number;
}

export const ZERO_POINT: Point = { x: 0, y: 0 };
export const ZERO_PAN_BOUNDS: PanBounds = { maxX: 0, maxY: 0 };

function clampValue(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(value, min), max);
}

/** Clamps a zoom multiplier into `[MIN_IMAGE_ZOOM, MAX_IMAGE_ZOOM]`. */
export function clampImageZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return MIN_IMAGE_ZOOM;
  return Math.min(Math.max(zoom, MIN_IMAGE_ZOOM), MAX_IMAGE_ZOOM);
}

/** Returns the next zoom step strictly above `current`, capped at max. */
export function stepZoomIn(current: number): number {
  const safe = clampImageZoom(current);
  for (const step of IMAGE_ZOOM_STEPS) {
    if (step > safe + ZOOM_EPSILON) return step;
  }
  return MAX_IMAGE_ZOOM;
}

/** Returns the previous zoom step strictly below `current`, floored at min. */
export function stepZoomOut(current: number): number {
  const safe = clampImageZoom(current);
  for (let i = IMAGE_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (IMAGE_ZOOM_STEPS[i] < safe - ZOOM_EPSILON) return IMAGE_ZOOM_STEPS[i];
  }
  return MIN_IMAGE_ZOOM;
}

/** Toggles between fit-to-screen (1x) and quick inspection zoom (2x). */
export function toggleQuickZoom(current: number): number {
  const safe = clampImageZoom(current);
  return safe > MIN_IMAGE_ZOOM + ZOOM_EPSILON ? MIN_IMAGE_ZOOM : QUICK_ZOOM_LEVEL;
}

/** Computes symmetric half-overflow pan limits along each axis. */
export function computePanBounds(viewport: Dimensions, rendered: Dimensions): PanBounds {
  if (
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    !Number.isFinite(rendered.width) ||
    !Number.isFinite(rendered.height)
  ) {
    return ZERO_PAN_BOUNDS;
  }
  const overflowX = rendered.width - viewport.width;
  const overflowY = rendered.height - viewport.height;
  return {
    maxX: overflowX > OVERFLOW_EPSILON_PX ? overflowX / 2 : 0,
    maxY: overflowY > OVERFLOW_EPSILON_PX ? overflowY / 2 : 0,
  };
}

/** Clamps a pan offset inside `[-maxX..maxX, -maxY..maxY]`. */
export function clampPanOffset(offset: Point, bounds: PanBounds): Point {
  return {
    x: clampValue(offset.x, -bounds.maxX, bounds.maxX),
    y: clampValue(offset.y, -bounds.maxY, bounds.maxY),
  };
}

/**
 * Reports whether the image overflows the viewport at `zoom` and may be panned.
 * Always returns `false` at fit scale or when a zoomed small image still fits.
 */
export function canPanImage(
  viewport: Dimensions,
  fitLayout: ImageFitLayout,
  zoom: number,
): boolean {
  const safeZoom = clampImageZoom(zoom);
  if (safeZoom <= MIN_IMAGE_ZOOM) return false;
  const bounds = computePanBounds(viewport, {
    width: fitLayout.width * safeZoom,
    height: fitLayout.height * safeZoom,
  });
  return bounds.maxX > 0 || bounds.maxY > 0;
}

/** Euclidean distance between two pointer positions for pinch-to-zoom. */
export function computePinchDistance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/** Computes the clamped zoom level resulting from a pinch gesture. */
export function computePinchZoom(
  startZoom: number,
  startDistance: number,
  currentDistance: number,
): number {
  if (
    !Number.isFinite(startDistance) ||
    startDistance <= 0 ||
    !Number.isFinite(currentDistance) ||
    currentDistance <= 0
  ) {
    return clampImageZoom(startZoom);
  }
  return clampImageZoom(startZoom * (currentDistance / startDistance));
}
