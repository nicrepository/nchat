import { useEffect, useState } from "react";

import AttachmentViewerShell from "./AttachmentViewerShell";
import type { ChannelAttachment } from "./chatTypes";
import {
  fetchAttachmentContent,
  fetchDocumentPreviewManifest,
  fetchDocumentPreviewPage,
  fetchDocumentPreviewSheet,
  type DocumentPreviewManifest,
  type DocumentPreviewSheet,
} from "./filesApi";
import "./DocumentPreviewViewer.css";

interface Props {
  attachment: ChannelAttachment;
  onClose: () => void;
}

export default function DocumentPreviewViewer({ attachment, onClose }: Props) {
  const [manifest, setManifest] = useState<DocumentPreviewManifest | null>(null);
  const [page, setPage] = useState(1);
  const [loadedPage, setLoadedPage] = useState<{ page: number; url: string } | null>(null);
  const [loadedSheet, setLoadedSheet] = useState<{
    page: number;
    sheet: DocumentPreviewSheet;
  } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [failed, setFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [downloadState, setDownloadState] = useState<"idle" | "loading" | "failed">("idle");

  useEffect(() => {
    const controller = new AbortController();
    void fetchDocumentPreviewManifest(attachment.id, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setManifest(loaded);
        setFailed(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [attachment.id, reloadTick]);

  const isSheet = manifest?.kind === "sheets";

  useEffect(() => {
    if (!manifest || isSheet) return;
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
  }, [attachment.id, manifest, isSheet, page, reloadTick]);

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
  const isLoading = !failed && (manifest === null || (!isSheet && !pageUrl) || (isSheet && !sheet));

  async function download() {
    if (downloadState === "loading") return;
    setDownloadState("loading");
    try {
      const blob = await fetchAttachmentContent(attachment.id);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = attachment.filename || "arquivo";
      anchor.click();
      URL.revokeObjectURL(url);
      setDownloadState("idle");
    } catch {
      setDownloadState("failed");
    }
  }

  function retryLoad() {
    setFailed(false);
    setReloadTick((value) => value + 1);
  }

  const actions = (
    <button
      type="button"
      className="document-preview__action-button"
      aria-label={`Baixar ${attachment.filename}`}
      disabled={downloadState === "loading"}
      onClick={() => void download()}
    >
      <span className="material-symbols-outlined" aria-hidden="true">
        download
      </span>
      {downloadState === "loading" ? "Baixando…" : "Baixar"}
    </button>
  );

  const toolbar = (
    <>
      {!isSheet && (
        <>
          <button
            type="button"
            className="attachment-viewer__icon-button"
            aria-label="Página anterior"
            disabled={page <= 1}
            onClick={() => setPage((value) => value - 1)}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              chevron_left
            </span>
          </button>
          <span>{manifest ? `Página ${page} de ${manifest.pageCount}` : "Carregando…"}</span>
          <button
            type="button"
            className="attachment-viewer__icon-button"
            aria-label="Próxima página"
            disabled={!manifest || page >= manifest.pageCount}
            onClick={() => setPage((value) => value + 1)}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              chevron_right
            </span>
          </button>
        </>
      )}
      {isSheet && <span>{manifest ? "Planilha" : "Carregando…"}</span>}
      <button
        type="button"
        className="attachment-viewer__icon-button"
        aria-label="Reduzir zoom"
        disabled={zoom <= 0.5}
        onClick={() => setZoom((value) => value - 0.25)}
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
        onClick={() => setZoom((value) => value + 0.25)}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          zoom_in
        </span>
      </button>
    </>
  );

  return (
    <AttachmentViewerShell
      titleId={`document-preview-title-${attachment.id}`}
      title={attachment.filename}
      closeLabel="Fechar visualização"
      onClose={onClose}
      actions={actions}
      alert={
        downloadState === "failed" ? (
          <p className="document-preview__download-error" role="alert">
            Não foi possível baixar o arquivo.
          </p>
        ) : undefined
      }
      toolbar={toolbar}
      loading={isLoading}
      loadingLabel="Carregando documento…"
      error={failed ? "Não foi possível carregar a pré-visualização." : null}
      onRetry={retryLoad}
    >
      <div className="document-preview__canvas">
        {pageUrl && (
          <img
            src={pageUrl}
            alt={manifest?.labels[page - 1] ?? `Página ${page}`}
            style={{ width: `${zoom * 100}%` }}
          />
        )}
        {sheet && (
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
        )}
      </div>
    </AttachmentViewerShell>
  );
}
