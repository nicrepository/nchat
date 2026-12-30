import { useEffect, useRef, type KeyboardEvent } from "react";

import { sheetTabId } from "./documentSheet";

interface Props {
  names: readonly string[];
  /** The tab being read, from 1. */
  page: number;
  onSelect: (page: number) => void;
  /** Prefix of the ids that tie each tab to `panelId`. */
  id: string;
  panelId: string;
}

const STEPS: Record<string, (page: number, count: number) => number> = {
  ArrowLeft: (page, count) => (page === 1 ? count : page - 1),
  ArrowRight: (page, count) => (page === count ? 1 : page + 1),
  Home: () => 1,
  End: (_, count) => count,
};

/** The tabs of a workbook, at the bottom, where a spreadsheet has them. */
export function DocumentSheetTabs({ names, page, onSelect, id, panelId }: Props) {
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    listRef.current?.children[page - 1]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [page]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const next = STEPS[event.key]?.(page, names.length);
    if (next === undefined || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    onSelect(next);
    (event.currentTarget.children[next - 1] as HTMLElement).focus();
  }

  return (
    <div
      ref={listRef}
      className="sheet-reader__tabs"
      role="tablist"
      aria-label="Abas da planilha"
      onKeyDown={handleKeyDown}
    >
      {names.map((name, index) => (
        <button
          key={index}
          type="button"
          role="tab"
          id={sheetTabId(id, index + 1)}
          className="sheet-reader__tab"
          aria-selected={page === index + 1}
          aria-controls={panelId}
          tabIndex={page === index + 1 ? 0 : -1}
          title={name}
          onClick={() => onSelect(index + 1)}
        >
          {name}
        </button>
      ))}
    </div>
  );
}
