import { useLayoutEffect, type RefObject } from "react";

import { useMediaQuery } from "../chat/useMediaQuery";
import { NAV_DRAWER_QUERY, useNarrow } from "../chat/useNavDrawer";
import { useAppearance } from "./useAppearance";

/** The redesign on a tablet: the list beside the conversation, and little else to spare. */
export function useTablet(): boolean {
  const { redesign } = useAppearance();
  const narrow = useNarrow();
  const drawer = useMediaQuery(NAV_DRAWER_QUERY);
  return redesign && drawer && !narrow;
}

/**
 * On a tablet the details open over the page (issue #1391), which stays visible
 * under them: out of reach of the keyboard and of assistive technology, and a
 * tap on it closes them. Calls and notices are not part of what is covered.
 */
export function useCoversPage(panelRef: RefObject<HTMLElement | null>, onClose: () => void) {
  const active = useTablet();
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!active || !panel) return;
    const covered = [
      ...document.querySelectorAll<HTMLElement>(
        ".chat-app > .chat-sidebar, .chat-app > .chat-app__main, .chat-msg-area__conversation",
      ),
    ].filter((part) => !part.contains(panel) && !part.inert);
    for (const part of covered) part.inert = true;
    // The panel's own shadow is what veils the page, so the tap lands on it.
    const closeOutside = (event: MouseEvent) => {
      const box = panel.getBoundingClientRect();
      const inside =
        event.clientX >= box.left &&
        event.clientX <= box.right &&
        event.clientY >= box.top &&
        event.clientY <= box.bottom;
      if (event.target === panel && !inside) onClose();
    };
    panel.addEventListener("click", closeOutside);
    return () => {
      panel.removeEventListener("click", closeOutside);
      for (const part of covered) part.inert = false;
    };
  }, [active, onClose, panelRef]);
}
