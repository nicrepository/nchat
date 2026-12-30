import type { KeyboardEvent as ReactKeyboardEvent } from "react";

import { DocumentFindBar } from "./DocumentFindBar";
import { DocumentViewerRail } from "./DocumentViewerRail";
import { PdfPreviewPages } from "./PdfPreviewPages";
import { matchPosition, type DocumentTextMatch } from "./documentText";
import type { DocumentPreviewManifest } from "./filesApi";
import { useDocumentFind, useDocumentText } from "./useDocumentFind";
import { useDocumentPages } from "./useDocumentPages";
import { useDocumentZoomShortcuts } from "./useDocumentZoomShortcuts";

interface Props {
  manifest: DocumentPreviewManifest;
}

/**
 * Reads any document the server turned into pages: a PDF, or a text document or
 * presentation converted to one (issues #1204, #1209). Where it came from makes
 * no difference here.
 */
export function DocumentPagesReader({ manifest }: Props) {
  const {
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
    zoomMode,
    effectiveZoom,
  } = useDocumentPages(manifest);
  useDocumentZoomShortcuts(zoom.in, zoom.out, zoom.fitWidth);

  const documentText = useDocumentText(manifest.attachmentId, manifest.textLayer === true);
  const { find, inputRef } = useDocumentFind(documentText.text, page, true, revealMatch);

  function revealMatch(match: DocumentTextMatch) {
    if (documentText.text) reveal(match.page, matchPosition(documentText.text, match));
  }

  function handleKeyDown(event: ReactKeyboardEvent) {
    if (event.key !== "Escape" || !find.open) return;
    // The viewer closes on the same key: the search goes first.
    event.preventDefault();
    event.stopPropagation();
    find.close();
  }

  return (
    <div className="document-preview__pdf-shell" onKeyDown={handleKeyDown}>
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
        zoomMode={zoomMode}
        onGoToPage={goToPage}
        onZoomIn={zoom.in}
        onZoomOut={zoom.out}
        onSelectFitWidth={zoom.fitWidth}
        onSelectFitPage={zoom.fitPage}
        onSelectZoomPreset={zoom.preset}
        searching={find.open}
        onSearch={find.show}
      />
      <div
        className="document-preview__canvas document-preview__pdf"
        ref={attachCanvas}
        role="region"
        aria-label="Páginas do documento"
        tabIndex={0}
        onScroll={handleScroll}
      >
        {canvas && (
          <PdfPreviewPages
            attachmentId={manifest.attachmentId}
            canvas={canvas}
            layout={layout}
            window={renderWindow}
            onMeasurePage={measurePage}
            text={documentText.text}
            matches={find.matches}
            currentMatch={find.matches[find.position]}
          />
        )}
      </div>
    </div>
  );
}
