import { useEffect } from "react";
import { Link, useLocation } from "react-router";

import {
  formatNotificationBadge,
  NOTIFICATIONS_ROUTE,
  notificationAccessibleName,
} from "./notificationBadgeFormat";
import {
  setNotificationContext,
  trackSidebarNotificationsClick,
  useNotificationBadge,
} from "./notificationCenterStore";
import "./SidebarNotificationsItem.css";

function IconBell() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="chat-sidebar__icon"
      aria-hidden="true"
    >
      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.73 21a2 2 0 0 1-3.46 0" />
    </svg>
  );
}

export interface SidebarNotificationsItemProps {
  userId: string;
  workspaceId: string;
  compact?: boolean;
}

export default function SidebarNotificationsItem({
  userId,
  workspaceId,
  compact = false,
}: SidebarNotificationsItemProps) {
  const location = useLocation();
  const badge = useNotificationBadge();

  useEffect(() => {
    setNotificationContext(userId, workspaceId);
  }, [userId, workspaceId]);

  const isSelected =
    location.pathname === NOTIFICATIONS_ROUTE ||
    location.pathname.startsWith(`${NOTIFICATIONS_ROUTE}/`);
  const badgeText = formatNotificationBadge(badge.unreadCount, badge.status);
  const accessibleName = notificationAccessibleName(badge.unreadCount, badge.status);

  return (
    <Link
      to={NOTIFICATIONS_ROUTE}
      className={[
        "chat-sidebar__footer-item",
        "chat-sidebar__notifications-item",
        isSelected ? "chat-sidebar__footer-item--active" : "",
        compact ? "chat-sidebar__notifications-item--compact" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      aria-label={accessibleName}
      aria-current={isSelected ? "page" : undefined}
      title={compact ? "Notificações" : undefined}
      data-testid="sidebar-notifications-link"
      data-compact={compact ? "true" : undefined}
      data-badge-status={badge.status}
      onClick={trackSidebarNotificationsClick}
    >
      <span className="chat-sidebar__notifications-icon-wrap" aria-hidden="true">
        <IconBell />
        {badgeText !== null && (
          <span
            className="chat-sidebar__notifications-badge"
            data-testid="sidebar-notifications-badge"
          >
            {badgeText}
          </span>
        )}
      </span>
      {!compact && <span className="chat-sidebar__notifications-label">Notificações</span>}
    </Link>
  );
}
