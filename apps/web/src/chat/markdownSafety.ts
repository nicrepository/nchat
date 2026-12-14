/**
 * Safe URL and Markdown link parsing utilities (issue #1322).
 *
 * Only explicit http(s) URLs without embedded credentials or control
 * characters are permitted as clickable destinations.
 */

const MAX_HREF_LENGTH = 2048;

function hasAsciiControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Validates an external link destination for safe rendering in <a href>. */
export function sanitizeMarkdownHref(raw: string): string | null {
  const value = raw.trim();
  if (!value || value.length > MAX_HREF_LENGTH || hasAsciiControl(value)) {
    return null;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname || parsed.username !== "" || parsed.password !== "") return null;
    return value;
  } catch {
    return null;
  }
}

export interface ParsedMarkdownLink {
  label: string;
  url: string;
  length: number;
}

function findUnescapedChar(text: string, target: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") return -1;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === target) return i;
  }
  return -1;
}

/** Parses `[label](url)` starting at `index` in O(n) without regex backtracking. */
export function parseMarkdownLinkAt(text: string, index: number): ParsedMarkdownLink | null {
  if (text[index] !== "[") return null;
  const closeBracket = findUnescapedChar(text, "]", index + 1);
  if (closeBracket <= index + 1 || text[closeBracket + 1] !== "(") return null;
  const closeParen = findUnescapedChar(text, ")", closeBracket + 2);
  if (closeParen <= closeBracket + 2) return null;

  const label = text.slice(index + 1, closeBracket);
  const url = text.slice(closeBracket + 2, closeParen).trim();
  if (!label.trim() || !url || /\s/.test(url) || url.startsWith("mention:")) {
    return null;
  }
  return { label, url, length: closeParen - index + 1 };
}
