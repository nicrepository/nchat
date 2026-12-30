import {
  MAX_DOCUMENT_ZOOM,
  MIN_MANUAL_DOCUMENT_ZOOM,
  stepDocumentZoomIn,
  stepDocumentZoomOut,
} from "./documentZoom";
import type { DocumentPreviewSheet } from "./filesApi";

interface ToolbarProps {
  zoom: number;
  setZoom: (zoom: number) => void;
}

export function DocumentSheetToolbar({ zoom, setZoom }: ToolbarProps) {
  return (
    <>
      <span>Planilha</span>
      <button
        type="button"
        className="attachment-viewer__icon-button"
        aria-label="Reduzir zoom"
        disabled={zoom <= MIN_MANUAL_DOCUMENT_ZOOM}
        onClick={() => setZoom(stepDocumentZoomOut(zoom))}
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
        disabled={zoom >= MAX_DOCUMENT_ZOOM}
        onClick={() => setZoom(stepDocumentZoomIn(zoom))}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          zoom_in
        </span>
      </button>
    </>
  );
}

export function DocumentSheet({ sheet, zoom }: { sheet: DocumentPreviewSheet; zoom: number }) {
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
