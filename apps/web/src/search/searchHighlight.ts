/**
 * Pure text helpers for safely highlighting search matches.
 *
 * No DOM, no React — HighlightedText.tsx is the only place these results ever
 * reach JSX, and it never uses dangerouslySetInnerHTML.
 */

export interface HighlightSegment {
  value: string;
  matched: boolean;
}

/**
 * Lower case without accents (issue #1303): "João", "JOAO" and "joão" all fold
 * to "joao", the same comparison the server makes with chat.search_fold.
 */
export function foldText(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase();
}

export interface FoldedText {
  folded: string;
  origin: number[];
}

/**
 * `text` folded, with `origin[i]` the index in `text` of the character the
 * folded unit `i` came from, and one more entry for the end. Folding changes
 * lengths (a precomposed "ã" stays one unit, a decomposed one loses its mark),
 * so a match found in the folded text is mapped back through this.
 */
export function foldWithOrigin(text: string): FoldedText {
  let folded = "";
  const origin: number[] = [];
  let index = 0;
  for (const char of text) {
    const piece = foldText(char);
    for (let unit = 0; unit < piece.length; unit++) origin.push(index);
    folded += piece;
    index += char.length;
  }
  origin.push(text.length);
  return { folded, origin };
}

/** Every [start, end) range of `text` that matches `query`, ignoring case and accents. */
function findMatches(text: string, query: string): Array<[number, number]> {
  return query.trim() ? findFoldedMatches(foldWithOrigin(text), query) : [];
}

/** The same, over a text that was folded once to be searched many times. */
export function findFoldedMatches(
  { folded, origin }: FoldedText,
  query: string,
): Array<[number, number]> {
  const needle = foldText(query.trim());
  if (!needle) return [];
  const ranges: Array<[number, number]> = [];
  for (
    let at = folded.indexOf(needle);
    at !== -1;
    at = folded.indexOf(needle, at + needle.length)
  ) {
    const range: [number, number] = [origin[at], origin[at + needle.length]];
    if (range[1] > range[0]) ranges.push(range);
  }
  return ranges;
}

/**
 * Splits `text` into segments around every occurrence of `query`, ignoring
 * case and accents (issue #1303): searching "joao" marks "João".
 *
 * An empty (or whitespace-only) query yields the whole text as one unmatched
 * segment — there is nothing to highlight yet.
 */
export function splitHighlightSegments(text: string, query: string): HighlightSegment[] {
  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const [start, end] of findMatches(text, query)) {
    if (start > cursor) segments.push({ value: text.slice(cursor, start), matched: false });
    segments.push({ value: text.slice(start, end), matched: true });
    cursor = end;
  }
  if (cursor < text.length || segments.length === 0) {
    segments.push({ value: text.slice(cursor), matched: false });
  }
  return segments;
}

/**
 * Bounds a message body around its first match so a long body_text doesn't
 * render in full inside a result row. The server sends no snippet field, so
 * this is done client-side against the raw text, with the same accent- and
 * case-blind match as the highlight.
 */
export function buildMessageSnippet(text: string, query: string, contextChars = 80): string {
  const first = findMatches(text, query)[0];
  if (!first) {
    return text.length > contextChars * 2 ? `${text.slice(0, contextChars * 2)}…` : text;
  }
  const start = Math.max(0, first[0] - contextChars);
  const end = Math.min(text.length, first[1] + contextChars);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end)}${suffix}`;
}
