import type { NotificationItem, NotificationPriority } from "./notificationCenterApi";

export interface NotificationKindMeta {
  icon: string;
  label: string;
  verb: string;
  isUrgent: boolean;
}

const KIND_META: Record<string, Omit<NotificationKindMeta, "isUrgent">> = {
  mention: {
    icon: "alternate_email",
    label: "Você foi mencionado",
    verb: "mencionou você",
  },
  reply: {
    icon: "reply",
    label: "Nova resposta para sua mensagem",
    verb: "respondeu sua mensagem",
  },
  direct_message: {
    icon: "chat_bubble",
    label: "Nova mensagem direta",
    verb: "enviou uma mensagem direta",
  },
  urgent_reminder: {
    icon: "priority_high",
    label: "Lembrete de mensagem urgente",
    verb: "enviou um aviso urgente",
  },
  call: {
    icon: "call",
    label: "Atividade de chamada",
    verb: "iniciou uma chamada",
  },
  reaction: {
    icon: "add_reaction",
    label: "Reação na sua mensagem",
    verb: "reagiu à sua mensagem",
  },
};

const DEFAULT_KIND_META: Omit<NotificationKindMeta, "isUrgent"> = {
  icon: "notifications",
  label: "Atividade relevante",
  verb: "enviou uma notificação",
};

/** Icon, accessible title and inline action verb for a notification kind. */
export function notificationKindMeta(
  kind: string,
  priority: NotificationPriority = "normal",
): NotificationKindMeta {
  const base = KIND_META[kind] ?? DEFAULT_KIND_META;
  const isUrgent = kind === "urgent_reminder" || priority === "high";
  return { ...base, isUrgent };
}

/**
 * Deep-link destination for a notification item, targeting the specific
 * conversation and message (?message=<id>) when available.
 */
export function notificationDestination(item: NotificationItem): string | null {
  const query = item.messageId ? `?message=${encodeURIComponent(item.messageId)}` : "";
  if (item.channelId) {
    return `/chat/channel/${encodeURIComponent(item.channelId)}${query}`;
  }
  if (item.dmConversationId) {
    return `/chat/dm/${encodeURIComponent(item.dmConversationId)}${query}`;
  }
  return null;
}

/** Where the notification occurred, formatted concisely for inline metadata. */
export function notificationContextLabel(item: NotificationItem): string {
  if (item.conversationName) {
    return `em ${item.conversationName}`;
  }
  if (item.channelId) return "em um canal";
  if (item.isGroupDm) return "em um grupo";
  if (item.dmConversationId) return "em mensagem direta";
  return "";
}

/** Clean preview text for a notification row with deleted and attachment fallbacks. */
export function notificationPreviewText(item: NotificationItem): string {
  if (item.messageRemoved) return "Mensagem removida";
  if (item.bodyPreview) return item.bodyPreview;
  if (item.hasAttachments) return "Enviou um anexo";
  return notificationKindMeta(item.kind, item.priority).label;
}

function sameCalendarDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** Concise relative timestamp in Brazilian Portuguese for notification rows. */
export function formatRelativeNotificationTime(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const diffMs = Math.max(0, now.getTime() - date.getTime());
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "agora";
  if (minutes < 60) return `há ${minutes} min`;
  if (sameCalendarDay(date, now)) {
    const hours = Math.floor(minutes / 60);
    return `há ${hours} h`;
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const timePart = date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  if (sameCalendarDay(date, yesterday)) {
    return `ontem ${timePart}`;
  }
  const datePart = date.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" });
  return `${datePart} ${timePart}`;
}

export interface NotificationDayGroup {
  key: "today" | "yesterday" | "earlier";
  label: string;
  items: NotificationItem[];
}

function dayBucketKey(date: Date, now: Date): NotificationDayGroup["key"] {
  if (Number.isNaN(date.getTime())) return "earlier";
  if (sameCalendarDay(date, now)) return "today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  return sameCalendarDay(date, yesterday) ? "yesterday" : "earlier";
}

const BUCKET_LABELS: Record<NotificationDayGroup["key"], string> = {
  today: "Hoje",
  yesterday: "Ontem",
  earlier: "Anteriores",
};

/** Groups notifications chronologically by Today / Yesterday / Earlier. */
export function groupNotificationsByDay(
  items: readonly NotificationItem[],
  now = new Date(),
): NotificationDayGroup[] {
  const buckets = new Map<NotificationDayGroup["key"], NotificationItem[]>();
  for (const item of items) {
    const key = dayBucketKey(new Date(item.occurredAt), now);
    const list = buckets.get(key) ?? [];
    list.push(item);
    buckets.set(key, list);
  }
  const order: NotificationDayGroup["key"][] = ["today", "yesterday", "earlier"];
  return order
    .filter((key) => (buckets.get(key)?.length ?? 0) > 0)
    .map((key) => ({ key, label: BUCKET_LABELS[key], items: buckets.get(key) ?? [] }));
}
