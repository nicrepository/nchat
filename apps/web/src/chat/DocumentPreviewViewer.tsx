import { useEffect, useLayoutEffect, useRef, useState } from "react";

import AttachmentViewerShell from "./AttachmentViewerShell";
import { PdfPreviewPages } from "./PdfPreviewPages";
import { normalizeAttachmentMime } from "./attachmentKinds";
import type { AttachmentViewerContextMeta } from "./attachmentViewerMeta";
import type { ChannelAttachment } from "./chatTypes";
import {
  fetchDocumentPreviewManifest,
  fetchDocumentPreviewPage,
  fetchDocumentPreviewSheet,
  type DocumentPreviewManifest,
  type DocumentPreviewSheet,
} from "./filesApi";
import "./DocumentPreviewViewer.css";

interface Props {
  attachment: ChannelAttachment;
  context?: AttachmentViewerContextMeta;
  onClose: () => void;
}

export default function DocumentPreviewViewer({ attachment, context, onClose }: Props) {
  const isPdf = normalizeAttachmentMime(attachment.contentType) === "application/pdf";
  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const readingPosition = useRef(0);
  const { manifest, page, setPage, pageUrl, sheet, ready, failed, retryLoad } = useDocumentPreview(
    attachment,
    isPdf,
  );

  function changeZoom(next: number) {
    if (canvas?.scrollHeight) readingPosition.current = canvas.scrollTop / canvas.scrollHeight;
    setZoom(next);
  }

  useLayoutEffect(() => {
    if (canvas && readingPosition.current > 0) {
      canvas.scrollTo({ top: readingPosition.current * canvas.scrollHeight });
    }
  }, [canvas, zoom]);

  function goToPage(next: number) {
    setPage(next);
    canvas?.children[next - 1].scrollIntoView?.({ block: "start", inline: "nearest" });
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
        <DocumentToolbar
          manifest={manifest}
          page={page}
          onPage={goToPage}
          zoom={zoom}
          setZoom={changeZoom}
        />
      }
      loading={!failed && !ready}
      loadingLabel="Carregando documento…"
      error={failed ? "Não foi possível carregar a pré-visualização." : null}
      onRetry={retryLoad}
    >
      {isPdf && manifest ? (
        <div
          className="document-preview__canvas document-preview__pdf"
          ref={setCanvas}
          role="region"
          aria-label="Páginas do PDF"
          tabIndex={0}
          onScroll={(event) => setPage(visiblePdfPage(event.currentTarget))}
        >
          {canvas && <PdfPreviewPages canvas={canvas} manifest={manifest} zoom={zoom} />}
        </div>
      ) : (
        <div className="document-preview__canvas">
          {pageUrl && (
            <img
              src={pageUrl}
              alt={manifest?.labels[page - 1] ?? `Página ${page}`}
              style={{ width: `${zoom * 100}%` }}
            />
          )}
          {sheet && <DocumentSheet sheet={sheet} zoom={zoom} />}
        </div>
      )}
    </AttachmentViewerShell>
  );
}

// Mirrors file-service's MaxPreviewPDFPages. The count describes the preview only.
const MAX_PDF_PREVIEW_PAGES = 20;

function isValidPdfPreview(manifest: DocumentPreviewManifest, id: string) {
  return (
    manifest.attachmentId === id &&
    manifest.kind === "pages" &&
    Number.isInteger(manifest.pageCount) &&
    manifest.pageCount > 0 &&
    manifest.pageCount <= MAX_PDF_PREVIEW_PAGES
  );
}

function visiblePdfPage(canvas: HTMLElement): number {
  if (canvas.scrollTop <= 0) return 1;
  if (canvas.scrollTop + canvas.clientHeight >= canvas.scrollHeight - 1)
    return canvas.childElementCount;
  const guide = canvas.getBoundingClientRect().top + canvas.clientHeight / 4;
  const index = Array.from(canvas.children).findIndex(
    (page) => page.getBoundingClientRect().bottom > guide,
  );
  return index < 0 ? canvas.childElementCount : index + 1;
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
