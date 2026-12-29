import { useEffect } from "react";

import { useMediaQuery } from "../chat/useMediaQuery";
import { getAppearance } from "./appearance";
import { useAppearance } from "./useAppearance";

/** Mirrors the `phone` band documented in AppShell.css. */
export const PHONE_QUERY = "(max-width: 767.98px)";

/** The redesign on a phone (issue #1390): one-handed navigation and bottom sheets. */
export function usePhone(): boolean {
  const { redesign } = useAppearance();
  const phone = useMediaQuery(PHONE_QUERY);
  return redesign && phone;
}

/**
 * Whether a menu opens as a bottom sheet, which the stylesheet places. Clears
 * what an earlier placement wrote, so turning the phone does not strand it.
 */
export function docksAsSheet(menu: HTMLElement): boolean {
  if (!getAppearance().redesign || !window.matchMedia?.(PHONE_QUERY).matches) return false;
  menu.style.top = "";
  menu.style.left = "";
  return true;
}

/**
 * Marks <body> while a menu is docked as a sheet, for the veil behind it. The
 * stylesheet could ask with :has(), but from <body> that makes the browser
 * restyle the whole page for every message that scrolls in.
 */
export function useSheetVeil(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const mark = () =>
      document.body.toggleAttribute(
        "data-sheet-open",
        document.querySelector("body > .chat-sidebar__actions-menu") !== null,
      );
    const observer = new MutationObserver(mark);
    observer.observe(document.body, { childList: true });
    mark();
    return () => {
      observer.disconnect();
      document.body.removeAttribute("data-sheet-open");
    };
  }, [active]);
}

interface CloseWatcherLike {
  onclose: (() => void) | null;
  destroy: () => void;
}

type CloseWatcherWindow = Window & { CloseWatcher?: new () => CloseWatcherLike };

/** What is open on top of the app: every menu and dialog is portalled to <body>. */
function topOverlay(): HTMLElement | null {
  const open = document.body.querySelectorAll<HTMLElement>(
    ":scope > [role='menu'], :scope > [role='dialog'], :scope > * > [role='dialog']",
  );
  return open[open.length - 1] ?? null;
}

/**
 * The phone's Back closes what is on top before leaving the screen (issue
 * #1390). Every menu and dialog already answers Escape, so Back is handed to
 * them as one, from here, instead of teaching each of them a second gesture.
 *
 * `CloseWatcher` is the platform's own way to receive it. Where it does not
 * exist — Safari has no system Back to receive — nothing changes. A native
 * <dialog> has its own and is not on the list.
 *
 * The Escape key reaches a CloseWatcher too, after whatever is open has already
 * answered it: that one is left alone, or a single key would close two levels.
 */
export function useBackClosesOverlay(active: boolean) {
  useEffect(() => {
    const Watcher = (window as CloseWatcherWindow).CloseWatcher;
    if (!active || !Watcher) return;
    let watcher: CloseWatcherLike | null = null;
    let escapeDown = false;
    const trackEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") escapeDown = event.type === "keydown";
    };

    const arm = () => {
      const overlay = topOverlay();
      if (Boolean(overlay) === Boolean(watcher)) return;
      if (!overlay) {
        watcher?.destroy();
        watcher = null;
        return;
      }
      watcher = new Watcher();
      watcher.onclose = () => {
        watcher = null;
        if (escapeDown) return arm();
        const top = topOverlay();
        const focused = document.activeElement;
        const target = top?.contains(focused) ? focused : top;
        target?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
        escapeDown = false;
        // Something else may still be open underneath, or have refused to close.
        arm();
      };
    };

    const observer = new MutationObserver(arm);
    observer.observe(document.body, { childList: true });
    window.addEventListener("keydown", trackEscape, true);
    window.addEventListener("keyup", trackEscape, true);
    arm();
    return () => {
      observer.disconnect();
      window.removeEventListener("keydown", trackEscape, true);
      window.removeEventListener("keyup", trackEscape, true);
      watcher?.destroy();
    };
  }, [active]);
}
