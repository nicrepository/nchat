import { useEffect, useState } from "react";

import AttachmentViewerShell from "./AttachmentViewerShell";
import { DocumentPagesReader } from "./DocumentPagesReader";
import { DocumentSheetReader } from "./DocumentSheetReader";
import { resolveAttachmentFormatTone } from "./attachmentCardModel";
import type { AttachmentViewerContextMeta } from "./attachmentViewerMeta";
import type { ChannelAttachment } from "./chatTypes";
import { MAX_SHEETS } from "./documentSheet";
import { fetchDocumentPreviewManifest, type DocumentPreviewManifest } from "./filesApi";
import { MAX_PDF_PREVIEW_PAGES, parsePdfPageDimensions } from "./pdfPageLayout";
import "./DocumentPreviewViewer.css";

interface Props {
  attachment: ChannelAttachment;
  context?: AttachmentViewerContextMeta;
  onClose: () => void;
}

/** The renderer is the one the server declared, never one guessed from the file. */
export default function DocumentPreviewViewer({ attachment, context, onClose }: Props) {
  const { manifest, failed, retryLoad } = useDocumentPreview(attachment.id);

  return (
    <AttachmentViewerShell
      titleId={`document-preview-title-${attachment.id}`}
      title={attachment.filename}
      closeLabel="Fechar visualização"
      attachment={attachment}
      context={context}
      onClose={onClose}
      loading={!failed && !manifest}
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
      {manifest?.kind === "sheets" && (
        <DocumentSheetReader key={manifest.attachmentId} manifest={manifest} />
      )}
    </AttachmentViewerShell>
  );
}

function isValidPreview(manifest: DocumentPreviewManifest, attachmentId: string) {
  const { kind, pageCount, pages } = manifest;
  if (manifest.attachmentId !== attachmentId) return false;
  if (!Number.isInteger(pageCount) || pageCount < 1) return false;
  if (kind === "sheets") return pageCount <= MAX_SHEETS && manifest.labels.length === pageCount;
  return (
    kind === "pages" &&
    pageCount <= MAX_PDF_PREVIEW_PAGES &&
    parsePdfPageDimensions(pages, pageCount) !== null
  );
}

function useDocumentPreview(attachmentId: string) {
  const [loaded, setManifest] = useState<DocumentPreviewManifest | null>(null);
  const [failed, setFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void fetchDocumentPreviewManifest(attachmentId, controller.signal)
      .then((manifest) => {
        if (controller.signal.aborted) return;
        const valid = isValidPreview(manifest, attachmentId);
        setFailed(!valid);
        if (valid) setManifest(manifest);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [attachmentId, reloadTick]);

  function retryLoad() {
    setFailed(false);
    setReloadTick((value) => value + 1);
  }

  return { manifest: loaded?.attachmentId === attachmentId ? loaded : null, failed, retryLoad };
}
