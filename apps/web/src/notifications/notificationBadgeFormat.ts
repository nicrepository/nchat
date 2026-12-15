import type { NotificationBadgeStatus } from "./notificationCenterStore";

export const NOTIFICATIONS_ROUTE = "/notifications";

/**
 * Formats the unread notification count for the sidebar bell badge.
 * Returns null whenever there is nothing to show (zero, loading, error, idle)
 * so no empty badge space is reserved.
 */
export function formatNotificationBadge(
  count: number | null,
  status: NotificationBadgeStatus,
): string | null {
  if (status !== "ready" || count === null || count <= 0) {
    return null;
  }
  return count > 99 ? "99+" : String(count);
}

/**
 * Builds the semantic accessible name for the Notifications navigation item,
 * ensuring screen readers announce unread state without relying on color or
 * the visual badge alone.
 */
export function notificationAccessibleName(
  count: number | null,
  status: NotificationBadgeStatus,
): string {
  if (status === "ready" && count !== null && count > 0) {
    return count === 1 ? "Notificações, 1 não lida" : `Notificações, ${count} não lidas`;
  }
  return "Notificações";
}
