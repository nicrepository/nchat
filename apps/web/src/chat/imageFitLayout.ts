/**
 * Pure fit-to-screen geometry calculations for ImageRenderer (issue #1202,
 * epic #806).
 *
 * Ensures images always open fully visible inside the available viewer stage,
 * preserving natural aspect ratio without cropping or automatic upscaling
 * above 100%.
 */

export interface Dimensions {
  width: number;
  height: number;
}

export interface ImageFitLayout {
  scale: number;
  width: number;
  height: number;
  scaledDown: boolean;
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function resolveAvailableSpace(viewport: Dimensions, padding: number): Dimensions {
  const safePadding = Number.isFinite(padding) && padding > 0 ? padding : 0;
  const width = viewport.width - safePadding * 2;
  const height = viewport.height - safePadding * 2;
  if (width > 0 && height > 0) {
    return { width, height };
  }
  return viewport;
}

/**
 * Computes the initial fit-to-screen box for an image within a viewport.
 *
 * Large images scale down uniformly to fit inside `viewport` (minus optional
 * symmetric `padding`). Small images remain at `scale = 1` (never upscaled).
 * Returns `null` when either dimension pair is missing or invalid.
 */
export function computeImageFitLayout(
  viewport: Dimensions,
  image: Dimensions,
  padding = 0,
): ImageFitLayout | null {
  if (
    !isPositiveFinite(viewport.width) ||
    !isPositiveFinite(viewport.height) ||
    !isPositiveFinite(image.width) ||
    !isPositiveFinite(image.height)
  ) {
    return null;
  }

  const available = resolveAvailableSpace(viewport, padding);
  const scale = Math.min(available.width / image.width, available.height / image.height, 1);

  return {
    scale,
    width: image.width * scale,
    height: image.height * scale,
    scaledDown: scale < 1,
  };
}

/** Formats a scale ratio (0..1+) as a rounded percentage label. */
export function formatFitPercentage(scale: number): string {
  if (!isPositiveFinite(scale)) return "100%";
  return `${Math.round(scale * 100)}%`;
}
