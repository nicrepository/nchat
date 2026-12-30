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
