import { useVirtualizer, type VirtualItem } from "@tanstack/react-virtual";
import {
  memo,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  type ClipboardEvent,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from "react";

import HighlightedText from "../search/HighlightedText";
import { foldText } from "../search/searchHighlight";
import {
  columnWidths,
  hasHeadingRow,
  isNumericCell,
  moveCell,
  scrollToShow,
  type DocumentSheet,
  type SheetCell,
} from "./documentSheet";
import "./DocumentSheetGrid.css";

/** The cell the reader is on. */
export interface SheetPlace extends SheetCell {
  /** Where the tab was left, at 100 %. Without it, the cell is brought into view. */
  scroll?: { top: number; left: number };
}

interface Props {
  ref: RefObject<HTMLDivElement | null>;
  sheet: DocumentSheet;
  label: string;
  zoom: number;
  place: SheetPlace;
  onMove: (cell: SheetCell) => void;
  /** Marks the cells that contain it. */
  query: string;
}

const ROW_HEIGHT = 28;
const DIGIT_WIDTH = 8;
const OVERSCAN_ROWS = 6;
const OVERSCAN_COLUMNS = 2;

/**
 * A sheet as a grid, with only the cells on screen in the page: letters and
 * numbers stay in sight, and so does the first row when it names the columns.
 */
export function DocumentSheetGrid({ ref, sheet, label, zoom, place, onMove, query }: Props) {
  const id = useId();
  const { rows, columns } = sheet;
  const widths = useMemo(() => columnWidths(sheet), [sheet]);
  const pinned = useMemo(() => (hasHeadingRow(sheet) ? 1 : 0), [sheet]);

  const rowHeight = Math.round(ROW_HEIGHT * zoom);
  const headHeight = rowHeight * (1 + pinned);
  const gutter = Math.round((String(rows.length).length * DIGIT_WIDTH + 20) * zoom);

  const rowVirtualizer = useVirtualizer({
    count: rows.length - pinned,
    getScrollElement: () => ref.current,
    estimateSize: () => rowHeight,
    paddingStart: headHeight,
    overscan: OVERSCAN_ROWS,
    initialOffset: (place.scroll?.top ?? 0) * zoom,
  });
  const columnVirtualizer = useVirtualizer({
    horizontal: true,
    count: columns.length,
    getScrollElement: () => ref.current,
    estimateSize: (column) => Math.round(widths[column] * zoom),
    paddingStart: gutter,
    overscan: OVERSCAN_COLUMNS,
    initialOffset: (place.scroll?.left ?? 0) * zoom,
  });

  const shownZoom = useRef(zoom);
  useLayoutEffect(() => {
    const ratio = zoom / shownZoom.current;
    shownZoom.current = zoom;
    rowVirtualizer.measure();
    columnVirtualizer.measure();
    const element = ref.current;
    if (ratio !== 1 && element) {
      element.scrollTop *= ratio;
      element.scrollLeft *= ratio;
    }
  }, [columnVirtualizer, ref, rowVirtualizer, zoom]);

  // Not the virtualizer's scrollToIndex: it holds the position for some frames,
  // against a reader who scrolls right after choosing a cell.
  const showPlace = useEffectEvent((element: HTMLElement) => {
    const { scrollTop, scrollLeft, clientHeight, clientWidth } = element;
    const row = rowVirtualizer.measurementsCache[place.row - pinned];
    const column = columnVirtualizer.measurementsCache[place.column];
    if (row) element.scrollTop = scrollToShow(scrollTop, clientHeight, headHeight, row);
    if (column) element.scrollLeft = scrollToShow(scrollLeft, clientWidth, gutter, column);
  });
  useLayoutEffect(() => {
    if (!place.scroll && ref.current) showPlace(ref.current);
  }, [place, ref]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const visible = Math.floor((event.currentTarget.clientHeight - headHeight) / rowHeight);
    const next = moveCell(event, place, sheet, Math.max(1, visible - 1));
    if (!next) return;
    event.preventDefault();
    onMove(next);
  }

  function handleClick(event: MouseEvent) {
    const cell = (event.target as Element).closest<HTMLElement>("[role='gridcell']");
    if (cell) onMove({ row: Number(cell.dataset.row), column: Number(cell.dataset.column) });
  }

  function handleCopy(event: ClipboardEvent) {
    // What the reader selected with the mouse is the browser's to copy.
    if (!window.getSelection()?.isCollapsed) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", rows[place.row][place.column] ?? "");
  }

  const shownColumns = columnVirtualizer.getVirtualItems();
  const shownRows = rowVirtualizer.getVirtualItems();
  const rowProps = (row: number) => ({
    id,
    row,
    height: rowHeight,
    cells: rows[row],
    columns: shownColumns,
    active: place.row === row ? place.column : -1,
    query,
  });
  const activeIsShown =
    (place.row < pinned || shownRows.some(({ index }) => index + pinned === place.row)) &&
    shownColumns.some(({ index }) => index === place.column);

  return (
    <div
      ref={ref}
      className="sheet-grid"
      role="grid"
      aria-label={label}
      aria-readonly="true"
      aria-rowcount={rows.length + 1}
      aria-colcount={columns.length + 1}
      aria-activedescendant={activeIsShown ? cellId(id, place.row, place.column) : undefined}
      tabIndex={0}
      style={{ "--sheet-zoom": zoom, "--sheet-gutter": `${gutter}px` } as CSSProperties}
      onKeyDown={handleKeyDown}
      onClick={handleClick}
      onCopy={handleCopy}
    >
      <div
        className="sheet-grid__paper"
        role="presentation"
        style={{ width: columnVirtualizer.getTotalSize(), height: rowVirtualizer.getTotalSize() }}
      >
        <div className="sheet-grid__head" role="rowgroup">
          <div
            className="sheet-grid__row sheet-grid__letters"
            role="row"
            aria-rowindex={1}
            style={{ height: rowHeight }}
          >
            <div className="sheet-grid__number" role="columnheader" aria-colindex={1}>
              <span className="sheet-grid__sr-only">Linha</span>
            </div>
            {shownColumns.map(({ index, start, size }) => (
              <div
                key={index}
                className="sheet-grid__cell"
                role="columnheader"
                aria-colindex={index + 2}
                data-active={index === place.column || undefined}
                style={{ left: start, width: size }}
              >
                {columns[index]}
              </div>
            ))}
          </div>
          {pinned === 1 && <SheetRow {...rowProps(0)} heading />}
        </div>
        <div role="rowgroup">
          {shownRows.map(({ index, start }) => (
            <SheetRow key={index} {...rowProps(index + pinned)} top={start} />
          ))}
        </div>
      </div>
    </div>
  );
}

const cellId = (id: string, row: number, column: number) => `${id}-${row}-${column}`;

interface RowProps {
  id: string;
  row: number;
  height: number;
  /** Without it the row is where the page puts it. */
  top?: number;
  heading?: boolean;
  cells: readonly string[];
  columns: readonly VirtualItem[];
  /** The active column, or -1. */
  active: number;
  query: string;
}

/** Memoised: scrolling down only draws the rows that came into view. */
const SheetRow = memo(function SheetRow({
  id,
  row,
  height,
  top,
  heading = false,
  cells,
  columns,
  active,
  query,
}: RowProps) {
  const wanted = foldText(query.trim());
  return (
    <div
      className={heading ? "sheet-grid__row sheet-grid__row--heading" : "sheet-grid__row"}
      role="row"
      aria-rowindex={row + 2}
      style={{ height, ...(top !== undefined && { position: "absolute", top }) }}
    >
      <div
        className="sheet-grid__number"
        role="rowheader"
        aria-colindex={1}
        data-active={active >= 0 || undefined}
      >
        {row + 1}
      </div>
      {columns.map(({ index, start, size }) => {
        const text = cells[index] ?? "";
        const found = wanted !== "" && foldText(text).includes(wanted);
        return (
          <div
            key={index}
            id={cellId(id, row, index)}
            className="sheet-grid__cell"
            role="gridcell"
            aria-colindex={index + 2}
            aria-selected={active === index}
            data-row={row}
            data-column={index}
            data-numeric={isNumericCell(text) || undefined}
            data-found={found || undefined}
            style={{ left: start, width: size }}
          >
            {found ? (
              <HighlightedText text={text} query={query} className="sheet-grid__match" />
            ) : (
              text
            )}
          </div>
        );
      })}
    </div>
  );
});
