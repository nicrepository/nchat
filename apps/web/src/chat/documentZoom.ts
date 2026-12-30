/**
 * Pure zoom presets, fit-page calculation, page-jump validation, and
 * scroll-anchor math for continuous PDF previews (issue #1207).
 *
 * Kept free of DOM/React state so boundary behavior and anchor preservation
 * across zoom transitions stay deterministic and unit-testable.
 */

import {
  computePdfPageHeight,
  computePdfPageWidth,
  type PdfPageDimension,
  type PdfPageLayout,
} from "./pdfPageLayout";

export const MIN_DOCUMENT_ZOOM = 0.25;
export const MIN_MANUAL_DOCUMENT_ZOOM = 0.5;
export const MAX_DOCUMENT_ZOOM = 2.5;

export const DOCUMENT_ZOOM_STEPS: readonly number[] = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5];
export const DOCUMENT_ZOOM_PRESETS: readonly number[] = [1, 1.25, 1.5, 2];

const ZOOM_EPSILON = 0.01;
const PAGE_JUMP_PATTERN = /^\d+$/;

export type DocumentZoomMode = "fit-width" | "fit-page" | "custom";

export interface DocumentZoomState {
  mode: DocumentZoomMode;
  customZoom: number;
}

export interface PdfScrollAnchor {
  page: number;
  pageProgress: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Clamps a zoom multiplier into `[MIN_DOCUMENT_ZOOM, MAX_DOCUMENT_ZOOM]`. */
export function clampDocumentZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return clamp(zoom, MIN_DOCUMENT_ZOOM, MAX_DOCUMENT_ZOOM);
}

/** Returns the next zoom step strictly above `currentZoom`, capped at max. */
export function stepDocumentZoomIn(currentZoom: number): number {
  const safe = clampDocumentZoom(currentZoom);
  for (const step of DOCUMENT_ZOOM_STEPS) {
    if (step > safe + ZOOM_EPSILON) return step;
  }
  return MAX_DOCUMENT_ZOOM;
}

/** Returns the previous zoom step strictly below `currentZoom`, floored at manual min. */
export function stepDocumentZoomOut(currentZoom: number): number {
  const safe = clampDocumentZoom(currentZoom);
  for (let i = DOCUMENT_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (DOCUMENT_ZOOM_STEPS[i] < safe - ZOOM_EPSILON) return DOCUMENT_ZOOM_STEPS[i];
  }
  return MIN_MANUAL_DOCUMENT_ZOOM;
}

/**
 * Computes the zoom multiplier relative to `fit-width` so the given page fits
 * completely within the visible height without exceeding `contentWidth`.
 */
export function computeFitPageZoom(
  contentWidth: number,
  viewportHeight: number,
  paddingTop: number,
  pageDimension?: PdfPageDimension,
): number {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return 1;
  const baseWidth = computePdfPageWidth(contentWidth, 1);
  const baseHeight = computePdfPageHeight(baseWidth, pageDimension);
  if (baseHeight <= 0) return 1;

  const availableHeight = Math.max(1, viewportHeight - Math.max(0, paddingTop) * 2);
  const heightScale = availableHeight / baseHeight;
  // Past its own pixels a page only gets blurred, so it stops growing there.
  const sharpWidth = Math.min(contentWidth, pageDimension?.width ?? contentWidth);
  const maxWidthScale = Math.max(1, sharpWidth / baseWidth);
  return clampDocumentZoom(Math.min(heightScale, maxWidthScale));
}

export function resolveEffectiveDocumentZoom(
  state: DocumentZoomState,
  contentWidth: number,
  viewportHeight: number,
  paddingTop: number,
  pageDimension?: PdfPageDimension,
): number {
  if (state.mode === "fit-width") return 1;
  if (state.mode === "fit-page") {
    return computeFitPageZoom(contentWidth, viewportHeight, paddingTop, pageDimension);
  }
  return clampDocumentZoom(state.customZoom);
}

/** Validates a direct page-jump input fail-closed against `1..pageCount`. */
export function parsePageJumpInput(raw: string, pageCount: number): number | null {
  if (!Number.isInteger(pageCount) || pageCount < 1) return null;
  const trimmed = raw.trim();
  if (!PAGE_JUMP_PATTERN.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > pageCount) return null;
  return parsed;
}

/**
 * Captures the reader's relative position within `dominantPage` before a zoom
 * change so the same page and vertical progress remain anchored afterward.
 */
export function capturePdfScrollAnchor(
  scrollTop: number,
  paddingTop: number,
  layout: PdfPageLayout,
  dominantPage: number,
): PdfScrollAnchor {
  const count = layout.heights.length;
  if (count === 0) return { page: 1, pageProgress: 0 };
  const safePage = clamp(Math.floor(dominantPage), 1, count);
  const index = safePage - 1;
  const height = Math.max(1, layout.heights[index]);
  const pageTop = paddingTop + layout.offsets[index];
  const rawProgress = (scrollTop - pageTop) / height;
  const pageProgress = Number.isFinite(rawProgress) ? clamp(rawProgress, 0, 1) : 0;
  return { page: safePage, pageProgress };
}

/** Maps a previously captured scroll anchor back to a clamped `scrollTop`. */
export function restorePdfScrollTop(
  anchor: PdfScrollAnchor,
  paddingTop: number,
  viewportHeight: number,
  layout: PdfPageLayout,
): number {
  const count = layout.heights.length;
  if (count === 0) return 0;
  const safePage = clamp(Math.floor(anchor.page), 1, count);
  const index = safePage - 1;
  const progress = Number.isFinite(anchor.pageProgress) ? clamp(anchor.pageProgress, 0, 1) : 0;
  const target = paddingTop + layout.offsets[index] + progress * layout.heights[index];
  const maxScroll = Math.max(0, paddingTop + layout.totalHeight - Math.max(0, viewportHeight));
  return clamp(Math.round(target), 0, Math.round(maxScroll));
}
