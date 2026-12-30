import { foldText } from "../search/searchHighlight";

/**
 * A text file read from its own bytes (issue #1212). The limits are what a phone
 * can draw at once: the whole text is in the page, so that selecting, copying and
 * screen readers work as in any other text.
 */
export const MAX_TEXT_BYTES = 2 << 20;
export const MAX_TEXT_ROWS = 50_000;
/** A line longer than this takes several rows: a browser is slow to break it. */
// ponytail: a search does not find what falls between two of these rows.
export const MAX_ROW_LENGTH = 5_000;

export interface TextRow {
  line: number;
  text: string;
  /** The rest of the line above. */
  continued: boolean;
}

export interface AttachmentText {
  rows: TextRow[];
  /** The file goes on after the last row. */
  truncated: boolean;
}

/** Reads the start of a file, or returns `null` when it is not text. */
export function parseAttachmentText(content: BufferSource, cut: boolean): AttachmentText | null {
  let text = decode(content);
  if (text.includes("\0")) return null;
  // Half a line reads as if it were all of it.
  if (cut && text.includes("\n")) text = text.slice(0, text.lastIndexOf("\n"));
  if (text.trim() === "") return { rows: [], truncated: cut };

  const lines = text.split(/\r\n|\n|\r/);
  if (lines.at(-1) === "") lines.pop();
  const rows: TextRow[] = [];
  for (const [index, line] of lines.entries()) {
    if (rows.length >= MAX_TEXT_ROWS) return { rows, truncated: true };
    addLine(rows, index + 1, line);
  }
  return { rows, truncated: cut };
}

/** The upload only accepts UTF-8. The fallback is for the files from before it. */
function decode(content: BufferSource): string {
  try {
    // As a stream, so that a character cut by the limit is left out.
    return new TextDecoder("utf-8", { fatal: true }).decode(content, { stream: true });
  } catch {
    return new TextDecoder("windows-1252").decode(content);
  }
}

function addLine(rows: TextRow[], line: number, text: string) {
  let start = 0;
  do {
    let end = start + MAX_ROW_LENGTH;
    if (isInsideCharacter(text, end)) end -= 1;
    rows.push({ line, text: text.slice(start, end), continued: start > 0 });
    start = end;
  } while (start < text.length);
}

function isInsideCharacter(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
}

const MAX_BLOCK_ROWS = 100;
const MAX_BLOCK_LENGTH = 20_000;
/** Between the columns of a phone and of a desktop: only to guess a height. */
const USUAL_COLUMNS = 80;

/** Rows that are laid out together, and only when they come close to the screen. */
export interface TextBlock {
  /** The position of its first row in the text. */
  start: number;
  rows: TextRow[];
  /** About how many rows it takes once its long lines are wrapped. */
  wrappedRows: number;
}

export function toTextBlocks(rows: readonly TextRow[]): TextBlock[] {
  const blocks: TextBlock[] = [];
  let length = 0;
  rows.forEach((row, start) => {
    let block = blocks.at(-1);
    if (!block || block.rows.length === MAX_BLOCK_ROWS || length >= MAX_BLOCK_LENGTH) {
      block = { start, rows: [], wrappedRows: 0 };
      blocks.push(block);
      length = 0;
    }
    block.rows.push(row);
    block.wrappedRows += 1 + Math.floor(row.text.length / USUAL_COLUMNS);
    length += row.text.length;
  });
  return blocks;
}

export interface TextMatch {
  /** The line, which is what a text has for pages. */
  page: number;
  row: number;
  /** Which of the results of this row. */
  nth: number;
}

/** Folds the text once, for as many queries as the reader types. */
export function searchTextRows(rows: readonly TextRow[]) {
  const index = rows.map((row) => foldText(row.text));
  return (query: string): TextMatch[] => {
    const wanted = foldText(query.trim());
    if (!wanted) return [];
    const matches: TextMatch[] = [];
    index.forEach((text, row) => {
      let at = text.indexOf(wanted);
      for (let nth = 0; at !== -1; nth++) {
        matches.push({ page: rows[row].line, row, nth });
        at = text.indexOf(wanted, at + wanted.length);
      }
    });
    return matches;
  };
}

/** "1.234 linhas". */
export function describeTextSize({ rows }: AttachmentText): string {
  const lines = rows.at(-1)?.line ?? 0;
  return `${lines.toLocaleString("pt-BR")} ${lines === 1 ? "linha" : "linhas"}`;
}

/** What the reader is not seeing, or `null` when it is all there. */
export function describeTextCut(text: AttachmentText): string | null {
  if (!text.truncated) return null;
  const lines = text.rows.at(-1)?.line ?? 0;
  return lines > 1
    ? `Mostrando as ${lines.toLocaleString("pt-BR")} primeiras linhas.`
    : "Mostrando o começo do arquivo.";
}
