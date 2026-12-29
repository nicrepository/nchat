import { useEffect, useSyncExternalStore, type RefObject } from "react";
import { Link, useLocation } from "react-router";

import {
  formatNotificationBadge,
  notificationAccessibleName,
} from "../notifications/notificationBadgeFormat";
import {
  trackSidebarNotificationsClick,
  useNotificationBadge,
} from "../notifications/notificationCenterStore";

/** A screen of its own, which the bar would only take room from. */
const conversationPath = /^\/chat\/(channel|dm)\//;

const tabs = [
  { to: "/chat", icon: "chat_bubble", label: "Conversas" },
  { to: "/chat/favorites", icon: "star", label: "Favoritos" },
  { to: "/notifications", icon: "notifications", label: "Avisos" },
  { to: "/profile", icon: "person", label: "Perfil" },
] as const;

/** The section on screen. The search belongs to the conversations it looks into. */
function currentTab(pathname: string, listOpen: boolean): string {
  if (listOpen) return "/chat";
  const sections = tabs.slice(1).map(({ to }) => to as string);
  return sections.find((to) => pathname === to || pathname.startsWith(`${to}/`)) ?? "/chat";
}

/** What brings the keyboard up. Dialogs live outside .chat-app and cover the bar anyway. */
const typingField =
  '.chat-app :is(input:not([type="checkbox"], [type="radio"]), textarea, [contenteditable="true"])';

function onFocusMove(listener: () => void): () => void {
  document.addEventListener("focusin", listener);
  document.addEventListener("focusout", listener);
  return () => {
    document.removeEventListener("focusin", listener);
    document.removeEventListener("focusout", listener);
  };
}

/**
 * Asked here and not with :has() in the stylesheet: from the shell that makes
 * the browser restyle the whole page for every message that scrolls in.
 */
function useTyping(): boolean {
  return useSyncExternalStore(
    onFocusMove,
    () => document.activeElement?.matches(typingField) ?? false,
  );
}

/**
 * The phone's bottom bar (issue #1390). It takes the place of the drawer's
 * toggle, so it also takes its ref: the shell gives focus back to it.
 */
export function PhoneTabs({
  listOpen,
  listRef,
}: {
  /** The conversation list is on screen, as the home or over a conversation. */
  listOpen: boolean;
  listRef: RefObject<HTMLElement | null>;
}) {
  const { pathname } = useLocation();
  const badge = useNotificationBadge();
  const typing = useTyping();
  const hidden = conversationPath.test(pathname) && !listOpen;
  const covering = conversationPath.test(pathname) && listOpen;

  // The list opened over a conversation, on entry: focus starts on it, exactly
  // as it does on the drawer's toggle.
  useEffect(() => {
    if (covering) listRef.current?.focus();
  }, [covering, listRef]);

  if (hidden) return null;
  const current = currentTab(pathname, listOpen);
  const count = formatNotificationBadge(badge.unreadCount, badge.status);
  return (
    <nav
      className="phone-tabs"
      aria-label="Seções"
      data-testid="phone-tabs"
      data-typing={typing || undefined}
    >
      {tabs.map(({ to, icon, label }) => (
        <Link
          key={to}
          ref={to === "/chat" ? (listRef as RefObject<HTMLAnchorElement | null>) : undefined}
          to={to}
          className="phone-tabs__tab"
          aria-current={to === current ? "page" : undefined}
          aria-label={
            to === "/notifications"
              ? notificationAccessibleName(badge.unreadCount, badge.status).replace(
                  "Notificações",
                  label,
                )
              : undefined
          }
          onClick={to === "/notifications" ? trackSidebarNotificationsClick : undefined}
        >
          <span className="material-symbols-outlined" aria-hidden="true">
            {icon}
          </span>
          {to === "/notifications" && count !== null && (
            <span className="phone-tabs__count" aria-hidden="true">
              {count}
            </span>
          )}
          <span>{label}</span>
        </Link>
      ))}
    </nav>
  );
}
