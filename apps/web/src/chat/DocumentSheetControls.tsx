import { useCallback } from "react";

import {
  MAX_DOCUMENT_ZOOM,
  MIN_MANUAL_DOCUMENT_ZOOM,
  stepDocumentZoomIn,
  stepDocumentZoomOut,
} from "./documentZoom";
import { useDocumentZoomShortcuts } from "./useDocumentZoomShortcuts";

interface Props {
  zoom: number;
  setZoom: (update: (zoom: number) => number) => void;
  searching: boolean;
  onSearch: () => void;
}

/** Search and zoom of a spreadsheet. */
export function DocumentSheetControls({ zoom, setZoom, searching, onSearch }: Props) {
  const zoomIn = useCallback(() => setZoom(stepDocumentZoomIn), [setZoom]);
  const zoomOut = useCallback(() => setZoom(stepDocumentZoomOut), [setZoom]);
  const reset = useCallback(() => setZoom(() => 1), [setZoom]);
  useDocumentZoomShortcuts(zoomIn, zoomOut, reset);
  const percent = `${Math.round(zoom * 100)}%`;

  return (
    <div className="sheet-reader__controls">
      <button
        type="button"
        className={
          searching
            ? "attachment-viewer__icon-button attachment-viewer__icon-button--active"
            : "attachment-viewer__icon-button"
        }
        aria-label="Pesquisar no documento"
        title="Pesquisar no documento (Ctrl+F)"
        aria-expanded={searching}
        onClick={(event) => {
          // Safari does not focus a clicked button, and closing returns the focus here.
          event.currentTarget.focus();
          onSearch();
        }}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          search
        </span>
      </button>
      <span className="attachment-viewer__divider" aria-hidden="true" />
      <button
        type="button"
        className="attachment-viewer__icon-button"
        aria-label="Reduzir zoom"
        title="Reduzir zoom (-)"
        disabled={zoom <= MIN_MANUAL_DOCUMENT_ZOOM}
        onClick={zoomOut}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          zoom_out
        </span>
      </button>
      <button
        type="button"
        className="sheet-reader__zoom"
        aria-label={`Zoom em ${percent}. Voltar para 100%`}
        title="Voltar para 100% (0)"
        onClick={reset}
      >
        {percent}
      </button>
      <button
        type="button"
        className="attachment-viewer__icon-button"
        aria-label="Aumentar zoom"
        title="Aumentar zoom (+)"
        disabled={zoom >= MAX_DOCUMENT_ZOOM}
        onClick={zoomIn}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          zoom_in
        </span>
      </button>
    </div>
  );
}
