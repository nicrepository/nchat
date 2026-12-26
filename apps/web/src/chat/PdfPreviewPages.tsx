import { useCallback, useContext, useState } from "react";

import { AttachmentViewerContent } from "./AttachmentViewerShell";
import { fetchDocumentPreviewPage, type DocumentPreviewManifest } from "./filesApi";
import { TimelineScrollRootContext, useLazyAttachment } from "./lazyAttachment";
import { useAttachmentBlobUrl, type AttachmentBlobOptions } from "./useAttachmentBlobUrl";

interface Props {
  canvas: HTMLElement;
  manifest: DocumentPreviewManifest;
  zoom: number;
}

export function PdfPreviewPages({ canvas, manifest, zoom }: Props) {
  return (
    <TimelineScrollRootContext.Provider value={canvas}>
      {Array.from({ length: manifest.pageCount }, (_, index) => (
        <PdfPage key={index} attachmentId={manifest.attachmentId} page={index + 1} zoom={zoom} />
      ))}
    </TimelineScrollRootContext.Provider>
  );
}

interface PageProps {
  attachmentId: string;
  page: number;
}

function PdfPage({ attachmentId, page, zoom }: PageProps & { zoom: number }) {
  const canvas = useContext(TimelineScrollRootContext);
  const { ref, gate } = useLazyAttachment();
  const [attempt, setAttempt] = useState(0);
  return (
    <div
      ref={ref}
      className="document-preview__page"
      style={{ width: `calc(min(100%, 960px) * ${zoom})` }}
    >
      <PageImage
        key={attempt}
        attachmentId={attachmentId}
        page={page}
        gate={gate}
        onRetry={() => {
          canvas?.focus({ preventScroll: true });
          setAttempt(attempt + 1);
        }}
      />
    </div>
  );
}

function PageImage({
  attachmentId,
  page,
  gate,
  onRetry,
}: PageProps & { gate: AttachmentBlobOptions; onRetry: () => void }) {
  const fetchPage = useCallback(
    async (id: string, signal?: AbortSignal) => {
      const blob = await fetchDocumentPreviewPage(id, page, signal);
      if (blob.type !== "image/jpeg") throw new Error("Formato de página inválido.");
      return blob;
    },
    [page],
  );
  const { url, failed, onLoadError } = useAttachmentBlobUrl(attachmentId, true, fetchPage, gate);

  if (!gate.active && !url && !failed) return null;

  return (
    <AttachmentViewerContent
      loading={!url && !failed}
      loadingLabel={`Carregando página ${page}…`}
      error={failed ? `Não foi possível carregar a página ${page}.` : null}
      onRetry={onRetry}
    >
      {url && <img alt={`Página ${page}`} src={url} onError={onLoadError} />}
    </AttachmentViewerContent>
  );
}
