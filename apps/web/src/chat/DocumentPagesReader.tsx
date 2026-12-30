import { useMemo } from "react";

import { DocumentFindBar } from "./DocumentFindBar";
import { DocumentViewerRail } from "./DocumentViewerRail";
import { PdfPreviewPages } from "./PdfPreviewPages";
import { DocumentPageWordsContext, PAGE_WORDS, SLIDE_WORDS } from "./documentPageWords";
import { matchPosition, searchDocumentText, type DocumentTextMatch } from "./documentText";
import type { DocumentPreviewManifest } from "./filesApi";
import { useDocumentFind, useDocumentText } from "./useDocumentFind";
import { useDocumentPages } from "./useDocumentPages";
import { useDocumentZoomShortcuts } from "./useDocumentZoomShortcuts";

interface Props {
  manifest: DocumentPreviewManifest;
  /** A presentation opens with a whole slide in view, and its pages are slides. */
  slides: boolean;
}

/**
 * Reads any document the server turned into pages: a PDF, or a text document or
 * presentation converted to one (issues #1204, #1209, #1210).
 */
export function DocumentPagesReader({ manifest, slides }: Props) {
  const words = slides ? SLIDE_WORDS : PAGE_WORDS;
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
  } = useDocumentPages(manifest, slides ? "fit-page" : "fit-width");
  useDocumentZoomShortcuts(zoom.in, zoom.out, zoom.fitWidth);

  const documentText = useDocumentText(manifest.attachmentId, manifest.textLayer === true);
  const { text } = documentText;
  const prepare = useMemo(() => text && (() => searchDocumentText(text)), [text]);
  const { find, inputRef, closeOnEscape } = useDocumentFind({
    prepare,
    page,
    onReveal: revealMatch,
  });

  function revealMatch(match: DocumentTextMatch) {
    if (text) reveal(match.page, matchPosition(text, match));
  }

  const sourcePages = text?.sourcePages ?? 0;
  const searched = text?.pages.length ?? 0;
  const currentMatch = find.matches[find.position];

  return (
    <DocumentPageWordsContext value={words}>
      <div className="document-preview__pdf-shell" onKeyDown={closeOnEscape}>
        {find.open && (
          <DocumentFindBar
            find={find}
            inputRef={inputRef}
            status={documentText.status}
            place={currentMatch ? `${words.name.toLowerCase()} ${currentMatch.page}` : ""}
            coverage={
              searched < sourcePages
                ? `A pesquisa cobre ${words.first(searched, sourcePages)}.`
                : null
            }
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
          aria-label={words.region}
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
              text={text}
              matches={find.matches}
              currentMatch={currentMatch}
            />
          )}
          {sourcePages > manifest.pageCount && (
            <p className="document-preview__cut">
              <span className="material-symbols-outlined" aria-hidden="true">
                info
              </span>
              {`Esta visualização mostra ${words.first(manifest.pageCount, sourcePages)}. Baixe o arquivo para ver o restante.`}
            </p>
          )}
        </div>
      </div>
    </DocumentPageWordsContext>
  );
}
