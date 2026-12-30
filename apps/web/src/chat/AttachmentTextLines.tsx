import {
  memo,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";

import HighlightedText from "../search/HighlightedText";
import {
  toTextBlocks,
  type TextBlock as Block,
  type TextMatch,
  type TextRow,
} from "./attachmentText";
import type { TextView } from "./useTextView";
import "./AttachmentTextLines.css";

interface Props {
  scrollerRef: RefObject<HTMLDivElement | null>;
  rows: readonly TextRow[];
  view: TextView;
  query: string;
  match: TextMatch | undefined;
}

/**
 * All of the text is in the page, in blocks that the browser only lays out when
 * they come close to the screen. A virtual list would be lighter, and would lose
 * the selection, the copy and the screen reader at its edges.
 */
export function AttachmentTextLines({ scrollerRef, rows, view, query, match }: Props) {
  const blocks = useMemo(() => toTextBlocks(rows), [rows]);
  const near = useNearBlocks(scrollerRef, query !== "");

  return (
    <div
      ref={scrollerRef}
      className={classes({ "text-lines--wrap": view.wrap, "text-lines--numbers": view.numbers })}
      style={
        {
          "--text-zoom": view.zoom,
          "--text-digits": String(rows.at(-1)?.line).length,
        } as CSSProperties
      }
      role="region"
      aria-label="Conteúdo do arquivo"
      tabIndex={0}
      onKeyDown={onTextKey}
    >
      {blocks.map((block, index) => {
        const matchRow = match ? match.row - block.start : -1;
        const holdsMatch = matchRow >= 0 && matchRow < block.rows.length;
        return (
          <TextBlock
            key={block.start}
            index={index}
            block={block}
            query={holdsMatch || near.has(index) ? query : ""}
            match={holdsMatch ? match : undefined}
          />
        );
      })}
    </div>
  );
}

function classes(modifiers: Record<string, boolean>): string {
  const active = Object.keys(modifiers).filter((name) => modifiers[name]);
  return ["text-lines", ...active].join(" ");
}

function onTextKey(event: KeyboardEvent<HTMLElement>) {
  const text = event.currentTarget;
  if (event.key.toLowerCase() === "a" && (event.ctrlKey || event.metaKey)) {
    // All of the file, and not the conversation behind it.
    event.preventDefault();
    window.getSelection()?.selectAllChildren(text);
  } else if (event.key === "End") {
    // The height is a guess until the last block is laid out: go to the line itself.
    event.preventDefault();
    text.lastElementChild?.lastElementChild?.scrollIntoView({ block: "end" });
  }
}

/** The blocks on the screen or next to it: only they need their results marked. */
function useNearBlocks(scrollerRef: RefObject<HTMLElement | null>, active: boolean) {
  const [near, setNear] = useState<ReadonlySet<number>>(new Set());

  useEffect(() => {
    const root = scrollerRef.current;
    if (!active || !root) return;
    const observer = new IntersectionObserver(
      (entries) =>
        setNear((current) => {
          const next = new Set(current);
          for (const { target, isIntersecting } of entries) {
            const block = Number((target as HTMLElement).dataset.block);
            if (isIntersecting) next.add(block);
            else next.delete(block);
          }
          return next;
        }),
      { root, rootMargin: "100% 0px" },
    );
    for (const block of root.children) observer.observe(block);
    return () => observer.disconnect();
  }, [active, scrollerRef]);

  return near;
}

interface TextBlockProps {
  index: number;
  block: Block;
  query: string;
  match: TextMatch | undefined;
}

const TextBlock = memo(function TextBlock({ index, block, query, match }: TextBlockProps) {
  const matchRow = match && match.row - block.start;
  return (
    <div
      className="text-lines__block"
      data-block={index}
      style={
        {
          "--text-rows": block.rows.length,
          "--text-wrapped-rows": block.wrappedRows,
        } as CSSProperties
      }
    >
      {block.rows.map((row, position) => (
        <div
          key={position}
          className={
            row.continued ? "text-lines__row text-lines__row--continued" : "text-lines__row"
          }
          data-line={row.line}
        >
          {rowContent(row.text, query, position === matchRow ? match?.nth : undefined)}
        </div>
      ))}
    </div>
  );
});

function rowContent(text: string, query: string, nth: number | undefined): ReactNode {
  // An empty row still takes the height of a line, and is copied as one.
  if (!query || !text) return text || "\n";
  return (
    <HighlightedText text={text} query={query} className="document-reader__match" current={nth} />
  );
}
