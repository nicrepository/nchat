import {
  type UIEvent as ReactUIEvent,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  capturePdfScrollAnchor,
  clampDocumentZoom,
  resolveEffectiveDocumentZoom,
  restorePdfScrollTop,
  stepDocumentZoomIn,
  stepDocumentZoomOut,
  type DocumentZoomMode,
  type DocumentZoomState,
  type PdfScrollAnchor,
} from "./documentZoom";
import type { DocumentPreviewManifest } from "./filesApi";
import {
  buildPdfPageLayout,
  computePdfPageHeight,
  computePdfPageWidth,
  computePdfRenderWindow,
  findDominantPdfPage,
  parsePdfPageDimensions,
  scrollToReveal,
  scrollTopForPage,
  type PdfPageDimension,
} from "./pdfPageLayout";
import { useCanvasMetrics } from "./useCanvasMetrics";

const FIT_WIDTH: DocumentZoomState = { mode: "fit-width", customZoom: 1 };
const FIT_PAGE: DocumentZoomState = { mode: "fit-page", customZoom: 1 };

/** Page sizes: what the server declared, completed by what an older preview shows. */
function usePageDimensions(manifest: DocumentPreviewManifest) {
  const declared = useMemo<ReadonlyMap<number, PdfPageDimension>>(
    () => parsePdfPageDimensions(manifest.pages, manifest.pageCount) ?? new Map(),
    [manifest],
  );
  const [measured, setMeasured] = useState<ReadonlyMap<number, PdfPageDimension>>(new Map());
  const dimensions = useMemo(() => new Map([...measured, ...declared]), [measured, declared]);
  return { declared, dimensions, setMeasured };
}

/**
 * The continuous reading of a document's pages: where each one is, which ones are
 * drawn, the zoom, and the scroll position that survives a change of any of them.
 */
export function useDocumentPages(manifest: DocumentPreviewManifest, initialZoom: DocumentZoomMode) {
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  const attachCanvas = useCallback((el: HTMLDivElement | null) => {
    canvasRef.current = el;
    setCanvas(el);
  }, []);
  const [page, setPage] = useState(1);
  const [scrollTop, setScrollTop] = useState(0);
  const [zoomState, setZoomState] = useState<DocumentZoomState>({
    mode: initialZoom,
    customZoom: 1,
  });
  const pendingAnchor = useRef<PdfScrollAnchor | null>(null);
  const pendingScrollDelta = useRef(0);

  const metrics = useCanvasMetrics(canvas);
  const { paddingTop, margin } = metrics;
  const viewport = metrics.viewportHeight || (canvas?.clientHeight ?? 0);
  const { declared, dimensions, setMeasured } = usePageDimensions(manifest);
  const effectiveZoom = resolveEffectiveDocumentZoom(
    zoomState,
    metrics.contentWidth,
    viewport,
    margin,
    dimensions.get(page),
  );
  const pageWidth = computePdfPageWidth(metrics.contentWidth, effectiveZoom);
  const layout = useMemo(
    () => buildPdfPageLayout(manifest.pageCount, pageWidth, dimensions),
    [manifest.pageCount, pageWidth, dimensions],
  );
  const renderWindow = useMemo(
    () => computePdfRenderWindow(scrollTop, viewport, paddingTop, layout),
    [scrollTop, viewport, paddingTop, layout],
  );

  const changeZoom = useCallback(
    (next: DocumentZoomState) => {
      const el = canvasRef.current;
      if (el) {
        // A whole page is shown from its top; any other zoom keeps the line being read.
        pendingAnchor.current =
          next.mode === "fit-page"
            ? { page, pageProgress: 0 }
            : capturePdfScrollAnchor(el.scrollTop, paddingTop, layout, page);
      }
      setZoomState(next);
    },
    [layout, paddingTop, page],
  );
  const zoom = useMemo(() => {
    const custom = (value: number) => changeZoom({ mode: "custom", customZoom: value });
    return {
      in: () => custom(stepDocumentZoomIn(effectiveZoom)),
      out: () => custom(stepDocumentZoomOut(effectiveZoom)),
      fitWidth: () => changeZoom(FIT_WIDTH),
      fitPage: () => changeZoom(FIT_PAGE),
      preset: (value: number) => custom(clampDocumentZoom(value)),
    };
  }, [changeZoom, effectiveZoom]);

  useLayoutEffect(() => {
    const el = canvasRef.current;
    const anchor = pendingAnchor.current;
    if (!el || !anchor) return;
    const nextTop =
      zoomState.mode === "fit-page"
        ? scrollTopForPage(anchor.page, layout, { height: viewport, paddingTop, margin })
        : restorePdfScrollTop(anchor, paddingTop, viewport, layout);
    el.scrollTop = nextTop;
    el.scrollTo?.({ top: nextTop });
    pendingAnchor.current = null;
  }, [viewport, layout, paddingTop, margin, zoomState.mode]);

  useLayoutEffect(() => {
    const el = canvasRef.current;
    if (!el || pendingScrollDelta.current === 0) return;
    const delta = pendingScrollDelta.current;
    pendingScrollDelta.current = 0;
    el.scrollTop = Math.max(0, el.scrollTop + delta);
  }, [layout]);

  const measurePage = useCallback(
    (pageNumber: number, dimension: PdfPageDimension) => {
      if (declared.has(pageNumber)) return;
      const previous = dimensions.get(pageNumber);
      if (previous?.width === dimension.width && previous.height === dimension.height) return;
      const oldHeight = computePdfPageHeight(pageWidth, previous);
      const newHeight = computePdfPageHeight(pageWidth, dimension);
      const pageBottom = paddingTop + (layout.offsets[pageNumber - 1] ?? 0) + oldHeight;
      if (canvasRef.current && pageBottom <= canvasRef.current.scrollTop) {
        pendingScrollDelta.current += newHeight - oldHeight;
      }
      setMeasured((current) => new Map(current).set(pageNumber, dimension));
    },
    [declared, dimensions, layout.offsets, pageWidth, paddingTop, setMeasured],
  );

  function goToPage(next: number) {
    setPage(next);
    if (!canvas) return;
    const top = scrollTopForPage(next, layout, { height: viewport, paddingTop, margin });
    canvas.scrollTo?.({ top });
    setScrollTop(top);
  }

  /** Brings a point of a page, in percentages of it, into view. */
  function reveal(pageNumber: number, point: { left: number; top: number }) {
    if (!canvas) return;
    const index = pageNumber - 1;
    const top = paddingTop + layout.offsets[index] + (layout.heights[index] * point.top) / 100;
    const left = (layout.pageWidth * point.left) / 100;
    canvas.scrollTo?.({
      top: scrollToReveal(canvas.scrollTop, viewport, top),
      left: scrollToReveal(canvas.scrollLeft, canvas.clientWidth, left),
    });
  }

  function handleScroll(event: ReactUIEvent<HTMLDivElement>) {
    const el = event.currentTarget;
    const height = metrics.viewportHeight || el.clientHeight;
    setScrollTop(el.scrollTop);
    setPage((current) => findDominantPdfPage(el.scrollTop, height, paddingTop, layout, current));
  }

  return {
    canvas,
    attachCanvas,
    page,
    goToPage,
    reveal,
    handleScroll,
    layout,
    renderWindow,
    measurePage,
    zoom,
    zoomMode: zoomState.mode,
    effectiveZoom,
  };
}
