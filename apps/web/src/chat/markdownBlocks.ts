/**
 * Pure block-level Markdown parsers shared by RichTextRenderer (issue #1322).
 */

export type MarkdownExtraBlock =
  | { type: "hr" }
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "blockquote"; lines: string[] }
  | { type: "table"; headers: string[]; rows: string[][] };

export interface ChecklistItem {
  checked: boolean;
  text: string;
}

const HR_RE = /^(?:---+|\*\*\*+|___+)\s*$/;
const HEADING_RE = /^(#{1,3})\s+(.+?)\s*$/;
const CHECKLIST_RE = /^\[([ xX])\]\s+(.+)$/;
const TABLE_SEP_CELL_RE = /^:?-{3,}:?$/;

export function parseHorizontalRule(line: string): MarkdownExtraBlock | null {
  return HR_RE.test(line) ? { type: "hr" } : null;
}

export function parseHeading(line: string): MarkdownExtraBlock | null {
  const match = HEADING_RE.exec(line);
  if (!match) return null;
  return {
    type: "heading",
    level: match[1].length as 1 | 2 | 3,
    text: match[2],
  };
}

export function isBlockquoteLine(line: string): boolean {
  return line === ">" || line.startsWith("> ");
}

export function parseBlockquote(
  lines: string[],
  startIndex: number,
): [MarkdownExtraBlock, number] | null {
  if (!isBlockquoteLine(lines[startIndex])) return null;
  const quoteLines: string[] = [];
  let i = startIndex;
  while (i < lines.length && isBlockquoteLine(lines[i])) {
    quoteLines.push(lines[i] === ">" ? "" : lines[i].slice(2));
    i++;
  }
  return [{ type: "blockquote", lines: quoteLines }, i];
}

function splitPipeRow(line: string): string[] | null {
  if (!line.includes("|")) return null;
  const trimmed = line.trim();
  if (!trimmed) return null;
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells = inner.split("|").map((cell) => cell.trim());
  return cells.length > 0 ? cells : null;
}

function isSeparatorRow(cells: string[], expectedCols: number): boolean {
  return cells.length === expectedCols && cells.every((cell) => TABLE_SEP_CELL_RE.test(cell));
}

function normalizeRowWidth(cells: string[], width: number): string[] {
  const out = cells.slice(0, width);
  while (out.length < width) out.push("");
  return out;
}

export function isTableStart(lines: string[], startIndex: number): boolean {
  if (startIndex + 1 >= lines.length) return false;
  const headers = splitPipeRow(lines[startIndex]);
  const sep = splitPipeRow(lines[startIndex + 1]);
  return Boolean(headers && sep && isSeparatorRow(sep, headers.length));
}

export function parseTable(
  lines: string[],
  startIndex: number,
): [MarkdownExtraBlock, number] | null {
  if (!isTableStart(lines, startIndex)) return null;
  const headers = splitPipeRow(lines[startIndex])!;
  const rows: string[][] = [];
  let i = startIndex + 2;
  while (i < lines.length) {
    const row = splitPipeRow(lines[i]);
    if (!row) break;
    rows.push(normalizeRowWidth(row, headers.length));
    i++;
  }
  return [{ type: "table", headers, rows }, i];
}

export function parseChecklistItem(text: string): ChecklistItem | null {
  const match = CHECKLIST_RE.exec(text);
  if (!match) return null;
  return { checked: match[1].toLowerCase() === "x", text: match[2] };
}
