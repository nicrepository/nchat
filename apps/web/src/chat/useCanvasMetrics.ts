import { useEffect, useState } from "react";

export interface CanvasMetrics {
  contentWidth: number;
  viewportHeight: number;
  paddingTop: number;
  /** The margin around a page: `paddingTop` without the room the search takes. */
  margin: number;
}

const EMPTY_METRICS: CanvasMetrics = {
  contentWidth: 0,
  viewportHeight: 0,
  paddingTop: 0,
  margin: 0,
};

function readCanvasMetrics(canvas: HTMLDivElement): CanvasMetrics {
  const style = getComputedStyle(canvas);
  const paddingLeft = Number.parseFloat(style.paddingLeft) || 0;
  const paddingRight = Number.parseFloat(style.paddingRight) || 0;
  const paddingTop = Number.parseFloat(style.paddingTop) || 0;
  return {
    contentWidth: Math.max(0, canvas.clientWidth - paddingLeft - paddingRight),
    viewportHeight: Math.max(0, canvas.clientHeight),
    paddingTop,
    margin: Number.parseFloat(style.scrollPaddingTop) || 0,
  };
}

/** The room the pages have, kept up to date with the size of their canvas. */
export function useCanvasMetrics(canvas: HTMLDivElement | null): CanvasMetrics {
  const [metrics, setMetrics] = useState<CanvasMetrics>(EMPTY_METRICS);
  useEffect(() => {
    if (!canvas) return;
    let last = EMPTY_METRICS;
    const update = () => {
      const next = readCanvasMetrics(canvas);
      const isSame =
        last.contentWidth === next.contentWidth &&
        last.viewportHeight === next.viewportHeight &&
        last.paddingTop === next.paddingTop;
      if (isSame) return;
      // Room opened above the pages does not move the one being read.
      const opened = next.paddingTop - last.paddingTop;
      if (canvas.scrollTop > 0) canvas.scrollBy?.({ top: opened, behavior: "instant" });
      last = next;
      setMetrics(next);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [canvas]);
  return metrics;
}
