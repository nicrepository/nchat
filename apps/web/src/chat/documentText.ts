/**
 * The text of a rendered document (issue #1208): validation of what the server
 * sends, and the search over it. No DOM and no React.
 */

import { findFoldedMatches, foldWithOrigin, type FoldedText } from "../search/searchHighlight";
import { MAX_PDF_PREVIEW_PAGES } from "./pdfPageLayout";

/** The server places text in ten-thousandths of the page. */
const PAGE_UNITS = 10_000;

/** Text drawn in one straight box. Geometry is a percentage of the page. */
export interface DocumentTextRun {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
  /** What separates it from the next run: nothing inside a hyphenated word. */
  separator: "" | " " | "\n";
}

export interface DocumentText {
  /** Pages in the document, which may be more than the pages that have text here. */
  sourcePages: number;
  pages: DocumentTextRun[][];
}

/** The part of a match that falls on one run: `[start, end)` of its text. */
export interface DocumentTextMatchPart {
  run: number;
  start: number;
  end: number;
}

export interface DocumentTextMatch {
  /** 1-based. */
  page: number;
  parts: DocumentTextMatchPart[];
}

interface RawRun {
  t: string;
  b: number[];
  j?: boolean;
}

function isPageUnit(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= PAGE_UNITS;
}

function isRawRun(value: unknown): value is RawRun {
  if (typeof value !== "object" || value === null) return false;
  const { t, b, j } = value as Partial<Record<keyof RawRun, unknown>>;
  return (
    typeof t === "string" &&
    t.length > 0 &&
    Array.isArray(b) &&
    b.length === 4 &&
    b.every(isPageUnit) &&
    (j === undefined || typeof j === "boolean")
  );
}

function parseLine(line: unknown): DocumentTextRun[] | null {
  if (!Array.isArray(line) || !line.every(isRawRun)) return null;
  return line.map((run, index) => {
    const [left, top, width, height] = run.b.map((value) => (value * 100) / PAGE_UNITS);
    const next = line[index + 1];
    return {
      text: run.t,
      left,
      top,
      width,
      height,
      separator: !next ? "\n" : next.j ? "" : " ",
    };
  });
}

function parsePage(page: unknown): DocumentTextRun[] | null {
  if (!Array.isArray(page)) return null;
  const runs: DocumentTextRun[] = [];
  for (const line of page) {
    const parsed = parseLine(line);
    if (!parsed) return null;
    runs.push(...parsed);
  }
  return runs;
}

/** Fails closed: a payload with anything unexpected is no text at all. */
export function parseDocumentText(payload: unknown): DocumentText | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { version, sourcePages, pages } = payload as Record<string, unknown>;
  if (version !== 1 || !Array.isArray(pages) || pages.length > MAX_PDF_PREVIEW_PAGES) return null;
  if (!Number.isInteger(sourcePages) || (sourcePages as number) < pages.length) return null;
  const parsed: DocumentTextRun[][] = [];
  for (const page of pages) {
    const runs = parsePage(page);
    if (!runs) return null;
    parsed.push(runs);
  }
  return { sourcePages: sourcePages as number, pages: parsed };
}

export function hasDocumentText(text: DocumentText): boolean {
  return text.pages.some((runs) => runs.length > 0);
}

export interface DocumentTextIndex {
  text: FoldedText;
  /** Where each run starts in the page's text. */
  starts: number[];
}

/** Joins each page into one text, so a match may cross runs and lines. */
export function indexDocumentText({ pages }: DocumentText): DocumentTextIndex[] {
  return pages.map((runs) => {
    let joined = "";
    const starts = runs.map((run) => {
      const start = joined.length;
      joined += run.text + (run.separator && " ");
      return start;
    });
    return { text: foldWithOrigin(joined), starts };
  });
}

/** Index of the last run that starts at or before `position`. */
function runAt(starts: readonly number[], position: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= position) low = middle;
    else high = middle - 1;
  }
  return low;
}

function matchParts(
  runs: readonly DocumentTextRun[],
  starts: readonly number[],
  from: number,
  to: number,
): DocumentTextMatchPart[] {
  const parts: DocumentTextMatchPart[] = [];
  for (let run = runAt(starts, from); run < runs.length && starts[run] < to; run += 1) {
    const start = Math.max(0, from - starts[run]);
    const end = Math.min(runs[run].text.length, to - starts[run]);
    if (end > start) parts.push({ run, start, end });
  }
  return parts;
}

/** Every occurrence in reading order, ignoring case, accents and line breaks. */
export function findInDocument(
  { pages }: DocumentText,
  index: readonly DocumentTextIndex[],
  query: string,
): DocumentTextMatch[] {
  const wanted = query.trim().replace(/\s+/g, " ");
  if (!wanted) return [];
  return index.flatMap(({ text, starts }, page) =>
    findFoldedMatches(text, wanted).map(([from, to]) => ({
      page: page + 1,
      parts: matchParts(pages[page], starts, from, to),
    })),
  );
}

/** Folds the document once, for as many queries as the reader types. */
export function searchDocumentText(text: DocumentText) {
  const index = indexDocumentText(text);
  return (query: string) => findInDocument(text, index, query);
}

/** Where a match begins, as a percentage of its page. */
export function matchPosition(
  { pages }: DocumentText,
  { page, parts }: DocumentTextMatch,
): { left: number; top: number } {
  const run = pages[page - 1][parts[0].run];
  return { left: run.left + (run.width * parts[0].start) / run.text.length, top: run.top };
}
