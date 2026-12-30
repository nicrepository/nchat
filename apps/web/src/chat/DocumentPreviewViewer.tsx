import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { shouldIgnoreShortcutTarget } from "../commands/shortcutManager";
import AttachmentViewerShell from "./AttachmentViewerShell";
import { DocumentFindBar } from "./DocumentFindBar";
import { DocumentViewerRail } from "./DocumentViewerRail";
import { PdfPreviewPages } from "./PdfPreviewPages";
import { normalizeAttachmentMime } from "./attachmentKinds";
import type { AttachmentViewerContextMeta } from "./attachmentViewerMeta";
import type { ChannelAttachment } from "./chatTypes";
import { matchPosition, type DocumentTextMatch } from "./documentText";
import {
  capturePdfScrollAnchor,
  clampDocumentZoom,
  resolveEffectiveDocumentZoom,
  restorePdfScrollTop,
  stepDocumentZoomIn,
  stepDocumentZoomOut,
  type DocumentZoomState,
  type PdfScrollAnchor,
} from "./documentZoom";
import {
  fetchDocumentPreviewManifest,
  fetchDocumentPreviewPage,
  fetchDocumentPreviewSheet,
  type DocumentPreviewManifest,
  type DocumentPreviewSheet,
} from "./filesApi";
import {
  MAX_PDF_PREVIEW_PAGES,
  buildPdfPageLayout,
  computePdfPageHeight,
  computePdfPageWidth,
  computePdfRenderWindow,
  findDominantPdfPage,
  parsePdfPageDimensions,
  scrollToReveal,
  type PdfPageDimension,
} from "./pdfPageLayout";
import { useDocumentFind, useDocumentText } from "./useDocumentFind";
import "./DocumentPreviewViewer.css";

interface Props {
  attachment: ChannelAttachment;
  context?: AttachmentViewerContextMeta;
  onClose: () => void;
}

interface CanvasMetrics {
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
const EMPTY_DIMENSION_MAP: ReadonlyMap<number, PdfPageDimension> = new Map();
const INITIAL_ZOOM_STATE: DocumentZoomState = { mode: "fit-width", customZoom: 1 };

function useDocumentZoomShortcuts(
  onZoomIn: () => void,
  onZoomOut: () => void,
  onReset: () => void,
) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        shouldIgnoreShortcutTarget(event.target)
      ) {
        return;
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        onZoomIn();
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        onZoomOut();
      } else if (event.key === "0") {
        event.preventDefault();
        onReset();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onReset, onZoomIn, onZoomOut]);
}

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

function useCanvasMetrics(canvas: HTMLDivElement | null): CanvasMetrics {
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

export default function DocumentPreviewViewer({ attachment, context, onClose }: Props) {
  const isPdf = normalizeAttachmentMime(attachment.contentType) === "application/pdf";
  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const handleCanvasRef = useCallback((el: HTMLDivElement | null) => {
    canvasRef.current = el;
    setCanvas(el);
  }, []);
  const [zoomState, setZoomState] = useState<DocumentZoomState>(INITIAL_ZOOM_STATE);
  const [scrollTop, setScrollTop] = useState(0);
  const [measuredState, setMeasuredState] = useState<{
    attachmentId: string;
    map: ReadonlyMap<number, PdfPageDimension>;
  }>(() => ({ attachmentId: attachment.id, map: new Map() }));
  const pendingZoomAnchor = useRef<PdfScrollAnchor | null>(null);
  const pendingScrollDelta = useRef(0);
  const { manifest, page, setPage, pageUrl, sheet, ready, failed, retryLoad } = useDocumentPreview(
    attachment,
    isPdf,
  );

  const metrics = useCanvasMetrics(canvas);
  const manifestDimensions = useMemo(() => {
    if (!isPdf || !manifest) return new Map<number, PdfPageDimension>();
    return parsePdfPageDimensions(manifest.pages, manifest.pageCount) ?? new Map();
  }, [isPdf, manifest]);

  const measuredDimensions =
    measuredState.attachmentId === attachment.id ? measuredState.map : EMPTY_DIMENSION_MAP;

  const dimensions = useMemo(() => {
    if (measuredDimensions.size === 0) return manifestDimensions;
    const merged = new Map(manifestDimensions);
    for (const [pageNumber, dim] of measuredDimensions) {
      if (!merged.has(pageNumber)) merged.set(pageNumber, dim);
    }
    return merged;
  }, [manifestDimensions, measuredDimensions]);

  const effectiveViewport =
    metrics.viewportHeight > 0 ? metrics.viewportHeight : (canvas?.clientHeight ?? 0);
  const dominantDimension = dimensions.get(page);
  const effectiveZoom = isPdf
    ? resolveEffectiveDocumentZoom(
        zoomState,
        metrics.contentWidth,
        effectiveViewport,
        metrics.margin,
        dominantDimension,
      )
    : zoomState.customZoom;
  const pageWidth = computePdfPageWidth(metrics.contentWidth, effectiveZoom);
  const layout = useMemo(
    () => buildPdfPageLayout(isPdf && manifest ? manifest.pageCount : 0, pageWidth, dimensions),
    [isPdf, manifest, pageWidth, dimensions],
  );
  const renderWindow = useMemo(
    () => computePdfRenderWindow(scrollTop, effectiveViewport, metrics.paddingTop, layout),
    [scrollTop, effectiveViewport, metrics.paddingTop, layout],
  );

  const captureZoomAnchor = useCallback(
    (forcePageTop = false) => {
      if (!isPdf || !canvasRef.current) return;
      if (forcePageTop) {
        pendingZoomAnchor.current = { page, pageProgress: 0 };
        return;
      }
      pendingZoomAnchor.current = capturePdfScrollAnchor(
        canvasRef.current.scrollTop,
        metrics.paddingTop,
        layout,
        page,
      );
    },
    [isPdf, layout, metrics.paddingTop, page],
  );

  const handleZoomIn = useCallback(() => {
    captureZoomAnchor();
    setZoomState((current) => {
      const base = isPdf ? effectiveZoom : current.customZoom;
      return { mode: "custom", customZoom: stepDocumentZoomIn(base) };
    });
  }, [captureZoomAnchor, effectiveZoom, isPdf]);

  const handleZoomOut = useCallback(() => {
    captureZoomAnchor();
    setZoomState((current) => {
      const base = isPdf ? effectiveZoom : current.customZoom;
      return { mode: "custom", customZoom: stepDocumentZoomOut(base) };
    });
  }, [captureZoomAnchor, effectiveZoom, isPdf]);

  const handleSelectFitWidth = useCallback(() => {
    captureZoomAnchor();
    setZoomState({ mode: "fit-width", customZoom: 1 });
  }, [captureZoomAnchor]);

  const handleSelectFitPage = useCallback(() => {
    captureZoomAnchor(true);
    setZoomState({ mode: "fit-page", customZoom: 1 });
  }, [captureZoomAnchor]);

  const handleSelectZoomPreset = useCallback(
    (next: number) => {
      captureZoomAnchor();
      setZoomState({ mode: "custom", customZoom: clampDocumentZoom(next) });
    },
    [captureZoomAnchor],
  );

  useDocumentZoomShortcuts(handleZoomIn, handleZoomOut, handleSelectFitWidth);

  function setToolbarZoom(next: number) {
    setZoomState({ mode: "custom", customZoom: next });
  }

  useLayoutEffect(() => {
    const el = canvasRef.current;
    const anchor = pendingZoomAnchor.current;
    if (!el || !anchor) return;
    const nextTop = restorePdfScrollTop(anchor, metrics.paddingTop, effectiveViewport, layout);
    el.scrollTop = nextTop;
    el.scrollTo?.({ top: nextTop });
    pendingZoomAnchor.current = null;
  }, [effectiveViewport, layout, metrics.paddingTop]);

  useLayoutEffect(() => {
    const el = canvasRef.current;
    if (!el || pendingScrollDelta.current === 0) return;
    const delta = pendingScrollDelta.current;
    pendingScrollDelta.current = 0;
    el.scrollTop = Math.max(0, el.scrollTop + delta);
  }, [layout]);

  const handleMeasurePage = useCallback(
    (pageNumber: number, dimension: PdfPageDimension) => {
      if (manifestDimensions.has(pageNumber)) return;
      const prev = measuredDimensions.get(pageNumber);
      if (prev && prev.width === dimension.width && prev.height === dimension.height) return;
      const oldHeight = computePdfPageHeight(pageWidth, prev);
      const newHeight = computePdfPageHeight(pageWidth, dimension);
      const pageTop = metrics.paddingTop + (layout.offsets[pageNumber - 1] ?? 0);
      if (canvas && newHeight !== oldHeight && pageTop + oldHeight <= canvas.scrollTop) {
        pendingScrollDelta.current += newHeight - oldHeight;
      }
      setMeasuredState((current) => {
        const base = current.attachmentId === attachment.id ? current.map : new Map();
        const next = new Map(base);
        next.set(pageNumber, dimension);
        return { attachmentId: attachment.id, map: next };
      });
    },
    [
      attachment.id,
      canvas,
      layout.offsets,
      manifestDimensions,
      measuredDimensions,
      metrics.paddingTop,
      pageWidth,
    ],
  );

  function goToPage(next: number) {
    setPage(next);
    if (!canvas || !isPdf) return;
    const targetTop = next <= 1 ? 0 : metrics.paddingTop + (layout.offsets[next - 1] ?? 0);
    canvas.scrollTo?.({ top: targetTop });
    setScrollTop(targetTop);
  }

  const documentText = useDocumentText(attachment.id, isPdf && manifest?.textLayer === true);

  function revealMatch(match: DocumentTextMatch) {
    if (!canvas || !documentText.text) return;
    const { left, top } = matchPosition(documentText.text, match);
    const index = match.page - 1;
    const targetTop =
      metrics.paddingTop + layout.offsets[index] + (layout.heights[index] * top) / 100;
    canvas.scrollTo?.({
      top: scrollToReveal(canvas.scrollTop, effectiveViewport, targetTop),
      left: scrollToReveal(canvas.scrollLeft, canvas.clientWidth, (layout.pageWidth * left) / 100),
    });
  }

  const { find, inputRef } = useDocumentFind(documentText.text, page, isPdf && ready, revealMatch);

  function handlePagesKeyDown(event: ReactKeyboardEvent) {
    if (event.key !== "Escape" || !find.open) return;
    // The viewer closes on the same key: the search goes first.
    event.preventDefault();
    event.stopPropagation();
    find.close();
  }

  return (
    <AttachmentViewerShell
      titleId={`document-preview-title-${attachment.id}`}
      title={attachment.filename}
      closeLabel="Fechar visualização"
      attachment={attachment}
      context={context}
      onClose={onClose}
      toolbar={
        isPdf && manifest ? undefined : (
          <DocumentToolbar
            manifest={manifest}
            page={page}
            onPage={goToPage}
            zoom={zoomState.customZoom}
            setZoom={setToolbarZoom}
          />
        )
      }
      loading={!failed && !ready}
      loadingLabel="Carregando documento…"
      error={failed ? "Não foi possível carregar a pré-visualização." : null}
      onRetry={retryLoad}
    >
      {isPdf && manifest ? (
        <div className="document-preview__pdf-shell" onKeyDown={handlePagesKeyDown}>
          {find.open && (
            <DocumentFindBar
              find={find}
              inputRef={inputRef}
              text={documentText.text}
              status={documentText.status}
              onRetry={documentText.retry}
            />
          )}
          <DocumentViewerRail
            page={page}
            pageCount={manifest.pageCount}
            effectiveZoom={effectiveZoom}
            zoomMode={zoomState.mode}
            onGoToPage={goToPage}
            onZoomIn={handleZoomIn}
            onZoomOut={handleZoomOut}
            onSelectFitWidth={handleSelectFitWidth}
            onSelectFitPage={handleSelectFitPage}
            onSelectZoomPreset={handleSelectZoomPreset}
            searching={find.open}
            onSearch={find.show}
          />
          <div
            className="document-preview__canvas document-preview__pdf"
            ref={handleCanvasRef}
            role="region"
            aria-label="Páginas do PDF"
            tabIndex={0}
            onScroll={(event) => {
              const el = event.currentTarget;
              const viewHeight =
                metrics.viewportHeight > 0 ? metrics.viewportHeight : el.clientHeight;
              setScrollTop(el.scrollTop);
              setPage((current) =>
                findDominantPdfPage(el.scrollTop, viewHeight, metrics.paddingTop, layout, current),
              );
            }}
          >
            {canvas && (
              <PdfPreviewPages
                attachmentId={manifest.attachmentId}
                canvas={canvas}
                layout={layout}
                window={renderWindow}
                onMeasurePage={handleMeasurePage}
                text={documentText.text}
                matches={find.matches}
                currentMatch={find.matches[find.position]}
              />
            )}
          </div>
        </div>
      ) : (
        <div className="document-preview__canvas">
          {pageUrl && (
            <img
              src={pageUrl}
              alt={manifest?.labels[page - 1] ?? `Página ${page}`}
              style={{ width: `${zoomState.customZoom * 100}%` }}
            />
          )}
          {sheet && <DocumentSheet sheet={sheet} zoom={zoomState.customZoom} />}
        </div>
      )}
    </AttachmentViewerShell>
  );
}

function isValidPdfPreview(manifest: DocumentPreviewManifest, id: string) {
  if (
    manifest.attachmentId !== id ||
    manifest.kind !== "pages" ||
    !Number.isInteger(manifest.pageCount) ||
    manifest.pageCount <= 0 ||
    manifest.pageCount > MAX_PDF_PREVIEW_PAGES
  ) {
    return false;
  }
  return parsePdfPageDimensions(manifest.pages, manifest.pageCount) !== null;
}

function useDocumentPreview(attachment: ChannelAttachment, isPdf: boolean) {
  const [manifest, setManifest] = useState<DocumentPreviewManifest | null>(null);
  const [page, setPage] = useState(1);
  const [loadedPage, setLoadedPage] = useState<{ page: number; url: string } | null>(null);
  const [loadedSheet, setLoadedSheet] = useState<{
    page: number;
    sheet: DocumentPreviewSheet;
  } | null>(null);
  const [failed, setFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void fetchDocumentPreviewManifest(attachment.id, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        if (isPdf && !isValidPdfPreview(loaded, attachment.id)) {
          setFailed(true);
          return;
        }
        setManifest(loaded);
        setFailed(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [attachment.id, isPdf, reloadTick]);

  const isSheet = manifest?.kind === "sheets";

  useEffect(() => {
    if (!manifest || isSheet || isPdf) return;
    const controller = new AbortController();
    let url: string | null = null;
    void fetchDocumentPreviewPage(attachment.id, page, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setLoadedPage({ page, url });
        setFailed(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [attachment.id, manifest, isSheet, isPdf, page, reloadTick]);

  useEffect(() => {
    if (!manifest || !isSheet) return;
    const controller = new AbortController();
    void fetchDocumentPreviewSheet(attachment.id, page, controller.signal)
      .then((sheetData) => {
        if (controller.signal.aborted) return;
        setLoadedSheet({ page, sheet: sheetData });
        setFailed(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [attachment.id, manifest, isSheet, page, reloadTick]);

  const pageUrl = !isSheet && loadedPage?.page === page ? loadedPage.url : null;
  const sheet = isSheet && loadedSheet?.page === page ? loadedSheet.sheet : null;
  const ready = Boolean(isPdf ? manifest : pageUrl || sheet);

  function retryLoad() {
    setFailed(false);
    setReloadTick((value) => value + 1);
  }

  return { manifest, page, setPage, pageUrl, sheet, ready, failed, retryLoad };
}

interface ToolbarProps {
  manifest: DocumentPreviewManifest | null;
  page: number;
  onPage: (page: number) => void;
  zoom: number;
  setZoom: (zoom: number) => void;
}

function DocumentToolbar({ manifest, page, onPage, zoom, setZoom }: ToolbarProps) {
  const isSheet = manifest?.kind === "sheets";
  return (
    <>
      {!isSheet && (
        <>
          <button
            type="button"
            className="attachment-viewer__icon-button"
            aria-label="Página anterior"
            disabled={page <= 1}
            onClick={() => onPage(page - 1)}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              chevron_left
            </span>
          </button>
          <span className="document-preview__position">
            {manifest ? `Página ${page} de ${manifest.pageCount}` : "Carregando…"}
          </span>
          <button
            type="button"
            className="attachment-viewer__icon-button"
            aria-label="Próxima página"
            disabled={!manifest || page >= manifest.pageCount}
            onClick={() => onPage(page + 1)}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              chevron_right
            </span>
          </button>
        </>
      )}
      {isSheet && <span>Planilha</span>}
      <button
        type="button"
        className="attachment-viewer__icon-button"
        aria-label="Reduzir zoom"
        disabled={zoom <= 0.5}
        onClick={() => setZoom(zoom - 0.25)}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          zoom_out
        </span>
      </button>
      <span>{Math.round(zoom * 100)}%</span>
      <button
        type="button"
        className="attachment-viewer__icon-button"
        aria-label="Aumentar zoom"
        disabled={zoom >= 2}
        onClick={() => setZoom(zoom + 0.25)}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          zoom_in
        </span>
      </button>
    </>
  );
}

function DocumentSheet({ sheet, zoom }: { sheet: DocumentPreviewSheet; zoom: number }) {
  return (
    <div className="document-preview__sheet" style={{ zoom }}>
      {(sheet.truncatedRows || sheet.truncatedColumns) && (
        <p className="document-preview__sheet-note" role="status">
          Mostrando {sheet.totalRowsRead} {sheet.truncatedRows ? "das primeiras" : ""} linhas
          {sheet.truncatedColumns ? ` e as primeiras ${sheet.columns.length} colunas` : ""}.
        </p>
      )}
      <table className="document-preview__sheet-table">
        <thead>
          <tr>
            {sheet.columns.map((column) => (
              <th key={column} scope="col">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sheet.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, cellIndex) => (
                <td key={cellIndex}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
