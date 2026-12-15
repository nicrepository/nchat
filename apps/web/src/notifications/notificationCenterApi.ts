import { authenticatedFetch } from "../lib/authClient";

const NOTIFICATIONS_BASE = import.meta.env.VITE_NOTIFICATIONS_API_BASE_URL ?? "/api/notifications";

export type NotificationPriority = "high" | "normal" | "low";

export interface NotificationPriorityCounts {
  high: number;
  normal: number;
  low: number;
}

export interface NotificationSummary {
  unreadCount: number;
  byPriority: NotificationPriorityCounts;
}

export interface NotificationItem {
  id: string;
  kind: string;
  priority: NotificationPriority;
  sourceType: string;
  messageId: string;
  channelId?: string;
  dmConversationId?: string;
  occurredAt: string;
  readAt: string | null;
}

export interface NotificationListResult {
  notifications: NotificationItem[];
}

export interface MarkAllReadResult {
  markedCount: number;
  summary: NotificationSummary;
}

interface RawPriorityCounts {
  high?: unknown;
  normal?: unknown;
  low?: unknown;
}

interface RawSummaryResponse {
  data?: {
    unread_count?: unknown;
    by_priority?: RawPriorityCounts;
  };
}

interface RawNotificationItem {
  id: string;
  kind: string;
  priority?: unknown;
  source_type?: string;
  message_id: string;
  channel_id?: string;
  dm_conversation_id?: string;
  occurred_at: string;
  read_at?: string | null;
}

interface RawListResponse {
  data?: {
    notifications?: RawNotificationItem[];
  };
}

interface RawMarkAllResponse {
  data?: {
    marked_count?: unknown;
    unread_count?: unknown;
    by_priority?: RawPriorityCounts;
  };
}

export function sanitizeNotificationCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.trunc(value);
}

function normalizePriority(value: unknown): NotificationPriority {
  if (value === "high" || value === "low") {
    return value;
  }
  return "normal";
}

function normalizeSummary(
  raw: { unread_count?: unknown; by_priority?: RawPriorityCounts } | undefined,
): NotificationSummary {
  return {
    unreadCount: sanitizeNotificationCount(raw?.unread_count),
    byPriority: {
      high: sanitizeNotificationCount(raw?.by_priority?.high),
      normal: sanitizeNotificationCount(raw?.by_priority?.normal),
      low: sanitizeNotificationCount(raw?.by_priority?.low),
    },
  };
}

function normalizeItem(raw: RawNotificationItem): NotificationItem {
  return {
    id: raw.id,
    kind: raw.kind,
    priority: normalizePriority(raw.priority),
    sourceType: raw.source_type ?? "message",
    messageId: raw.message_id,
    channelId: raw.channel_id || undefined,
    dmConversationId: raw.dm_conversation_id || undefined,
    occurredAt: raw.occurred_at,
    readAt: raw.read_at ?? null,
  };
}

/**
 * Fetches only the authoritative unread notification count and priority
 * breakdown for the authenticated user's current workspace.
 */
export async function fetchNotificationSummary(signal?: AbortSignal): Promise<NotificationSummary> {
  const response = await authenticatedFetch<RawSummaryResponse>(`${NOTIFICATIONS_BASE}/summary`, {
    method: "GET",
    signal,
  });
  return normalizeSummary(response.data);
}

/**
 * Fetches Notification Center metadata rows for the authenticated user.
 */
export async function fetchNotificationItems(
  options: { limit?: number; unreadOnly?: boolean } = {},
  signal?: AbortSignal,
): Promise<NotificationListResult> {
  const params = new URLSearchParams();
  if (typeof options.limit === "number" && options.limit > 0) {
    params.set("limit", String(Math.trunc(options.limit)));
  }
  if (options.unreadOnly) {
    params.set("unread_only", "true");
  }
  const query = params.toString();
  const url = query ? `${NOTIFICATIONS_BASE}?${query}` : NOTIFICATIONS_BASE;
  const response = await authenticatedFetch<RawListResponse>(url, {
    method: "GET",
    signal,
  });
  const rows = Array.isArray(response.data?.notifications) ? response.data.notifications : [];
  return {
    notifications: rows.map(normalizeItem),
  };
}

/**
 * Marks a single notification as read and returns the refreshed summary.
 */
export async function markNotificationRead(
  notificationId: string,
  signal?: AbortSignal,
): Promise<NotificationSummary> {
  const response = await authenticatedFetch<RawSummaryResponse>(
    `${NOTIFICATIONS_BASE}/${encodeURIComponent(notificationId)}/read`,
    {
      method: "POST",
      signal,
    },
  );
  return normalizeSummary(response.data);
}

/**
 * Marks all unread notifications in the active workspace as read.
 */
export async function markAllNotificationsRead(signal?: AbortSignal): Promise<MarkAllReadResult> {
  const response = await authenticatedFetch<RawMarkAllResponse>(`${NOTIFICATIONS_BASE}/read-all`, {
    method: "POST",
    signal,
  });
  return {
    markedCount: sanitizeNotificationCount(response.data?.marked_count),
    summary: normalizeSummary(response.data),
  };
}
