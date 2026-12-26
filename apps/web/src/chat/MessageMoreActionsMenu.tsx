import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { Message } from "./chatTypes";

const VIEWPORT_PADDING = 8;
const MENU_GAP = 4;

const popoverSupported =
  typeof HTMLElement !== "undefined" && "togglePopover" in HTMLElement.prototype;

interface MessageMoreActionsMenuProps {
  message: Message;
  onMarkUnread?: (message: Message) => void;
  onOpenChange?: (open: boolean) => void;
  onActionTaken?: () => void;
}

function nextMenuItemIndex(key: string, currentIndex: number, length: number): number | null {
  if (length === 0) return null;
  switch (key) {
    case "ArrowDown":
      return (currentIndex + 1) % length;
    case "ArrowUp":
      return (currentIndex - 1 + length) % length;
    case "Home":
      return 0;
    case "End":
      return length - 1;
    default:
      return null;
  }
}

function positionMenu(trigger: HTMLElement, menu: HTMLElement) {
  const anchor = trigger.getBoundingClientRect();
  const box = menu.getBoundingClientRect();
  const left = Math.min(
    Math.max(VIEWPORT_PADDING, anchor.right - box.width),
    window.innerWidth - box.width - VIEWPORT_PADDING,
  );
  const fitsBelow = anchor.bottom + MENU_GAP + box.height <= window.innerHeight - VIEWPORT_PADDING;
  const rawTop = fitsBelow ? anchor.bottom + MENU_GAP : anchor.top - MENU_GAP - box.height;
  const top = Math.min(
    Math.max(VIEWPORT_PADDING, rawTop),
    window.innerHeight - box.height - VIEWPORT_PADDING,
  );
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.style.visibility = "visible";
}

function toggleTopLayer(menu: HTMLDivElement, show: boolean) {
  if (!popoverSupported) return;
  try {
    if (show && !menu.matches(":popover-open")) menu.showPopover();
    else if (!show && menu.matches(":popover-open")) menu.hidePopover();
  } catch {
    // Fallback gracefully if the element is detached or popover is unsupported in this runtime.
  }
}

function useMenuDismissAndFocus(
  open: boolean,
  triggerRef: React.RefObject<HTMLButtonElement | null>,
  menuRef: React.RefObject<HTMLDivElement | null>,
  close: (restoreFocus: boolean) => void,
) {
  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({
      preventScroll: true,
    });

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || menuRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      close(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      }
      const items = Array.from(
        menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
      );
      const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
      const nextIndex = nextMenuItemIndex(event.key, currentIndex, items.length);
      if (nextIndex !== null) {
        event.preventDefault();
        items[nextIndex]?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, triggerRef, menuRef, close]);
}

export default function MessageMoreActionsMenu({
  message,
  onMarkUnread,
  onOpenChange,
  onActionTaken,
}: MessageMoreActionsMenuProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const setMenuOpen = useCallback(
    (next: boolean, restoreFocus = false) => {
      setOpen(next);
      onOpenChange?.(next);
      if (!next && restoreFocus) {
        triggerRef.current?.focus({ preventScroll: true });
      }
    },
    [onOpenChange],
  );

  const close = useCallback(
    (restoreFocus: boolean) => setMenuOpen(false, restoreFocus),
    [setMenuOpen],
  );

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!open || !triggerRef.current || !menu) return;
    toggleTopLayer(menu, true);
    const place = () => {
      if (triggerRef.current && menuRef.current) positionMenu(triggerRef.current, menuRef.current);
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      toggleTopLayer(menu, false);
    };
  }, [open]);

  useMenuDismissAndFocus(open, triggerRef, menuRef, close);

  useEffect(() => () => onOpenChange?.(false), [onOpenChange]);

  if (!onMarkUnread) return null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-keeps-menu=""
        aria-label="Mais ações"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setMenuOpen(!open)}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          more_horiz
        </span>
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            className="chat-theme chat-msg-area__more-menu"
            role="menu"
            aria-label="Mais ações da mensagem"
            popover={popoverSupported ? "manual" : undefined}
            data-reaction-picker-for={message.id}
            style={{ visibility: "hidden" }}
          >
            <button
              type="button"
              role="menuitem"
              className="chat-msg-area__more-menu-item"
              onClick={() => {
                setMenuOpen(false);
                onMarkUnread(message);
                onActionTaken?.();
              }}
            >
              <span className="material-symbols-outlined" aria-hidden="true">
                mark_chat_unread
              </span>
              <span>Marcar como não lida</span>
            </button>
          </div>,
          document.body,
        )}
    </>
  );
}
