import { useCallback, useEffect, useState } from "react";

import { AttachmentViewerContent } from "./AttachmentViewerShell";
import { fetchDocumentPreviewPage } from "./filesApi";
import { NEAR_DEBOUNCE_MS } from "./lazyAttachment";
import {
  tierForPdfPage,
  type PdfPageDimension,
  type PdfPageLayout,
  type PdfRenderWindow,
} from "./pdfPageLayout";
import { useAttachmentBlobUrl, type AttachmentBlobOptions } from "./useAttachmentBlobUrl";

interface Props {
  attachmentId: string;
  canvas: HTMLElement;
  layout: PdfPageLayout;
  window: PdfRenderWindow;
  onMeasurePage: (page: number, dimension: PdfPageDimension) => void;
}

/**
 * Arms prefetch requests only after the render window stays settled for
 * `NEAR_DEBOUNCE_MS`, so fast scrolling or End/Home jumps skip intermediate
 * pages without starving visible pages (priority 0).
 */
function usePrefetchArmed(windowKey: string): boolean {
  const [armedKey, setArmedKey] = useState(windowKey);
  useEffect(() => {
    const timer = window.setTimeout(() => setArmedKey(windowKey), NEAR_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [windowKey]);
  return armedKey === windowKey;
}

function gateForTier(
  tier: "visible" | "prefetch" | "retained",
  prefetchArmed: boolean,
): AttachmentBlobOptions {
  if (tier === "visible") return { active: true, priority: 0 };
  if (tier === "prefetch") return { active: prefetchArmed, priority: 1 };
  return { active: false, priority: 1 };
}

export function PdfPreviewPages({ attachmentId, canvas, layout, window, onMeasurePage }: Props) {
  const prefetchKey = `${window.prefetchStart}-${window.prefetchEnd}`;
  const prefetchArmed = usePrefetchArmed(prefetchKey);
  const pages: number[] = [];
  for (let page = window.keepStart; page <= window.keepEnd; page += 1) {
    pages.push(page);
  }

  return (
    <div
      className="document-preview__stage"
      data-testid="pdf-virtual-stage"
      style={{ width: layout.pageWidth, height: layout.totalHeight }}
    >
      {pages.map((page) => {
        const index = page - 1;
        const gate = gateForTier(tierForPdfPage(page, window), prefetchArmed);
        return (
          <PdfPage
            key={page}
            attachmentId={attachmentId}
            canvas={canvas}
            page={page}
            top={layout.offsets[index]}
            height={layout.heights[index]}
            gate={gate}
            onMeasurePage={onMeasurePage}
          />
        );
      })}
    </div>
  );
}

interface PageProps {
  attachmentId: string;
  canvas: HTMLElement;
  page: number;
  top: number;
  height: number;
  gate: AttachmentBlobOptions;
  onMeasurePage: (page: number, dimension: PdfPageDimension) => void;
}

function PdfPage({ attachmentId, canvas, page, top, height, gate, onMeasurePage }: PageProps) {
  const [attempt, setAttempt] = useState(0);
  return (
    <div
      className="document-preview__page"
      data-pdf-page={page}
      style={{ top, width: "100%", height }}
    >
      <PageImage
        key={attempt}
        attachmentId={attachmentId}
        page={page}
        gate={gate}
        onMeasurePage={onMeasurePage}
        onRetry={() => {
          canvas.focus({ preventScroll: true });
          setAttempt((current) => current + 1);
        }}
      />
    </div>
  );
}

interface PageImageProps {
  attachmentId: string;
  page: number;
  gate: AttachmentBlobOptions;
  onMeasurePage: (page: number, dimension: PdfPageDimension) => void;
  onRetry: () => void;
}

function PageImage({ attachmentId, page, gate, onMeasurePage, onRetry }: PageImageProps) {
  const fetchPage = useCallback(
    async (id: string, signal?: AbortSignal) => {
      const blob = await fetchDocumentPreviewPage(id, page, signal);
      if (blob.type !== "image/jpeg") throw new Error("Formato de página inválido.");
      return blob;
    },
    [page],
  );
  const { url, failed, onLoadError } = useAttachmentBlobUrl(attachmentId, true, fetchPage, gate);

  if (!gate.active && !url && !failed) {
    return <div className="document-preview__placeholder" aria-hidden="true" />;
  }

  return (
    <AttachmentViewerContent
      loading={!url && !failed}
      loadingLabel={`Carregando página ${page}…`}
      error={failed ? `Não foi possível carregar a página ${page}.` : null}
      onRetry={onRetry}
    >
      {url && (
        <img
          alt={`Página ${page}`}
          src={url}
          onError={onLoadError}
          onLoad={(event) => {
            const { naturalWidth, naturalHeight } = event.currentTarget;
            if (naturalWidth > 0 && naturalHeight > 0) {
              onMeasurePage(page, { width: naturalWidth, height: naturalHeight });
            }
          }}
        />
      )}
    </AttachmentViewerContent>
  );
}
