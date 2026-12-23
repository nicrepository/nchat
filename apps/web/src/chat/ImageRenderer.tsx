/**
 * Fit-to-screen image renderer with bounded zoom, conditional pan, and fit
 * reset for the unified AttachmentViewerShell (issues #1202, #1203, #806).
 *
 * Measures the available content box via ResizeObserver and applies the exact
 * scale returned by computeImageFitLayout so horizontal, vertical, square,
 * large, and small images always open completely visible with preserved aspect
 * ratio, no cropping, and no automatic upscaling above 100%. Pan is enabled
 * strictly when the zoomed image overflows the viewport.
 */

import { type ReactNode, useEffect, useRef, useState } from "react";

import { computeImageFitLayout, formatFitPercentage, type Dimensions } from "./imageFitLayout";
import { MAX_IMAGE_ZOOM, MIN_IMAGE_ZOOM } from "./imageZoomPan";
import { useImageZoomPan } from "./useImageZoomPan";
import "./ImageRenderer.css";

interface ImageRendererProps {
  src: string;
  alt: string;
  resetKey?: string;
  overlay?: ReactNode;
  onDecodeError?: () => void;
  onSwipe?: (step: -1 | 1) => void;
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

function ImageZoomControls({
  zoom,
  effectiveScale,
  isZoomed,
  onZoomIn,
  onZoomOut,
  onReset,
}: {
  zoom: number;
  effectiveScale: number;
  isZoomed: boolean;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onReset: () => void;
}) {
  return (
    <div
      className="image-renderer__controls"
      role="toolbar"
      aria-label="Controles de zoom da imagem"
    >
      <button
        type="button"
        className="image-renderer__control-button"
        aria-label="Reduzir zoom"
        title="Reduzir zoom (-)"
        disabled={zoom <= MIN_IMAGE_ZOOM}
        onClick={onZoomOut}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          remove
        </span>
      </button>
      <span className="image-renderer__zoom-level" data-testid="image-renderer-zoom-level">
        {formatFitPercentage(effectiveScale)}
      </span>
      <button
        type="button"
        className="image-renderer__control-button"
        aria-label="Aumentar zoom"
        title="Aumentar zoom (+)"
        disabled={zoom >= MAX_IMAGE_ZOOM}
        onClick={onZoomIn}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          add
        </span>
      </button>
      {isZoomed && (
        <>
          <span className="image-renderer__controls-divider" aria-hidden="true" />
          <button
            type="button"
            className="image-renderer__reset-button"
            aria-label="Ajustar à tela"
            title="Ajustar à tela (0)"
            onClick={onReset}
          >
            Ajustar à tela
          </button>
        </>
      )}
    </div>
  );
}

export default function ImageRenderer({
  src,
  alt,
  resetKey,
  overlay,
  onDecodeError,
  onSwipe,
}: ImageRendererProps) {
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
  const zoomPan = useImageZoomPan({ viewportSize, fitLayout: layout, resetKey, onSwipe });

  const imgStyle = {
    ...(layout ? { width: `${layout.width}px`, height: `${layout.height}px` } : {}),
    ...(zoomPan.isZoomed
      ? {
          transform: `translate3d(${zoomPan.pan.x}px, ${zoomPan.pan.y}px, 0) scale(${zoomPan.zoom})`,
        }
      : {}),
  };

  return (
    <div
      ref={viewportRef}
      className="image-renderer"
      data-testid="attachment-image-renderer"
      data-fit-mode={zoomPan.isZoomed ? "zoomed" : "fit"}
      data-fit-scale={layout ? String(Number(layout.scale.toFixed(4))) : undefined}
      data-zoom={String(Number(zoomPan.zoom.toFixed(4)))}
      data-can-pan={String(zoomPan.canPan)}
      data-dragging={String(zoomPan.isDragging)}
      data-pan-x={String(Math.round(zoomPan.pan.x))}
      data-pan-y={String(Math.round(zoomPan.pan.y))}
      {...zoomPan.handlers}
    >
      <img
        ref={imgRef}
        className="image-renderer__img attachment-lightbox__img"
        src={src}
        alt={alt}
        draggable={false}
        style={Object.keys(imgStyle).length > 0 ? imgStyle : undefined}
        onLoad={handleLoad}
        onError={onDecodeError}
      />
      {overlay}
      <ImageZoomControls
        zoom={zoomPan.zoom}
        effectiveScale={zoomPan.effectiveScale}
        isZoomed={zoomPan.isZoomed}
        onZoomIn={zoomPan.zoomIn}
        onZoomOut={zoomPan.zoomOut}
        onReset={zoomPan.resetZoom}
      />
    </div>
  );
}
