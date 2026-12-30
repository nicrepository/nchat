import { useCallback, useRef, useState } from "react";

import type { SheetPlace } from "./DocumentSheetGrid";
import type { SheetCell } from "./documentSheet";

const FIRST_CELL: SheetPlace = { row: 0, column: 0 };

/** Which tab is open, and where each one was left. */
export function useSheetPlaces() {
  const gridRef = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState(1);
  const [places, setPlaces] = useState<Record<number, SheetPlace>>({});
  const [zoom, setZoom] = useState(1);
  const place = places[page] ?? FIRST_CELL;

  const move = useCallback(
    (tab: number, cell: SheetCell) => setPlaces((current) => ({ ...current, [tab]: cell })),
    [],
  );

  function open(next: number) {
    if (next === page) return;
    const grid = gridRef.current;
    if (grid) {
      const scroll = { top: grid.scrollTop / zoom, left: grid.scrollLeft / zoom };
      setPlaces((current) => ({ ...current, [page]: { ...place, scroll } }));
    }
    setPage(next);
  }

  return { gridRef, page, place, zoom, setZoom, move, open };
}
