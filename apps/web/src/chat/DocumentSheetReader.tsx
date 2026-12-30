import { useId, useMemo } from "react";

import HighlightedText from "../search/HighlightedText";
import { AttachmentViewerContent } from "./AttachmentViewerShell";
import { DocumentFindBar } from "./DocumentFindBar";
import { DocumentReaderControls, DocumentReaderNotice } from "./DocumentReaderControls";
import { DocumentSheetGrid } from "./DocumentSheetGrid";
import { DocumentSheetTabs } from "./DocumentSheetTabs";
import {
  cellAddress,
  describeEmptySheet,
  describeSheetCut,
  describeSheetSize,
  searchDocumentSheets,
  sheetTabId,
  type DocumentSheet,
  type DocumentSheetMatch,
  type SheetCell,
} from "./documentSheet";
import type { DocumentPreviewManifest } from "./filesApi";
import { useDocumentFind } from "./useDocumentFind";
import { useDocumentSheets } from "./useDocumentSheets";
import { useSheetPlaces } from "./useSheetPlaces";
import "./DocumentSheetReader.css";

/** Reads a spreadsheet: a grid for each tab, never a page (issue #1211). */
export function DocumentSheetReader({ manifest }: { manifest: DocumentPreviewManifest }) {
  const id = useId();
  const { gridRef, page, place, zoom, setZoom, move, open } = useSheetPlaces();
  const { loaded, status, failed, loadEverything, retry } = useDocumentSheets(manifest, page);
  const sheet = loaded[page];
  const names = loaded[1]?.names ?? [];
  const tabs = names.length === manifest.pageCount ? names : manifest.labels;

  const prepare = useMemo(
    () => (status === "ready" ? () => searchDocumentSheets(Object.values(loaded)) : null),
    [loaded, status],
  );
  const { find, inputRef, closeOnEscape } = useDocumentFind<DocumentSheetMatch>({
    prepare,
    page,
    onReveal: ({ page: tab, row, column }) => {
      open(tab);
      move(tab, { row, column });
    },
    onOpen: loadEverything,
  });
  const match = find.matches[find.position];
  const query = find.open ? find.query : "";

  return (
    <div className="document-reader" onKeyDown={closeOnEscape}>
      {find.open && (
        <DocumentFindBar
          find={find}
          inputRef={inputRef}
          status={status}
          place={match ? describeMatch(match, loaded[match.page], tabs) : ""}
          coverage={null}
          onRetry={retry}
        />
      )}
      <div className="sheet-reader__panel" id={`${id}-panel`} {...panelRole(id, page, tabs)}>
        <AttachmentViewerContent
          loading={!sheet && !failed}
          loadingLabel="Carregando planilha…"
          error={failed ? "Não foi possível carregar esta planilha." : null}
          onRetry={retry}
        >
          {sheet?.rows.length > 0 ? (
            <>
              <CellBar sheet={sheet} cell={place} query={query} />
              <DocumentSheetGrid
                key={page}
                ref={gridRef}
                sheet={sheet}
                label={tabs[page - 1]}
                zoom={zoom}
                place={place}
                onMove={(cell) => move(page, cell)}
                query={query}
              />
            </>
          ) : (
            <EmptySheet sheet={sheet} />
          )}
        </AttachmentViewerContent>
      </div>
      {sheet && (
        <SheetNotice sheet={sheet} tabs={tabs.length} sourceTabs={loaded[1].sourceSheets} />
      )}
      <div className="document-reader__bar document-reader__footer">
        {tabs.length > 1 ? (
          <DocumentSheetTabs
            names={tabs}
            page={page}
            onSelect={open}
            id={id}
            panelId={`${id}-panel`}
          />
        ) : (
          <span className="document-reader__size">{sheet && describeSheetSize(sheet)}</span>
        )}
        <DocumentReaderControls
          zoom={zoom}
          setZoom={setZoom}
          searching={find.open}
          onSearch={find.show}
        />
      </div>
    </div>
  );
}

function panelRole(id: string, page: number, tabs: readonly string[]) {
  return tabs.length > 1 && { role: "tabpanel", "aria-labelledby": sheetTabId(id, page) };
}

function describeMatch(match: DocumentSheetMatch, sheet: DocumentSheet, tabs: readonly string[]) {
  const cell = `célula ${cellAddress(sheet, match)}`;
  return tabs.length > 1 ? `aba ${tabs[match.page - 1]}, ${cell}` : cell;
}

/** All of the active cell, which its column may not have room for. */
function CellBar({ sheet, cell, query }: { sheet: DocumentSheet; cell: SheetCell; query: string }) {
  return (
    <div
      className="document-reader__bar sheet-reader__cell"
      role="group"
      aria-label="Célula selecionada"
    >
      <span className="sheet-reader__address">{cellAddress(sheet, cell)}</span>
      <div className="sheet-reader__content" role="region" aria-label="Conteúdo" tabIndex={0}>
        <HighlightedText
          text={sheet.rows[cell.row][cell.column] ?? ""}
          query={query}
          className="document-reader__match"
        />
      </div>
    </div>
  );
}

function EmptySheet({ sheet }: { sheet: DocumentSheet }) {
  return (
    <div className="attachment-viewer__state">
      <span className="material-symbols-outlined attachment-viewer__state-icon" aria-hidden="true">
        {sheet.unreadable ? "error_outline" : "grid_off"}
      </span>
      <p className="attachment-viewer__state-text">{describeEmptySheet(sheet)}</p>
    </div>
  );
}

interface NoticeProps {
  sheet: DocumentSheet;
  tabs: number;
  sourceTabs: number;
}

function SheetNotice({ sheet, tabs, sourceTabs }: NoticeProps) {
  const notices = [
    describeSheetCut(sheet),
    sourceTabs > tabs && `Esta visualização tem as ${tabs} primeiras abas de ${sourceTabs}.`,
  ].filter(Boolean);
  return notices.length > 0 && <DocumentReaderNotice>{notices.join(" ")}</DocumentReaderNotice>;
}
