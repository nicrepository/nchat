import { useId, useMemo } from "react";

import HighlightedText from "../search/HighlightedText";
import { AttachmentViewerContent } from "./AttachmentViewerShell";
import { DocumentFindBar } from "./DocumentFindBar";
import { DocumentSheetControls } from "./DocumentSheetControls";
import { DocumentSheetGrid } from "./DocumentSheetGrid";
import { DocumentSheetTabs } from "./DocumentSheetTabs";
import {
  cellAddress,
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
    <div className="sheet-reader" onKeyDown={closeOnEscape}>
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
            <EmptySheet unreadable={sheet?.unreadable} />
          )}
        </AttachmentViewerContent>
      </div>
      {sheet && (
        <SheetNotice sheet={sheet} tabs={tabs.length} sourceTabs={loaded[1].sourceSheets} />
      )}
      <div className="sheet-reader__footer">
        {tabs.length > 1 ? (
          <DocumentSheetTabs
            names={tabs}
            page={page}
            onSelect={open}
            id={id}
            panelId={`${id}-panel`}
          />
        ) : (
          <span className="sheet-reader__size">{sheet && describeSheetSize(sheet)}</span>
        )}
        <DocumentSheetControls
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
    <div className="sheet-reader__cell" role="group" aria-label="Célula selecionada">
      <span className="sheet-reader__address">{cellAddress(sheet, cell)}</span>
      <div className="sheet-reader__content" role="region" aria-label="Conteúdo" tabIndex={0}>
        <HighlightedText
          text={sheet.rows[cell.row][cell.column] ?? ""}
          query={query}
          className="sheet-reader__match"
        />
      </div>
    </div>
  );
}

function EmptySheet({ unreadable }: { unreadable: boolean }) {
  return (
    <div className="attachment-viewer__state">
      <span className="material-symbols-outlined attachment-viewer__state-icon" aria-hidden="true">
        {unreadable ? "error_outline" : "grid_off"}
      </span>
      <p className="attachment-viewer__state-text">
        {unreadable
          ? "Não foi possível ler esta aba. Baixe o arquivo para abri-la."
          : "Esta aba está vazia."}
      </p>
    </div>
  );
}

interface NoticeProps {
  sheet: DocumentSheet;
  tabs: number;
  sourceTabs: number;
}

/** What is not here, and where to find it. */
function SheetNotice({ sheet, tabs, sourceTabs }: NoticeProps) {
  const notices = [
    describeSheetCut(sheet),
    sourceTabs > tabs && `Esta visualização tem as ${tabs} primeiras abas de ${sourceTabs}.`,
  ].filter(Boolean);
  if (notices.length === 0) return null;
  return (
    <p className="sheet-reader__notice">
      <span className="material-symbols-outlined" aria-hidden="true">
        info
      </span>
      <span>{`${notices.join(" ")} Baixe o arquivo para ver o restante.`}</span>
    </p>
  );
}
