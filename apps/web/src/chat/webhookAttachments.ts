/**
 * Wire parser for incoming webhook rich cards (issue #1322).
 *
 * Shared between the HTTP history mapper and WebSocket realtime mapper so
 * realtime delivery and reload produce identical state, refusing unknown shapes
 * and unsafe action URLs.
 */

import type {
  WebhookAttachment,
  WebhookAttachmentAction,
  WebhookAttachmentField,
  WebhookCardSeverity,
} from "./chatTypes";
import { sanitizeMarkdownHref } from "./markdownSafety";

const VALID_SEVERITIES = new Set<WebhookCardSeverity>(["info", "success", "warning", "error"]);

function readOptString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function normalizeSeverity(value: unknown): WebhookCardSeverity {
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase() as WebhookCardSeverity;
    if (VALID_SEVERITIES.has(lower)) return lower;
  }
  return "info";
}

function parseFields(raw: unknown): WebhookAttachmentField[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: WebhookAttachmentField[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    const label = readOptString(obj.label);
    const value = readOptString(obj.value);
    if (label && value) out.push({ label, value });
  }
  return out.length > 0 ? out : undefined;
}

function parseActions(raw: unknown): WebhookAttachmentAction[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: WebhookAttachmentAction[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    const label = readOptString(obj.label);
    const url = typeof obj.url === "string" ? sanitizeMarkdownHref(obj.url) : null;
    if (obj.type === "link" && label && url) {
      out.push({ type: "link", label, url });
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseSingleCard(raw: unknown): WebhookAttachment | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.type !== "card") return null;
  const title = readOptString(obj.title);
  const description = readOptString(obj.description);
  if (!title && !description) return null;
  return {
    type: "card",
    title,
    severity: normalizeSeverity(obj.severity),
    description,
    fields: parseFields(obj.fields),
    actions: parseActions(obj.actions),
    footer: readOptString(obj.footer),
  };
}

export function parseWebhookAttachments(raw: unknown): WebhookAttachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const cards = raw.map(parseSingleCard).filter((card): card is WebhookAttachment => card !== null);
  return cards.length > 0 ? cards : undefined;
}
