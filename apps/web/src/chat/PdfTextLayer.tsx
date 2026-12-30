import { memo, useMemo, type CSSProperties, type ReactNode } from "react";

import type { DocumentTextMatch, DocumentTextRun } from "./documentText";
import "./PdfTextLayer.css";

interface Props {
  runs: readonly DocumentTextRun[];
  /** Width of the page over its height. */
  aspectRatio: number;
  matches: readonly DocumentTextMatch[];
  current: DocumentTextMatch | undefined;
}

const MEASURED_FONT_SIZE = 100;
/** Line box of a sans-serif font over its size, so a glyph fills the run's box. */
const LINE_BOX = 1.15;

let measuringContext: CanvasRenderingContext2D | null | undefined;

/** Width of `text` over its font size, in the font the layer is set in. */
function naturalWidth(text: string): number {
  measuringContext ??= document.createElement("canvas").getContext("2d");
  if (!measuringContext) return 0;
  measuringContext.font = `${MEASURED_FONT_SIZE}px sans-serif`;
  return measuringContext.measureText(text).width / MEASURED_FONT_SIZE;
}

/**
 * The box of the run, whatever font the document used: the text is stretched to
 * the width it has in the image. Sizes are relative to the page, so zooming
 * changes no style.
 */
function runStyle(run: DocumentTextRun, aspectRatio: number): CSSProperties {
  const fontSize = run.height / LINE_BOX;
  const natural = naturalWidth(run.text) * fontSize;
  const stretch = natural > 0 ? (run.width * aspectRatio) / natural : 1;
  return {
    left: `${run.left}%`,
    top: `${run.top}%`,
    fontSize: `${fontSize}cqh`,
    lineHeight: LINE_BOX,
    transform: `scaleX(${stretch})`,
  };
}

interface Mark {
  start: number;
  end: number;
  current: boolean;
}

function marksByRun(
  matches: readonly DocumentTextMatch[],
  current: DocumentTextMatch | undefined,
): ReadonlyMap<number, Mark[]> {
  const marks = new Map<number, Mark[]>();
  for (const match of matches) {
    for (const { run, start, end } of match.parts) {
      const mark = { start, end, current: match === current };
      const found = marks.get(run);
      if (found) found.push(mark);
      else marks.set(run, [mark]);
    }
  }
  return marks;
}

function markedText(text: string, marks: readonly Mark[]): ReactNode {
  const pieces: ReactNode[] = [];
  let cursor = 0;
  for (const { start, end, current } of marks) {
    pieces.push(text.slice(cursor, start));
    pieces.push(
      <mark
        key={start}
        className={
          current ? "pdf-text-layer__match pdf-text-layer__match--current" : "pdf-text-layer__match"
        }
      >
        {text.slice(start, end)}
      </mark>,
    );
    cursor = end;
  }
  return [...pieces, text.slice(cursor)];
}

/**
 * The text of a page over its image (issue #1208): invisible, but real, so it is
 * selected, copied and read aloud by the browser itself. Always text nodes, never
 * markup from the document.
 */
export const PdfTextLayer = memo(function PdfTextLayer({
  runs,
  aspectRatio,
  matches,
  current,
}: Props) {
  const styles = useMemo(() => runs.map((run) => runStyle(run, aspectRatio)), [aspectRatio, runs]);
  const marks = useMemo(() => marksByRun(matches, current), [current, matches]);
  return (
    <div className="pdf-text-layer">
      {runs.map((run, index) => {
        const runMarks = marks.get(index);
        return [
          <span key={index} style={styles[index]}>
            {runMarks ? markedText(run.text, runMarks) : run.text}
          </span>,
          run.separator,
        ];
      })}
    </div>
  );
});
