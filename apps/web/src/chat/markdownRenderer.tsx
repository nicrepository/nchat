/**
 * Extended XSS-safe Markdown renderer for incoming webhook messages and rich
 * cards (issue #1322 Phase 1 & Phase 2).
 *
 * Kept separate from the TipTap-synced message path so user messages preserve
 * #1323 formatting round-trips and #807 server-authoritative link safety.
 */

import { Fragment } from "react";
import type { ReactNode } from "react";
import {
  BOLD_MARKER,
  CODE_MARKER,
  INLINE_MARKERS,
  ITALIC_MARKER,
  LEGACY_INLINE_RE,
  STRIKE_MARKER,
  findUnescapedMarker,
  isCodeFence,
  parseLegacyListLine,
  parseListLine,
  unescapeRichText,
  unescapeRichTextV3,
} from "./richTextMarkers";
import type { InlineMarkerType, ListType } from "./richTextMarkers";
import { findAutolinks } from "./autolink";
import type { MessageBodyFormat } from "./chatTypes";
import { linkForText, type MessageLink } from "./messageLinks";
import MessageLinkSpan from "./MessageLinkSpan";
import {
  isBlockquoteLine,
  isTableStart,
  parseBlockquote,
  parseChecklistItem,
  parseHeading,
  parseHorizontalRule,
  parseTable,
  type MarkdownExtraBlock,
} from "./markdownBlocks";
import { parseMarkdownLinkAt, sanitizeMarkdownHref } from "./markdownSafety";
import MentionSpan, { type MentionInteraction } from "./MentionSpan";
import type { WebhookMention, WebhookMentionType } from "./webhookMentions";

export interface ExtendedLinkRendering {
  links: readonly MessageLink[];
  onOpenUnverified?: (link: MessageLink, trigger: HTMLElement) => void;
}

type InlineToken =
  | string
  | { type: InlineMarkerType | "strike"; text: string }
  | { type: "mdLink"; label: string; url: string; raw: string }
  | { type: "mention"; mentionType: WebhookMentionType; id: string; label: string };

const MENTION_TARGET_PREFIX = "](mention:";

const unescapeForFormat = (text: string, format: "v2" | "v3"): string =>
  format === "v3" ? unescapeRichTextV3(text) : unescapeRichText(text);

function buildValidatedMentionMap(
  mentions?: readonly WebhookMention[],
): ReadonlyMap<string, WebhookMention> | undefined {
  if (!mentions || mentions.length === 0) return undefined;
  const map = new Map<string, WebhookMention>();
  for (const item of mentions) {
    map.set(`${item.type}:${item.id.toLowerCase()}`, item);
  }
  return map;
}

function findUnescapedLineChar(text: string, target: string, from: number): number {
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

function findLineChar(text: string, target: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") return -1;
    if (ch === target) return i;
  }
  return -1;
}

function matchMentionToken(
  text: string,
  index: number,
  validatedMap?: ReadonlyMap<string, WebhookMention>,
): { token: InlineToken; nextIndex: number } | null {
  if (!text.startsWith("@[", index)) return null;
  const closeBracket = findUnescapedLineChar(text, "]", index + 2);
  if (closeBracket <= index + 2 || !text.startsWith(MENTION_TARGET_PREFIX, closeBracket)) {
    return null;
  }
  const targetStart = closeBracket + MENTION_TARGET_PREFIX.length;
  const closeParen = findLineChar(text, ")", targetStart);
  if (closeParen < targetStart) return null;

  const rawLabel = text.slice(index + 2, closeBracket);
  if (!rawLabel.trim()) return null;

  const target = text.slice(targetStart, closeParen);
  const sep = target.indexOf(":");
  const key = sep > 0 ? `${target.slice(0, sep)}:${target.slice(sep + 1).toLowerCase()}` : "";
  const validated = key ? validatedMap?.get(key) : undefined;
  if (validated) {
    return {
      token: {
        type: "mention",
        mentionType: validated.type,
        id: validated.id,
        label: validated.label,
      },
      nextIndex: closeParen + 1,
    };
  }
  return {
    token: `@${unescapeRichTextV3(rawLabel)}`,
    nextIndex: closeParen + 1,
  };
}

function matchStrikeToken(
  text: string,
  index: number,
  unescape: (value: string) => string,
): { token: InlineToken; nextIndex: number } | null {
  if (!text.startsWith(STRIKE_MARKER, index)) return null;
  const start = index + STRIKE_MARKER.length;
  const closing = findUnescapedMarker(text, STRIKE_MARKER, start);
  if (closing <= start) return null;
  return {
    token: { type: "strike", text: unescape(text.slice(start, closing)) },
    nextIndex: closing + STRIKE_MARKER.length,
  };
}

function matchMarkerToken(
  text: string,
  index: number,
  unescape: (value: string) => string,
): { token: InlineToken; nextIndex: number } | null {
  const opening = INLINE_MARKERS.find(({ marker }) => text.startsWith(marker, index));
  if (!opening) return null;
  const start = index + opening.marker.length;
  const closing = findUnescapedMarker(text, opening.marker, start);
  if (closing <= start) return null;
  return {
    token: { type: opening.type, text: unescape(text.slice(start, closing)) },
    nextIndex: closing + opening.marker.length,
  };
}

function matchMdLinkToken(
  text: string,
  index: number,
  unescape: (value: string) => string,
): { token: InlineToken; nextIndex: number } | null {
  const mdLink = parseMarkdownLinkAt(text, index);
  if (!mdLink) return null;
  const raw = text.slice(index, index + mdLink.length);
  return {
    token: { type: "mdLink", label: unescape(mdLink.label), url: mdLink.url, raw },
    nextIndex: index + mdLink.length,
  };
}

function tokenizePlainExtras(
  text: string,
  validatedMap?: ReadonlyMap<string, WebhookMention>,
): InlineToken[] {
  const tokens: InlineToken[] = [];
  let plain = "";
  let i = 0;
  const identity = (s: string) => s;
  const flush = () => {
    if (plain) tokens.push(plain);
    plain = "";
  };
  while (i < text.length) {
    const matched =
      matchMentionToken(text, i, validatedMap) ??
      matchStrikeToken(text, i, identity) ??
      matchMdLinkToken(text, i, identity);
    if (matched) {
      flush();
      tokens.push(matched.token);
      i = matched.nextIndex;
      continue;
    }
    plain += text[i++];
  }
  flush();
  return tokens;
}

function tokenizeV1Inline(
  text: string,
  validatedMap?: ReadonlyMap<string, WebhookMention>,
): InlineToken[] {
  return text.split(LEGACY_INLINE_RE).flatMap((chunk): InlineToken[] => {
    if (!chunk) return [];
    if (chunk.startsWith(BOLD_MARKER) && chunk.endsWith(BOLD_MARKER))
      return [{ type: "bold", text: chunk.slice(BOLD_MARKER.length, -BOLD_MARKER.length) }];
    if (chunk.startsWith(CODE_MARKER) && chunk.endsWith(CODE_MARKER))
      return [{ type: "code", text: chunk.slice(CODE_MARKER.length, -CODE_MARKER.length) }];
    if (chunk.startsWith(ITALIC_MARKER) && chunk.endsWith(ITALIC_MARKER))
      return [{ type: "italic", text: chunk.slice(ITALIC_MARKER.length, -ITALIC_MARKER.length) }];
    return tokenizePlainExtras(chunk, validatedMap);
  });
}

function tokenizeCanonicalInline(
  text: string,
  format: "v2" | "v3",
  validatedMap?: ReadonlyMap<string, WebhookMention>,
): InlineToken[] {
  const tokens: InlineToken[] = [];
  let plain = "";
  let i = 0;
  const unescape = (s: string) => unescapeForFormat(s, format);
  const flushPlain = () => {
    if (plain) tokens.push(unescapeForFormat(plain, format));
    plain = "";
  };
  while (i < text.length) {
    if (text[i] === "\\" && i + 1 < text.length) {
      plain += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    const matched =
      matchMentionToken(text, i, validatedMap) ??
      matchMdLinkToken(text, i, unescape) ??
      matchStrikeToken(text, i, unescape) ??
      matchMarkerToken(text, i, unescape);
    if (matched) {
      flushPlain();
      tokens.push(matched.token);
      i = matched.nextIndex;
      continue;
    }
    plain += text[i++];
  }
  flushPlain();
  return tokens;
}

const tokenizeInline = (
  text: string,
  format: MessageBodyFormat,
  validatedMap?: ReadonlyMap<string, WebhookMention>,
): InlineToken[] =>
  format === "v1"
    ? tokenizeV1Inline(text, validatedMap)
    : tokenizeCanonicalInline(text, format, validatedMap);

function linkifySafePlain(text: string, keyPrefix: string): ReactNode {
  const spans = findAutolinks(text);
  if (spans.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  spans.forEach((span, index) => {
    const safeHref = sanitizeMarkdownHref(span.href);
    if (!safeHref) return;
    if (span.start > cursor) parts.push(text.slice(cursor, span.start));
    parts.push(
      <a
        key={`${keyPrefix}-md${index}`}
        className="rtr-link"
        href={safeHref}
        target="_blank"
        rel="noopener noreferrer"
        title={safeHref}
      >
        {span.href}
      </a>,
    );
    cursor = span.end;
  });
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts.length === 1 && typeof parts[0] === "string" ? (
    parts[0]
  ) : (
    <Fragment key={`${keyPrefix}-mdwrap`}>{parts}</Fragment>
  );
}

function renderMarkdownLinkToken(
  token: Extract<InlineToken, { type: "mdLink" }>,
  key: string,
  rendering?: ExtendedLinkRendering,
): ReactNode {
  if (rendering) {
    const entity = linkForText(rendering.links, token.url);
    if (entity) {
      return (
        <MessageLinkSpan
          key={key}
          link={entity}
          text={token.label}
          onOpenUnverified={rendering.onOpenUnverified}
        />
      );
    }
  }
  const safeHref = sanitizeMarkdownHref(token.url);
  if (!safeHref) return token.raw;
  return (
    <a
      key={key}
      className="rtr-link"
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      title={safeHref}
    >
      {token.label}
    </a>
  );
}

function renderFormattedRun(text: string, keyPrefix: string, ctx: RenderContext): ReactNode {
  if (!text.includes("@[") || !text.includes(MENTION_TARGET_PREFIX)) {
    return linkifySafePlain(text, keyPrefix);
  }
  const parts: ReactNode[] = [];
  let plain = "";
  let i = 0;
  const flush = () => {
    if (plain) parts.push(linkifySafePlain(plain, `${keyPrefix}-p${i}`));
    plain = "";
  };
  while (i < text.length) {
    const matched = matchMentionToken(text, i, ctx.validatedMentionMap);
    if (matched) {
      flush();
      if (typeof matched.token === "string") {
        plain += matched.token;
      } else if (matched.token.type === "mention") {
        parts.push(
          <MentionSpan
            key={`${keyPrefix}-m${i}`}
            mentionToken={{
              text: matched.token.label,
              mentionType: matched.token.mentionType,
              id: matched.token.id,
            }}
            mention={ctx.mention}
          />,
        );
      }
      i = matched.nextIndex;
      continue;
    }
    plain += text[i++];
  }
  flush();
  return parts.length === 1 ? parts[0] : <Fragment key={`${keyPrefix}-wrap`}>{parts}</Fragment>;
}

function renderSingleToken(token: InlineToken, key: string, ctx: RenderContext): ReactNode {
  if (typeof token === "string") return linkifySafePlain(token, key);
  if (token.type === "mention") {
    return (
      <MentionSpan
        key={key}
        mentionToken={{ text: token.label, mentionType: token.mentionType, id: token.id }}
        mention={ctx.mention}
      />
    );
  }
  if (token.type === "mdLink") return renderMarkdownLinkToken(token, key, ctx.links);
  if (token.type === "code") {
    return (
      <code key={key} className="rtr-inline-code">
        {token.text}
      </code>
    );
  }
  const inner = renderFormattedRun(token.text, key, ctx);
  if (token.type === "bold") return <strong key={key}>{inner}</strong>;
  if (token.type === "boldItalic")
    return (
      <strong key={key}>
        <em>{inner}</em>
      </strong>
    );
  if (token.type === "strike")
    return (
      <del key={key} className="rtr-strike">
        {inner}
      </del>
    );
  return <em key={key}>{inner}</em>;
}

interface ListItemBlock {
  text: string;
  children: ListBlock[];
}

interface ListBlock {
  type: ListType;
  start: number;
  items: ListItemBlock[];
}

type Block =
  | { type: "code"; content: string }
  | ListBlock
  | MarkdownExtraBlock
  | { type: "para"; lines: string[] };

function parseCodeFence(lines: string[], i: number, format: MessageBodyFormat): [Block, number] {
  const codeLines: string[] = [];
  i++;
  while (i < lines.length && !isCodeFence(lines[i])) codeLines.push(lines[i++]);
  if (i < lines.length) i++;
  const content = codeLines.join("\n");
  return [
    {
      type: "code",
      content:
        format === "v3"
          ? unescapeRichTextV3(content)
          : format === "v2"
            ? unescapeRichText(content)
            : content,
    },
    i,
  ];
}

function parseListBlock(
  lines: string[],
  i: number,
  depth: number,
  type: ListType,
  format: MessageBodyFormat,
): [ListBlock, number] {
  const items: ListItemBlock[] = [];
  const parseLine = format === "v1" ? parseLegacyListLine : parseListLine;
  const first = parseLine(lines[i]);
  const start = format === "v1" || !first ? 1 : first.index;

  while (i < lines.length) {
    const line = parseLine(lines[i]);
    if (!line || line.depth < depth) break;
    if (line.depth > depth) {
      const lastItem = items.at(-1);
      if (!lastItem) break;
      const [child, next] = parseListBlock(lines, i, line.depth, line.type, format);
      lastItem.children.push(child);
      i = next;
      continue;
    }
    if (line.type !== type) break;
    items.push({ text: line.text, children: [] });
    i++;
  }

  return [{ type, start, items }, i];
}

function isBlockBoundary(lines: string[], i: number, format: MessageBodyFormat): boolean {
  const line = lines[i];
  const parseLine = format === "v1" ? parseLegacyListLine : parseListLine;
  return Boolean(
    isCodeFence(line) ||
    parseHorizontalRule(line) ||
    parseHeading(line) ||
    isBlockquoteLine(line) ||
    isTableStart(lines, i) ||
    parseLine(line),
  );
}

function parseParagraph(
  lines: string[],
  i: number,
  format: MessageBodyFormat,
): [{ type: "para"; lines: string[] }, number] {
  const paraLines: string[] = [];
  while (i < lines.length && !isBlockBoundary(lines, i, format)) {
    paraLines.push(lines[i++]);
  }
  return [{ type: "para", lines: paraLines }, i];
}

function matchSpecialBlock(
  lines: string[],
  i: number,
  format: MessageBodyFormat,
): [Block, number] | null {
  if (isCodeFence(lines[i])) return parseCodeFence(lines, i, format);
  const hr = parseHorizontalRule(lines[i]);
  if (hr) return [hr, i + 1];
  const heading = parseHeading(lines[i]);
  if (heading) return [heading, i + 1];
  const quote = parseBlockquote(lines, i);
  if (quote) return quote;
  const table = parseTable(lines, i);
  if (table) return table;
  const listLine = (format === "v1" ? parseLegacyListLine : parseListLine)(lines[i]);
  return listLine ? parseListBlock(lines, i, listLine.depth, listLine.type, format) : null;
}

function parseBlocks(text: string, format: MessageBodyFormat): Block[] {
  const lines = text.split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const special = matchSpecialBlock(lines, i, format);
    if (special) {
      blocks.push(special[0]);
      i = special[1];
      continue;
    }
    const [paragraph, next] = parseParagraph(lines, i, format);
    if (paragraph.lines.some((line) => line.length > 0)) blocks.push(paragraph);
    i = next;
  }

  return blocks;
}

interface RenderContext {
  format: MessageBodyFormat;
  links?: ExtendedLinkRendering;
  mention?: MentionInteraction;
  validatedMentionMap?: ReadonlyMap<string, WebhookMention>;
}

function renderInlineSequence(text: string, keyPrefix: string, ctx: RenderContext): ReactNode[] {
  return tokenizeInline(text, ctx.format, ctx.validatedMentionMap).map((token, index) =>
    renderSingleToken(token, `${keyPrefix}-${index}`, ctx),
  );
}

function renderListItems(
  items: ListItemBlock[],
  listType: ListType,
  keyPrefix: string,
  ctx: RenderContext,
): ReactNode[] {
  return items.map((item, index) => {
    const checklist = listType === "ul" ? parseChecklistItem(item.text) : null;
    const itemKey = `${keyPrefix}-${index}`;
    return (
      <li key={index} className={checklist ? "rtr-checklist-item" : undefined}>
        {checklist ? (
          <>
            <input
              type="checkbox"
              className="rtr-checkbox"
              checked={checklist.checked}
              readOnly
              disabled
              aria-label={checklist.checked ? "Item concluído" : "Item pendente"}
            />
            <span>{renderInlineSequence(checklist.text, itemKey, ctx)}</span>
          </>
        ) : (
          renderInlineSequence(item.text, itemKey, ctx)
        )}
        {item.children.map((child, childIndex) =>
          renderList(child, `${itemKey}-${childIndex}`, ctx),
        )}
      </li>
    );
  });
}

function renderList(block: ListBlock, key: string, ctx: RenderContext): ReactNode {
  const items = renderListItems(block.items, block.type, key, ctx);
  return block.type === "ul" ? (
    <ul key={key} className="rtr-list">
      {items}
    </ul>
  ) : (
    <ol key={key} className="rtr-list" start={block.start}>
      {items}
    </ol>
  );
}

function renderTableBlock(
  block: Extract<Block, { type: "table" }>,
  blockIndex: number,
  ctx: RenderContext,
): ReactNode {
  return (
    <div key={blockIndex} className="rtr-table-wrap">
      <table className="rtr-table">
        <thead>
          <tr>
            {block.headers.map((header, hIdx) => (
              <th key={hIdx}>{renderInlineSequence(header, `${blockIndex}-th-${hIdx}`, ctx)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row, rIdx) => (
            <tr key={rIdx}>
              {row.map((cell, cIdx) => (
                <td key={cIdx}>
                  {renderInlineSequence(cell, `${blockIndex}-td-${rIdx}-${cIdx}`, ctx)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function renderBlock(block: Block, blockIndex: number, ctx: RenderContext): ReactNode {
  switch (block.type) {
    case "code":
      return (
        <pre key={blockIndex} className="rtr-code-block">
          <code>{block.content}</code>
        </pre>
      );
    case "hr":
      return <hr key={blockIndex} className="rtr-hr" />;
    case "heading":
      return (
        <div
          key={blockIndex}
          className={`rtr-heading rtr-heading--h${block.level}`}
          role="heading"
          aria-level={block.level + 2}
        >
          {renderInlineSequence(block.text, `${blockIndex}-h`, ctx)}
        </div>
      );
    case "blockquote":
      return (
        <blockquote key={blockIndex} className="rtr-blockquote">
          {block.lines.map((line, lineIndex, all) => (
            <Fragment key={lineIndex}>
              {renderInlineSequence(line, `${blockIndex}-bq-${lineIndex}`, ctx)}
              {lineIndex < all.length - 1 && <br />}
            </Fragment>
          ))}
        </blockquote>
      );
    case "table":
      return renderTableBlock(block, blockIndex, ctx);
    case "ul":
    case "ol":
      return renderList(block, String(blockIndex), ctx);
    case "para":
      return (
        <Fragment key={blockIndex}>
          {block.lines.map((line, lineIndex, all) => (
            <Fragment key={lineIndex}>
              {renderInlineSequence(line, `${blockIndex}-${lineIndex}`, ctx)}
              {lineIndex < all.length - 1 && <br />}
            </Fragment>
          ))}
        </Fragment>
      );
  }
}

export function renderExtendedMarkdown(
  text: string,
  bodyFormat: MessageBodyFormat,
  links?: ExtendedLinkRendering,
  mention?: MentionInteraction,
  validatedMentions?: readonly WebhookMention[],
): ReactNode {
  const ctx: RenderContext = {
    format: bodyFormat,
    links,
    mention,
    validatedMentionMap: buildValidatedMentionMap(validatedMentions),
  };
  return <>{parseBlocks(text, bodyFormat).map((block, index) => renderBlock(block, index, ctx))}</>;
}
