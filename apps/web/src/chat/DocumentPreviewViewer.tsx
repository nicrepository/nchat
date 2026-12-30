import { useCallback, useEffect, useState } from "react";

import AttachmentViewerShell from "./AttachmentViewerShell";
import { DocumentPagesReader } from "./DocumentPagesReader";
import { DocumentSheet, DocumentSheetToolbar } from "./DocumentSheetView";
import { resolveAttachmentFormatTone } from "./attachmentCardModel";
import type { AttachmentViewerContextMeta } from "./attachmentViewerMeta";
import type { ChannelAttachment } from "./chatTypes";
import { stepDocumentZoomIn, stepDocumentZoomOut } from "./documentZoom";
import {
  fetchDocumentPreviewManifest,
  fetchDocumentPreviewSheet,
  type DocumentPreviewManifest,
  type DocumentPreviewSheet,
} from "./filesApi";
import { MAX_PDF_PREVIEW_PAGES, parsePdfPageDimensions } from "./pdfPageLayout";
import { useDocumentZoomShortcuts } from "./useDocumentZoomShortcuts";
import "./DocumentPreviewViewer.css";

interface Props {
  attachment: ChannelAttachment;
  context?: AttachmentViewerContextMeta;
  onClose: () => void;
}

/** The renderer is the one the server declared, never one guessed from the file. */
export default function DocumentPreviewViewer({ attachment, context, onClose }: Props) {
  const { manifest, sheet, failed, retryLoad } = useDocumentPreview(attachment.id);
  const [sheetZoom, setSheetZoom] = useState(1);
  const isSheet = manifest?.kind === "sheets";
  const ready = isSheet ? sheet !== null : manifest !== null;

  return (
    <AttachmentViewerShell
      titleId={`document-preview-title-${attachment.id}`}
      title={attachment.filename}
      closeLabel="Fechar visualização"
      attachment={attachment}
      context={context}
      onClose={onClose}
      toolbar={
        isSheet ? <DocumentSheetToolbar zoom={sheetZoom} setZoom={setSheetZoom} /> : undefined
      }
      loading={!failed && !ready}
      loadingLabel="Carregando documento…"
      error={failed ? "Não foi possível carregar a pré-visualização." : null}
      onRetry={retryLoad}
    >
      {manifest?.kind === "pages" && (
        <DocumentPagesReader
          key={manifest.attachmentId}
          manifest={manifest}
          slides={resolveAttachmentFormatTone(attachment) === "presentation"}
        />
      )}
      {sheet && <SheetCanvas sheet={sheet} zoom={sheetZoom} setZoom={setSheetZoom} />}
    </AttachmentViewerShell>
  );
}

interface SheetCanvasProps {
  sheet: DocumentPreviewSheet;
  zoom: number;
  setZoom: (update: (zoom: number) => number) => void;
}

function SheetCanvas({ sheet, zoom, setZoom }: SheetCanvasProps) {
  const zoomIn = useCallback(() => setZoom(stepDocumentZoomIn), [setZoom]);
  const zoomOut = useCallback(() => setZoom(stepDocumentZoomOut), [setZoom]);
  const reset = useCallback(() => setZoom(() => 1), [setZoom]);
  useDocumentZoomShortcuts(zoomIn, zoomOut, reset);
  return (
    <div className="document-preview__canvas">
      <DocumentSheet sheet={sheet} zoom={zoom} />
    </div>
  );
}

function isValidPreview(manifest: DocumentPreviewManifest, attachmentId: string) {
  if (manifest.attachmentId !== attachmentId) return false;
  if (manifest.kind !== "pages") return manifest.kind === "sheets";
  return (
    Number.isInteger(manifest.pageCount) &&
    manifest.pageCount > 0 &&
    manifest.pageCount <= MAX_PDF_PREVIEW_PAGES &&
    parsePdfPageDimensions(manifest.pages, manifest.pageCount) !== null
  );
}

function useDocumentPreview(attachmentId: string) {
  const [loadedManifest, setManifest] = useState<DocumentPreviewManifest | null>(null);
  const [loadedSheet, setSheet] = useState<{
    attachmentId: string;
    sheet: DocumentPreviewSheet;
  } | null>(null);
  const [failed, setFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void fetchDocumentPreviewManifest(attachmentId, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        const valid = isValidPreview(loaded, attachmentId);
        setFailed(!valid);
        if (valid) setManifest(loaded);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [attachmentId, reloadTick]);

  const manifest = loadedManifest?.attachmentId === attachmentId ? loadedManifest : null;
  const isSheet = manifest?.kind === "sheets";

  useEffect(() => {
    if (!isSheet) return;
    const controller = new AbortController();
    void fetchDocumentPreviewSheet(attachmentId, 1, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setSheet({ attachmentId, sheet: loaded });
        setFailed(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [attachmentId, isSheet, reloadTick]);

  function retryLoad() {
    setFailed(false);
    setReloadTick((value) => value + 1);
  }

  const sheet = isSheet && loadedSheet?.attachmentId === attachmentId ? loadedSheet.sheet : null;
  return { manifest, sheet, failed, retryLoad };
}
