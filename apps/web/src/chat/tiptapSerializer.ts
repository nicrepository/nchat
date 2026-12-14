/**
 * tiptapSerializer — converts a TipTap/ProseMirror JSON document to the
 * Markdown-like string stored as body_text.
 *
 * This is the only serialization path. The backend contract (option A) is
 * Markdown strings; no HTML ever reaches the server.
 *
 * richTextMarkers.ts owns the grammar and symmetric escaping used here and by
 * RichTextRenderer.tsx.
 */

import {
  BOLD_MARKER,
  BOLD_ITALIC_MARKER,
  CODE_BLOCK_MARKER,
  CODE_MARKER,
  INLINE_MARKERS,
  ITALIC_MARKER,
  LEGACY_INLINE_RE,
  LIST_INDENT,
  continuation,
  MENTION_TOKEN_RE,
  buildMentionToken,
  escapeRichText,
  escapeRichTextV3,
  findUnescapedMarker,
  formatListLine,
  isCodeFence,
  parseLegacyListLine,
  parseListLine,
  unescapeRichText,
  unescapeRichTextV3,
} from "./richTextMarkers";
import type { ListType, ParsedListLine } from "./richTextMarkers";
import type { MessageBodyFormat } from "./chatTypes";

// ── ProseMirror node shape ────────────────────────────────────────────────────

/** Minimal ProseMirror node type — no runtime dep on @tiptap/core needed. */
export interface TTNode {
  type?: string;
  text?: string;
  marks?: Array<{ type: string }>;
  attrs?: Record<string, unknown>;
  content?: TTNode[];
}

export type CodecFormat = "v2" | "v3";

// ── Inline mark application ───────────────────────────────────────────────────

/**
 * Applies inline marks to a text string.
 *
 * Code is exclusive in the configured TipTap schema. Bold and italic combine.
 */
export function applyMarks(
  text: string,
  marks: Array<{ type: string }>,
  format: CodecFormat = "v2",
): string {
  const types = new Set(marks.map((m) => m.type));
  const escaped = format === "v3" ? escapeRichTextV3(text) : escapeRichText(text);
  if (types.has("code")) return CODE_MARKER + escaped + CODE_MARKER;
  if (types.has("bold") && types.has("italic"))
    return BOLD_ITALIC_MARKER + escaped + BOLD_ITALIC_MARKER;
  if (types.has("bold")) return BOLD_MARKER + escaped + BOLD_MARKER;
  if (types.has("italic")) return ITALIC_MARKER + escaped + ITALIC_MARKER;
  return escaped;
}

// ── Inline serializer ─────────────────────────────────────────────────────────

function serializeMention(node: TTNode): string {
  const mentionType = node.attrs?.mentionType;
  const id = node.attrs?.id;
  const label = node.attrs?.label;
  if (
    (mentionType !== "user" && mentionType !== "channel" && mentionType !== "all") ||
    !id ||
    !label
  ) {
    throw new Error("invalid mention node: mentionType, id, and label are required");
  }
  return buildMentionToken(mentionType, String(id), String(label));
}

export function serializeInline(nodes: TTNode[], format: CodecFormat): string {
  return nodes
    .map((n) => {
      if (n.type === "hardBreak") return "\n";
      if (n.type === "mention") {
        if (format !== "v3") throw new Error("mention nodes require body format v3");
        return serializeMention(n);
      }
      if (n.type === "text") return applyMarks(n.text ?? "", n.marks ?? [], format);
      return "";
    })
    .join("");
}

// ── List item serializer ──────────────────────────────────────────────────────

function serializeItemParagraph(block: TTNode, format: CodecFormat, prefix: string) {
  if (block.type === "codeBlock")
    throw new Error("codeBlock inside listItem is not supported by the chat schema");
  return serializeInline(block.content ?? [], format).replaceAll(
    "\n",
    "\n" + prefix + continuation.hardBreak,
  );
}

function isList(node: TTNode) {
  return node.type === "bulletList" || node.type === "orderedList";
}

function serializeItem(item: TTNode, depth: number, format: CodecFormat) {
  const blocks = item.content ?? [];
  const prefix = LIST_INDENT.repeat(depth + 1);
  return blocks
    .map((block, index) => {
      if (isList(block)) {
        const restart = blocks[index - 1]?.type === block.type ? continuation.restart : "";
        return restart + serializeList(block, depth + 1, format);
      }
      const text = serializeItemParagraph(block, format, prefix);
      if (index > 0) return prefix + continuation.paragraph + text;
      // The service trims the body. Keep the space after a final bare marker.
      return text || continuation.empty;
    })
    .join("\n");
}

function textContent(node: TTNode): string {
  if (node.type === "text") return node.text ?? "";
  return (node.content ?? []).map(textContent).join("");
}

function serializeList(node: TTNode, depth: number, format: CodecFormat): string {
  const type: ListType = node.type === "orderedList" ? "ol" : "ul";
  const requestedStart = Number(node.attrs?.start ?? 1);
  const start = Number.isSafeInteger(requestedStart) ? requestedStart : 1;
  return (node.content ?? [])
    .map((item, index) =>
      formatListLine(type, depth, index, serializeItem(item, depth, format), start),
    )
    .join("\n");
}

// ── Block serializer ──────────────────────────────────────────────────────────

function serializeBlock(node: TTNode, format: CodecFormat): string {
  switch (node.type) {
    case "codeBlock":
      return (
        CODE_BLOCK_MARKER +
        "\n" +
        (format === "v3"
          ? escapeRichTextV3(textContent(node))
          : escapeRichText(textContent(node))) +
        "\n" +
        CODE_BLOCK_MARKER
      );
    case "bulletList":
    case "orderedList":
      return serializeList(node, 0, format);
    default:
      // Leading whitespace in an italic run ("* text*") resembles a bullet.
      return serializeInline(node.content ?? [], format)
        .split("\n")
        .map((line) => (parseListLine(line) ? continuation.literal + line : line))
        .join("\n");
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Serializes a TipTap/ProseMirror JSON document to the Markdown string
 * stored in body_text.
 */
export function tiptapDocToMarkdown(doc: TTNode, format: CodecFormat): string {
  return (doc.content ?? [])
    .map((node, index, blocks) => {
      const restart = isList(node) && blocks[index - 1]?.type === node.type;
      return (restart ? continuation.restart : "") + serializeBlock(node, format);
    })
    .join("\n");
}

// ── Stored body → TipTap document ────────────────────────────────────────────

function textNode(text: string, marks: Array<{ type: string }> = []): TTNode[] {
  return text ? [{ type: "text", text, ...(marks.length ? { marks } : {}) }] : [];
}

function markerMarks(type: string): Array<{ type: string }> {
  if (type === "boldItalic") return [{ type: "bold" }, { type: "italic" }];
  return [{ type }];
}

function legacyInline(text: string): TTNode[] {
  return text.split(LEGACY_INLINE_RE).flatMap((chunk) => {
    if (!chunk) return [];
    if (chunk.startsWith(BOLD_MARKER) && chunk.endsWith(BOLD_MARKER))
      return textNode(chunk.slice(2, -2), [{ type: "bold" }]);
    if (chunk.startsWith(CODE_MARKER) && chunk.endsWith(CODE_MARKER))
      return textNode(chunk.slice(1, -1), [{ type: "code" }]);
    if (chunk.startsWith(ITALIC_MARKER) && chunk.endsWith(ITALIC_MARKER))
      return textNode(chunk.slice(1, -1), [{ type: "italic" }]);
    return textNode(chunk);
  });
}

function readInlineToken(text: string, index: number, format: CodecFormat) {
  if (format === "v3" && text.startsWith("@[", index)) {
    const mention = MENTION_TOKEN_RE.exec(text.slice(index));
    if (mention) {
      const attrs = {
        label: unescapeRichTextV3(mention[1]),
        mentionType: mention[2].toLowerCase(),
        id: mention[3].toLowerCase(),
      };
      return { node: { type: "mention", attrs }, next: index + mention[0].length };
    }
  }
  const opening = INLINE_MARKERS.find(({ marker }) => text.startsWith(marker, index));
  if (!opening) return null;
  const start = index + opening.marker.length;
  const end = findUnescapedMarker(text, opening.marker, start);
  if (end <= start) return null;
  const unescape = format === "v3" ? unescapeRichTextV3 : unescapeRichText;
  return {
    node: {
      type: "text",
      text: unescape(text.slice(start, end)),
      marks: markerMarks(opening.type),
    },
    next: end + opening.marker.length,
  };
}

function canonicalInline(text: string, format: CodecFormat): TTNode[] {
  const nodes: TTNode[] = [];
  const unescape = format === "v3" ? unescapeRichTextV3 : unescapeRichText;
  let plainStart = 0;
  let index = 0;
  while (index < text.length) {
    if (text[index] === "\\") {
      index += 2;
      continue;
    }
    const token = readInlineToken(text, index, format);
    if (!token) {
      index++;
      continue;
    }
    nodes.push(...textNode(unescape(text.slice(plainStart, index))), token.node);
    index = plainStart = token.next;
  }
  nodes.push(...textNode(unescape(text.slice(plainStart))));
  return nodes;
}

function parseInline(text: string, format: MessageBodyFormat): TTNode[] {
  return format === "v1" ? legacyInline(text) : canonicalInline(text, format);
}

function extendItem(blocks: TTNode[], line: string, depth: number, format: MessageBodyFormat) {
  if (format === "v1") return false;
  const prefix = LIST_INDENT.repeat(depth + 1);
  if (line.startsWith(prefix + continuation.paragraph)) {
    const text = line.slice(prefix.length + continuation.paragraph.length);
    blocks.push({ type: "paragraph", content: parseInline(text, format) });
    return true;
  }
  const last = blocks.at(-1);
  if (last?.type !== "paragraph" || !line.startsWith(prefix + continuation.hardBreak)) return false;
  const text = line.slice(prefix.length + continuation.hardBreak.length);
  last.content!.push({ type: "hardBreak" }, ...parseInline(text, format));
  return true;
}

function readItem(
  lines: string[],
  index: number,
  item: ParsedListLine,
  format: MessageBodyFormat,
): [TTNode, number] {
  const parseLine = format === "v1" ? parseLegacyListLine : parseListLine;
  const text = format !== "v1" && item.text === continuation.empty ? "" : item.text;
  const blocks: TTNode[] = [{ type: "paragraph", content: parseInline(text, format) }];
  index++;
  while (index < lines.length) {
    if (extendItem(blocks, lines[index], item.depth, format)) {
      index++;
      continue;
    }
    const nested = parseLine(lines[index]);
    if (!nested || nested.depth <= item.depth) break;
    const [child, next] = parseList(lines, index, nested, format);
    blocks.push(child);
    index = next;
  }
  return [{ type: "listItem", content: blocks }, index];
}

function parseList(
  lines: string[],
  index: number,
  first: ParsedListLine,
  format: MessageBodyFormat,
): [TTNode, number] {
  const parseLine = format === "v1" ? parseLegacyListLine : parseListLine;
  const items: TTNode[] = [];
  let line: ParsedListLine | null = first;
  do {
    const [item, next] = readItem(lines, index, line, format);
    items.push(item);
    index = next;
    line = index < lines.length ? parseLine(lines[index]) : null;
  } while (line && line.depth === first.depth && line.type === first.type && !line.restart);

  const list: TTNode = { type: first.type === "ol" ? "orderedList" : "bulletList", content: items };
  if (first.type === "ol") list.attrs = { start: format === "v1" ? 1 : first.index };
  return [list, index];
}

function readCode(lines: string[], index: number, format: MessageBodyFormat): [TTNode, number] {
  const code: string[] = [];
  index++;
  while (index < lines.length && !isCodeFence(lines[index])) code.push(lines[index++]);
  const unescape = format === "v3" ? unescapeRichTextV3 : unescapeRichText;
  const text = code.join("\n");
  return [
    { type: "codeBlock", content: textNode(format === "v1" ? text : unescape(text)) },
    index + 1,
  ];
}

/** Decodes the persisted rich-text grammar into the shared TipTap schema. */
export function richTextToTiptapDoc(text: string, format: MessageBodyFormat): TTNode {
  const lines = text.split("\n");
  const content: TTNode[] = [];
  const parseLine = format === "v1" ? parseLegacyListLine : parseListLine;
  let index = 0;

  while (index < lines.length) {
    if (isCodeFence(lines[index])) {
      const [block, next] = readCode(lines, index, format);
      content.push(block);
      index = next;
      continue;
    }
    const listLine = parseLine(lines[index]);
    if (listLine) {
      const [list, next] = parseList(lines, index, listLine, format);
      content.push(list);
      index = next;
      continue;
    }
    const line = lines[index];
    const plain =
      format !== "v1" && line.startsWith(continuation.literal)
        ? line.slice(continuation.literal.length)
        : line;
    content.push({ type: "paragraph", content: parseInline(plain, format) });
    index++;
  }
  return { type: "doc", content };
}
