import { useEffect } from "react";

import { shouldIgnoreShortcutTarget } from "../commands/shortcutManager";

/** `+`, `-` and `0` change the zoom of the open document. */
export function useDocumentZoomShortcuts(
  onZoomIn: () => void,
  onZoomOut: () => void,
  onReset: () => void,
) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        shouldIgnoreShortcutTarget(event.target)
      ) {
        return;
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        onZoomIn();
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        onZoomOut();
      } else if (event.key === "0") {
        event.preventDefault();
        onReset();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onReset, onZoomIn, onZoomOut]);
}
