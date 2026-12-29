import { createContext, useContext, type RefObject } from "react";

interface ComposerSheetApi {
  /** Closes the sheet before an action that opens, or focuses, something else. */
  leave: () => void;
  /** What stays on screen: anchors and gets the focus back for what the sheet opened. */
  openerRef: RefObject<HTMLButtonElement | null>;
}

export const SheetContext = createContext<ComposerSheetApi | null>(null);

/** The sheet a composer control is in, or null while it sits in the toolbar. */
export function useComposerSheet(): ComposerSheetApi | null {
  return useContext(SheetContext);
}
