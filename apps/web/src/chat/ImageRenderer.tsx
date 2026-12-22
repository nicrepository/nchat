/**
 * Fit-to-screen image renderer for the unified AttachmentViewerShell
 * (issue #1202, epic #806).
 *
 * Measures the available content box via ResizeObserver and applies the exact
 * scale returned by computeImageFitLayout so horizontal, vertical, square,
 * large, and small images always open completely visible with preserved aspect
 * ratio, no cropping, and no automatic upscaling above 100%.
 */

import { type ReactNode, useEffect, useRef, useState } from "react";

import { computeImageFitLayout, type Dimensions } from "./imageFitLayout";
import "./ImageRenderer.css";

interface ImageRendererProps {
  src: string;
  alt: string;
  overlay?: ReactNode;
  onDecodeError?: () => void;
}

function sameDimensions(a: Dimensions | null, b: Dimensions | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.width === b.width && a.height === b.height;
}

function measureContentBox(element: HTMLElement): Dimensions | null {
  const style = getComputedStyle(element);
  const horizontalPadding =
    (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
  const verticalPadding =
    (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
  const width = element.clientWidth - horizontalPadding;
  const height = element.clientHeight - verticalPadding;
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function readNaturalDimensions(img: HTMLImageElement | null): Dimensions | null {
  if (!img || img.naturalWidth <= 0 || img.naturalHeight <= 0) return null;
  return { width: img.naturalWidth, height: img.naturalHeight };
}

export default function ImageRenderer({ src, alt, overlay, onDecodeError }: ImageRendererProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [viewportSize, setViewportSize] = useState<Dimensions | null>(null);
  const [naturalSize, setNaturalSize] = useState<Dimensions | null>(null);

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;

    const commitSize = (next: Dimensions | null) => {
      setViewportSize((current) => (sameDimensions(current, next) ? current : next));
    };

    commitSize(measureContentBox(element));

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const { width, height } = entry.contentRect;
      // contentRect already excludes padding, so do not subtract it again.
      commitSize(width > 0 && height > 0 ? { width, height } : null);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const img = imgRef.current;
    if (!img?.complete) return;
    const next = readNaturalDimensions(img);
    setNaturalSize((current) => (sameDimensions(current, next) ? current : next));
  }, [src]);

  function handleLoad() {
    const next = readNaturalDimensions(imgRef.current);
    setNaturalSize((current) => (sameDimensions(current, next) ? current : next));
  }

  const layout =
    viewportSize && naturalSize ? computeImageFitLayout(viewportSize, naturalSize) : null;

  return (
    <div
      ref={viewportRef}
      className="image-renderer"
      data-testid="attachment-image-renderer"
      data-fit-mode="fit"
      data-fit-scale={layout ? String(Number(layout.scale.toFixed(4))) : undefined}
    >
      <img
        ref={imgRef}
        className="image-renderer__img attachment-lightbox__img"
        src={src}
        alt={alt}
        draggable={false}
        style={layout ? { width: `${layout.width}px`, height: `${layout.height}px` } : undefined}
        onLoad={handleLoad}
        onError={onDecodeError}
      />
      {overlay}
    </div>
  );
}
