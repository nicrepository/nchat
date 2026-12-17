/**
 * XSS-safe renderer for the canonical chat grammar in richTextMarkers.ts.
 * Strings remain React text nodes; HTML is never interpreted here.
 */

import { Fragment } from "react";
import type { ReactNode } from "react";
import { richTextToTiptapDoc, type TTNode } from "./tiptapSerializer";
import { findAutolinks } from "./autolink";
import type { MessageBodyFormat } from "./chatTypes";
import { LINK_BLOCKED_MARKER, linkForText, type MessageLink } from "./messageLinks";
import MessageLinkSpan, { BlockedLinkChip } from "./MessageLinkSpan";
import { renderExtendedMarkdown } from "./markdownRenderer";
import MentionSpan, { type MentionInteraction } from "./MentionSpan";
import type { WebhookMention } from "./webhookMentions";

export type { MentionInteraction } from "./MentionSpan";

/**
 * The link entities and the interstitial callback, threaded through the
 * renderer as one value so the recursion over lists does not grow a parameter
 * per feature.
 */
export interface LinkRendering {
  links: readonly MessageLink[];
  onOpenUnverified?: (link: MessageLink, trigger: HTMLElement) => void;
}

/**
 * Splits one plain text run into text and link spans (issue #807).
 *
 * The scanner locates URL-looking spans in the text; it decides nothing. Each
 * span is looked up in the server's link entities by its exact text, and drawn
 * the way the entity says — anchor, interstitial button, pending note. A span
 * the server did not describe stays literal text: under-linking is the accepted
 * direction, over-linking to an address nobody checked is the one that must
 * not happen. The blocked marker the server substituted for a condemned URL is
 * drawn as the blocked chip.
 *
 * Applied to every text run — plain, bold, italic, bold-italic — through
 * renderInlineText. A URL inside an inline `code` span or a fenced code block
 * is a *different* token type and never reaches here.
 *
 * Nothing is fetched. The text is a React child and the href a React attribute,
 * so both are escaped by React. There is no `dangerouslySetInnerHTML` anywhere
 * in this file.
 */
function linkifyPlain(text: string, keyPrefix: string, rendering: LinkRendering): ReactNode {
  const parts: ReactNode[] = [];
  let cursor = 0;
  const emit = (end: number) => {
    if (end > cursor)
      parts.push(...withBlockedChips(text.slice(cursor, end), `${keyPrefix}-t${cursor}`));
  };
  findAutolinks(text).forEach((span, index) => {
    const link = linkForText(rendering.links, span.href);
    if (!link) return;
    emit(span.start);
    parts.push(
      <MessageLinkSpan
        key={`${keyPrefix}-a${index}`}
        link={link}
        text={span.href}
        onOpenUnverified={rendering.onOpenUnverified}
      />,
    );
    cursor = span.end;
  });
  emit(text.length);
  return parts.length === 1 && typeof parts[0] === "string" ? (
    parts[0]
  ) : (
    <Fragment key={`${keyPrefix}-link`}>{parts}</Fragment>
  );
}

/** Text with every blocked marker replaced by the chip. */
function withBlockedChips(text: string, keyPrefix: string): ReactNode[] {
  if (!text.includes(LINK_BLOCKED_MARKER)) return [text];
  return text
    .split(LINK_BLOCKED_MARKER)
    .flatMap((piece, index) =>
      index === 0 ? [piece] : [<BlockedLinkChip key={`${keyPrefix}-b${index}`} />, piece],
    );
}

/**
 * One pipeline for every run of text a link may appear in: plain text and the
 * text inside bold, italic and bold-italic all go through the same
 * segmentation, so an emphasised URL is the same span — same entity, same
 * anchor or interstitial, same chip — as a plain one, only wrapped. Without
 * link entities the text is drawn as is. Inline code is not a text run here:
 * it keeps its literal content, deliberately.
 */
function renderInlineText(text: string, keyPrefix: string, rendering?: LinkRendering): ReactNode {
  return rendering ? linkifyPlain(text, keyPrefix, rendering) : text;
}

function renderInline(
  node: TTNode,
  key: string,
  { links, mention }: RichTextRendererProps,
): ReactNode {
  if (node.type === "hardBreak") return <br key={key} />;
  if (node.type === "mention") {
    const { label, mentionType, id } = node.attrs!;
    if (mentionType === "user" || mentionType === "channel" || mentionType === "all")
      return (
        <MentionSpan
          key={key}
          mentionToken={{ text: String(label), mentionType, id: String(id) }}
          mention={mention}
        />
      );
  }
  return renderMarkedText(node, key, links);
}

function renderMarkedText(node: TTNode, key: string, links?: LinkRendering) {
  const text = node.text ?? "";
  const marks = node.marks?.map((mark) => mark.type);
  if (marks?.includes("code"))
    return (
      <code key={key} className="rtr-inline-code">
        {text}
      </code>
    );
  const plain = renderInlineText(text, key, links);
  const content = marks?.includes("italic") ? <em key={key}>{plain}</em> : plain;
  return marks?.includes("bold") ? <strong key={key}>{content}</strong> : content;
}

function renderList(list: TTNode, key: string, props: RichTextRendererProps): ReactNode {
  const items = list.content?.map((item, index) => (
    <li key={index}>{renderBlocks(item.content ?? [], props)}</li>
  ));
  return list.type === "bulletList" ? (
    <ul key={key} className="rtr-list">
      {items}
    </ul>
  ) : (
    <ol key={key} className="rtr-list" start={Number(list.attrs?.start)}>
      {items}
    </ol>
  );
}

function renderBlocks(blocks: TTNode[], props: RichTextRendererProps): ReactNode {
  return blocks.map((block, index) => {
    if (block.type === "codeBlock") {
      return (
        <pre key={index} className="rtr-code-block">
          <code>{block.content?.[0]?.text}</code>
        </pre>
      );
    }
    if (block.type !== "paragraph") return renderList(block, String(index), props);
    return (
      <Fragment key={index}>
        {blocks[index - 1]?.type === "paragraph" && <br />}
        {block.content?.map((node, i) => renderInline(node, String(i), props))}
      </Fragment>
    );
  });
}

export interface RichTextRendererProps {
  text: string;
  bodyFormat?: MessageBodyFormat;
  /**
   * The server's link entities for this body (issue #807), and the callback an
   * unverified link opens the interstitial with.
   *
   * **Absent by default, and that default is the point.** A URL is drawn as a
   * link only when the server described it, so a new call site — a quote
   * preview, a reference card, an edit history entry — renders URLs as plain
   * text until somebody deliberately passes the entities the server sent for
   * that surface. Nothing is ever derived from `message.status` or from the
   * text itself.
   */
  links?: LinkRendering;
  /**
   * Enables the "click a mention to open a DM" affordance (issue #795).
   * Omitted by default for the same reason as `links`: only a caller that
   * actually wants mention navigation (the primary message body, not a
   * quote/reference/edit-history preview) should opt in.
   */
  mention?: MentionInteraction;
  /**
   * Opt-in for incoming integration bodies and webhook rich cards (issue #1322)
   * where Markdown `[label](url)`, headings, tables, blockquotes, checklists,
   * strikethrough, and horizontal rules render directly after strict scheme
   * sanitization. Disabled by default so #807 and #1323 remain authoritative
   * for human messages.
   */
  allowMarkdownLinks?: boolean;
  /**
   * Server-validated mentions for incoming integration messages (issue #1341).
   * Only tokens present here render as highlighted mention chips in v2 bodies;
   * any unvalidated or malformed mention marker degrades to plain `@label`.
   */
  validatedMentions?: readonly WebhookMention[];
}

export default function RichTextRenderer(props: RichTextRendererProps) {
  if (!props.text) return null;
  if (props.allowMarkdownLinks) {
    return renderExtendedMarkdown(
      props.text,
      props.bodyFormat ?? "v1",
      props.links,
      props.mention,
      props.validatedMentions,
    );
  }
  const doc = richTextToTiptapDoc(props.text, props.bodyFormat ?? "v1");
  return <>{renderBlocks(doc.content ?? [], props)}</>;
}
