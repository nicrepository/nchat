/**
 * Pure geometry, dimension validation, and render-window calculations for
 * virtualized continuous PDF previews (issue #1206).
 *
 * Every function is deterministic and side-effect free so layout math,
 * dominant-page detection, and eviction bounds can be unit-tested without DOM
 * layout mocks.
 */

export const PDF_PAGE_MAX_WIDTH_PX = 960;
export const PDF_PAGE_GAP_PX = 16;
export const PDF_DEFAULT_ASPECT_RATIO = 1 / 1.414;
export const MAX_PDF_PREVIEW_PAGES = 1000;
export const MAX_PDF_PAGE_DIMENSION_PX = 10_000;

export const PDF_PREFETCH_BEHIND = 1;
export const PDF_PREFETCH_AHEAD = 2;
export const PDF_RETAIN_BEHIND = 3;
export const PDF_RETAIN_AHEAD = 4;

export interface PdfPageDimension {
  width: number;
  height: number;
}

export interface PdfPageLayout {
  pageWidth: number;
  offsets: number[];
  heights: number[];
  totalHeight: number;
}

export type PdfPageTier = "visible" | "prefetch" | "retained";

export interface PdfRenderWindow {
  visibleStart: number;
  visibleEnd: number;
  prefetchStart: number;
  prefetchEnd: number;
  keepStart: number;
  keepEnd: number;
}

function isValidDimensionValue(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= MAX_PDF_PAGE_DIMENSION_PX
  );
}

function parsePageEntryDimension(
  entry: Record<string, unknown>,
): PdfPageDimension | "absent" | null {
  if (entry.width === undefined && entry.height === undefined) return "absent";
  if (!isValidDimensionValue(entry.width) || !isValidDimensionValue(entry.height)) return null;
  return { width: entry.width, height: entry.height };
}

/**
 * Validates optional `pages` dimensions from `/document-preview` fail-closed.
 * Returns an empty map when absent, or `null` when any entry is malformed,
 * duplicated, out of bounds, or carries invalid/unpaired dimensions.
 */
export function parsePdfPageDimensions(
  pages: unknown,
  pageCount: number,
): ReadonlyMap<number, PdfPageDimension> | null {
  const result = new Map<number, PdfPageDimension>();
  if (pages === undefined) return result;
  if (!Array.isArray(pages) || pages.length > pageCount) return null;

  const seen = new Set<number>();
  for (const item of pages) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    const num = entry.number;
    if (typeof num !== "number" || !Number.isInteger(num) || num < 1 || num > pageCount) {
      return null;
    }
    if (seen.has(num)) return null;
    seen.add(num);
    const dim = parsePageEntryDimension(entry);
    if (dim === null) return null;
    if (dim !== "absent") result.set(num, dim);
  }
  return result;
}

/**
 * Where to scroll to read a page: its top, or centred in the free height when it
 * fits whole. `margin` is `paddingTop` without the room the search takes.
 */
export function scrollTopForPage(
  page: number,
  layout: PdfPageLayout,
  viewport: { height: number; paddingTop: number; margin: number },
): number {
  if (page <= 1) return 0;
  const top = viewport.paddingTop + (layout.offsets[page - 1] ?? 0);
  const covered = viewport.paddingTop - viewport.margin;
  const slack = viewport.height - covered - (layout.heights[page - 1] ?? 0);
  return Math.max(0, Math.round(slack > 0 ? top - covered - slack / 2 : top));
}

/**
 * Computes the rendered width in pixels for a PDF page. Uses `floor` so a
 * narrow mobile viewport never overflows by a fractional pixel at 100% zoom.
 */
export function computePdfPageWidth(contentWidth: number, zoom: number): number {
  const baseWidth =
    contentWidth > 0 ? Math.min(contentWidth, PDF_PAGE_MAX_WIDTH_PX) : PDF_PAGE_MAX_WIDTH_PX;
  return Math.max(1, Math.floor(baseWidth * zoom));
}

export function computePdfPageHeight(pageWidth: number, dimension?: PdfPageDimension): number {
  if (dimension && dimension.width > 0 && dimension.height > 0) {
    return Math.max(1, Math.round(pageWidth * (dimension.height / dimension.width)));
  }
  return Math.max(1, Math.round(pageWidth / PDF_DEFAULT_ASPECT_RATIO));
}

export function buildPdfPageLayout(
  pageCount: number,
  pageWidth: number,
  dimensions: ReadonlyMap<number, PdfPageDimension>,
  gap = PDF_PAGE_GAP_PX,
): PdfPageLayout {
  const safeCount = Math.max(0, Math.floor(pageCount));
  const offsets: number[] = new Array(safeCount);
  const heights: number[] = new Array(safeCount);
  let cursor = 0;

  for (let i = 0; i < safeCount; i += 1) {
    const height = computePdfPageHeight(pageWidth, dimensions.get(i + 1));
    offsets[i] = cursor;
    heights[i] = height;
    cursor += height + (i < safeCount - 1 ? gap : 0);
  }

  return { pageWidth, offsets, heights, totalHeight: cursor };
}

/** Returns the 0-based index of the first page whose bottom exceeds `targetY`. */
function findFirstPageEndingAfter(targetY: number, layout: PdfPageLayout): number {
  let low = 0;
  let high = layout.heights.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (layout.offsets[mid] + layout.heights[mid] > targetY) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  return low;
}

function visibleOverlap(
  offset: number,
  height: number,
  viewTop: number,
  viewBottom: number,
): number {
  return Math.max(0, Math.min(offset + height, viewBottom) - Math.max(offset, viewTop));
}

function pickMostVisiblePage(
  firstIdx: number,
  viewTop: number,
  viewBottom: number,
  layout: PdfPageLayout,
): { index: number; overlap: number } {
  let bestIndex = firstIdx;
  let bestOverlap = -1;
  const count = layout.heights.length;

  for (let i = firstIdx; i < count && layout.offsets[i] < viewBottom; i += 1) {
    const overlap = visibleOverlap(layout.offsets[i], layout.heights[i], viewTop, viewBottom);
    if (overlap > bestOverlap) {
      bestIndex = i;
      bestOverlap = overlap;
    }
  }
  return { index: bestIndex, overlap: Math.max(0, bestOverlap) };
}

/**
 * Returns the 1-based dominant page for the current scroll offset using O(log N)
 * lookup plus visible-overlap comparison with hysteresis so the indicator stays
 * stable near page boundaries.
 */
export function findDominantPdfPage(
  scrollTop: number,
  viewportHeight: number,
  paddingTop: number,
  layout: PdfPageLayout,
  currentPage?: number,
): number {
  const count = layout.heights.length;
  if (count <= 1 || scrollTop <= 0) return 1;
  const maxScroll = Math.max(0, paddingTop + layout.totalHeight - viewportHeight);
  if (viewportHeight > 0 && scrollTop >= maxScroll - 1) return count;

  const viewTop = Math.max(0, scrollTop - paddingTop);
  if (viewportHeight <= 0) return findFirstPageEndingAfter(viewTop, layout) + 1;

  const viewBottom = viewTop + viewportHeight;
  const firstIdx = findFirstPageEndingAfter(viewTop, layout);
  const best = pickMostVisiblePage(firstIdx, viewTop, viewBottom, layout);

  if (
    currentPage !== undefined &&
    currentPage >= 1 &&
    currentPage <= count &&
    currentPage - 1 !== best.index
  ) {
    const currentIdx = currentPage - 1;
    const currentOverlap = visibleOverlap(
      layout.offsets[currentIdx],
      layout.heights[currentIdx],
      viewTop,
      viewBottom,
    );
    const margin = Math.min(48, viewportHeight * 0.15, layout.heights[best.index] * 0.25);
    if (currentOverlap > 0 && best.overlap < currentOverlap + margin) return currentPage;
  }

  return best.index + 1;
}

export function computePdfRenderWindow(
  scrollTop: number,
  viewportHeight: number,
  paddingTop: number,
  layout: PdfPageLayout,
): PdfRenderWindow {
  const count = layout.heights.length;
  if (count === 0) {
    return {
      visibleStart: 1,
      visibleEnd: 0,
      prefetchStart: 1,
      prefetchEnd: 0,
      keepStart: 1,
      keepEnd: 0,
    };
  }
  const effectiveHeight = viewportHeight > 0 ? viewportHeight : Math.max(layout.heights[0], 800);
  const viewTop = Math.max(0, scrollTop - paddingTop);
  const viewBottom = viewTop + effectiveHeight;

  const firstIdx = findFirstPageEndingAfter(viewTop, layout);
  let lastIdx = firstIdx;
  while (lastIdx + 1 < count && layout.offsets[lastIdx + 1] < viewBottom) {
    lastIdx += 1;
  }

  const visibleStart = firstIdx + 1;
  const visibleEnd = lastIdx + 1;
  return {
    visibleStart,
    visibleEnd,
    prefetchStart: Math.max(1, visibleStart - PDF_PREFETCH_BEHIND),
    prefetchEnd: Math.min(count, visibleEnd + PDF_PREFETCH_AHEAD),
    keepStart: Math.max(1, visibleStart - PDF_RETAIN_BEHIND),
    keepEnd: Math.min(count, visibleEnd + PDF_RETAIN_AHEAD),
  };
}

export function tierForPdfPage(page: number, window: PdfRenderWindow): PdfPageTier {
  if (page >= window.visibleStart && page <= window.visibleEnd) return "visible";
  if (page >= window.prefetchStart && page <= window.prefetchEnd) return "prefetch";
  return "retained";
}

/**
 * Scroll offset that shows `target` on one axis. It stays put while the target is
 * already comfortably in view, so stepping through matches on the same screen
 * does not move the page.
 */
export function scrollToReveal(current: number, viewport: number, target: number): number {
  const position = target - current;
  if (position >= viewport * 0.25 && position <= viewport * 0.75) return current;
  return Math.max(0, target - viewport * 0.35);
}
