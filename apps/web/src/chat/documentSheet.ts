/**
 * A tab of a spreadsheet, read only (issue #1211): validation of what the server
 * sends, sizes, movement and search. No DOM and no React.
 */

import { foldText } from "../search/searchHighlight";

/** The same limits as the server, which is what really bounds the work. */
export const MAX_SHEETS = 20;
const MAX_ROWS = 5000;
const MAX_COLUMNS = 100;

/** Cell values are always text: never a number, a formula or anything to run. */
export interface DocumentSheet {
  columns: string[];
  rows: string[][];
  truncatedRows: boolean;
  truncatedColumns: boolean;
  truncatedCells: boolean;
  /** The tab exists and could not be read. */
  unreadable: boolean;
  /** The tabs of the file, on the first one only. */
  names: string[];
  /** Tabs in the file, which may be more than the ones that were read. */
  sourceSheets: number;
}

/** 0-based. */
export interface SheetCell {
  row: number;
  column: number;
}

/** `page` is the tab, from 1. */
export interface DocumentSheetMatch extends SheetCell {
  page: number;
}

function isTextList(value: unknown, limit: number): value is string[] {
  return (
    Array.isArray(value) && value.length <= limit && value.every((item) => typeof item === "string")
  );
}

/** Fails closed: a payload with anything unexpected is no sheet at all. */
export function parseDocumentSheet(payload: unknown): DocumentSheet | null {
  if (typeof payload !== "object" || payload === null) return null;
  const sheet = payload as Record<string, unknown>;
  const { columns, rows, sheets: names = [], sourceSheets = 0 } = sheet;
  if (!isTextList(columns, MAX_COLUMNS) || !isTextList(names, MAX_SHEETS)) return null;
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) return null;
  if (!rows.every((row) => isTextList(row, columns.length))) return null;
  return {
    columns,
    rows,
    names,
    sourceSheets: Number.isInteger(sourceSheets) ? (sourceSheets as number) : 0,
    truncatedRows: sheet.truncatedRows === true,
    truncatedColumns: sheet.truncatedColumns === true,
    truncatedCells: sheet.truncatedCells === true,
    unreadable: sheet.unreadable === true,
  };
}

const NUMBER = /^[-+(]?\s*(?:R\$|US\$|[$€£])?\s*\d[\d.,]*\s*[%€]?\)?$/;

/** Numbers line up on the right, so that their digits can be compared. */
export function isNumericCell(text: string): boolean {
  return NUMBER.test(text);
}

const MAX_HEADING_LENGTH = 60;

/**
 * Whether the first row names the columns, and is worth keeping in sight: all of
 * them, each with a different short name, none of them a number.
 */
export function hasHeadingRow({ columns, rows }: DocumentSheet): boolean {
  if (rows.length < 2 || columns.length < 2) return false;
  const [first] = rows;
  return (
    first.length === columns.length &&
    new Set(first).size === first.length &&
    first.every(
      (name) => name.trim() !== "" && name.length <= MAX_HEADING_LENGTH && !isNumericCell(name),
    )
  );
}

const CHARACTER_WIDTH = 7.4;
const CELL_PADDING = 18;
const MIN_COLUMN_WIDTH = 72;
const MAX_COLUMN_WIDTH = 320;

/** The width each column needs for its text, in pixels at 100 %. */
export function columnWidths({ columns, rows }: DocumentSheet): number[] {
  // The first row may be in bold, which takes more room.
  const longest = columns.map((_, column) => (rows[0]?.[column] ?? "").length + 2);
  for (const row of rows) {
    row.forEach((cell, column) => {
      if (cell.length > longest[column]) longest[column] = cell.length;
    });
  }
  return longest.map((length) =>
    Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, length * CHARACTER_WIDTH + CELL_PADDING)),
  );
}

/** "B4". */
export function cellAddress({ columns }: DocumentSheet, { row, column }: SheetCell): string {
  return `${columns[column]}${row + 1}`;
}

type Move = (cell: SheetCell, last: SheetCell, page: number) => SheetCell;

const MOVES: Record<string, Move> = {
  ArrowUp: ({ row, column }) => ({ row: row - 1, column }),
  ArrowDown: ({ row, column }) => ({ row: row + 1, column }),
  ArrowLeft: ({ row, column }) => ({ row, column: column - 1 }),
  ArrowRight: ({ row, column }) => ({ row, column: column + 1 }),
  PageUp: ({ row, column }, _, page) => ({ row: row - page, column }),
  PageDown: ({ row, column }, _, page) => ({ row: row + page, column }),
  Home: ({ row }) => ({ row, column: 0 }),
  End: ({ row }, last) => ({ row, column: last.column }),
  "Ctrl+Home": () => ({ row: 0, column: 0 }),
  "Ctrl+End": (_, last) => last,
};

/** The cell a key leads to, or `null` when it is not a key of the grid. */
export function moveCell(
  { key, ctrlKey, metaKey, altKey }: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey">,
  cell: SheetCell,
  { columns, rows }: DocumentSheet,
  page: number,
): SheetCell | null {
  const move = MOVES[ctrlKey || metaKey ? `Ctrl+${key}` : key];
  if (!move || altKey) return null;
  const last = { row: rows.length - 1, column: columns.length - 1 };
  const next = move(cell, last, page);
  return {
    row: Math.min(last.row, Math.max(0, next.row)),
    column: Math.min(last.column, Math.max(0, next.column)),
  };
}

/**
 * The scroll that shows `[start, end)`, moving as little as possible. The first
 * `covered` pixels of the viewport are under what stays in sight.
 */
export function scrollToShow(
  scroll: number,
  viewport: number,
  covered: number,
  { start, end }: { start: number; end: number },
): number {
  if (start < scroll + covered) return start - covered;
  return end > scroll + viewport ? end - viewport : scroll;
}

/** Folds every tab once, for as many queries as the reader types. */
export function searchDocumentSheets(sheets: readonly DocumentSheet[]) {
  // A row is discarded in one comparison, and nobody can type what is between two
  // of its cells.
  const index = sheets.map(({ rows }) => rows.map((row) => foldText(row.join("\0"))));
  return (query: string): DocumentSheetMatch[] => {
    const wanted = foldText(query.trim());
    if (!wanted) return [];
    const matches: DocumentSheetMatch[] = [];
    index.forEach((rows, sheet) => {
      rows.forEach((text, row) => {
        if (!text.includes(wanted)) return;
        text.split("\0").forEach((cell, column) => {
          if (cell.includes(wanted)) matches.push({ page: sheet + 1, row, column });
        });
      });
    });
    return matches;
  };
}

const LIST = new Intl.ListFormat("pt-BR", { type: "conjunction" });

function firsts(count: number, one: string, many: string): string {
  return count === 1 ? one : `as ${count.toLocaleString("pt-BR")} primeiras ${many}`;
}

/** What the reader is not seeing in this tab, or `null` when it is all there. */
export function describeSheetCut(sheet: DocumentSheet): string | null {
  if (sheet.rows.length === 0) return null;
  const kept: string[] = [];
  if (sheet.truncatedRows) kept.push(firsts(sheet.rows.length, "a primeira linha", "linhas"));
  if (sheet.truncatedColumns) {
    kept.push(firsts(sheet.columns.length, "a primeira coluna", "colunas"));
  }
  const cut = [
    kept.length > 0 && `Mostrando ${LIST.format(kept)}.`,
    sheet.truncatedCells && "Os textos mais longos foram cortados.",
  ].filter(Boolean);
  return cut.length > 0 ? cut.join(" ") : null;
}

/** Why a tab has no rows to show. */
export function describeEmptySheet(sheet: DocumentSheet): string {
  if (sheet.unreadable) return "Não foi possível ler esta aba. Baixe o arquivo para abri-la.";
  // The tabs before it can take all the room there is.
  return sheet.truncatedRows || sheet.truncatedColumns
    ? "O conteúdo desta aba não coube na visualização. Baixe o arquivo para vê-lo."
    : "Esta aba está vazia.";
}

function count(value: number, one: string, many: string): string {
  return `${value.toLocaleString("pt-BR")} ${value === 1 ? one : many}`;
}

/** "1.234 linhas e 8 colunas". */
export function describeSheetSize({ columns, rows }: DocumentSheet): string {
  return `${count(rows.length, "linha", "linhas")} e ${count(columns.length, "coluna", "colunas")}`;
}

/** Ties a tab to the panel it opens. */
export const sheetTabId = (id: string, page: number) => `${id}-tab-${page}`;
