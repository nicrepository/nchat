/**
 * Wire parser for server-validated incoming webhook mentions (issue #1341).
 *
 * Shared between the HTTP history mapper and WebSocket realtime mapper so
 * realtime delivery and reload agree on which mention tokens were authorized.
 */

export type WebhookMentionType = "user" | "all";

export interface WebhookMention {
  type: WebhookMentionType;
  id: string;
  label: string;
}

function parseSingleWebhookMention(raw: unknown): WebhookMention | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.type !== "user" && obj.type !== "all") return null;
  if (typeof obj.id !== "string" || !obj.id.trim()) return null;
  if (typeof obj.label !== "string" || !obj.label.trim()) return null;
  return {
    type: obj.type,
    id: obj.id,
    label: obj.label,
  };
}

export function parseWebhookMentions(raw: unknown): WebhookMention[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const mentions = raw
    .map(parseSingleWebhookMention)
    .filter((item): item is WebhookMention => item !== null);
  return mentions.length > 0 ? mentions : undefined;
}
