import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";

export interface TextView {
  wrap: boolean;
  numbers: boolean;
  zoom: number;
}

/** How the text is shown. Changing it keeps the line that is at the top there. */
export function useTextView(scrollerRef: RefObject<HTMLElement | null>) {
  const [view, setView] = useState<TextView>({ wrap: true, numbers: true, zoom: 1 });
  const topRow = useRef<HTMLElement | null>(null);

  const change = useCallback(
    (update: (view: TextView) => Partial<TextView>) => {
      topRow.current = firstVisibleRow(scrollerRef.current);
      setView((current) => ({ ...current, ...update(current) }));
    },
    [scrollerRef],
  );

  useLayoutEffect(() => {
    topRow.current?.scrollIntoView({ block: "start" });
    topRow.current = null;
  }, [view]);

  return { view, change };
}

/** The row at the top of the scroller, or `null` when it is empty. */
export function firstVisibleRow(scroller: HTMLElement | null): HTMLElement | null {
  if (!scroller) return null;
  const top = scroller.getBoundingClientRect().top;
  const firstBelow = (parent: Element | undefined) =>
    [...(parent?.children ?? [])].find((child) => child.getBoundingClientRect().bottom > top);
  return (firstBelow(firstBelow(scroller)) as HTMLElement | undefined) ?? null;
}
