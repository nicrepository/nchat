/**
 * Issue #1367: the author's scheduled messages. Every route answers only for
 * the signed-in person.
 */
import { authenticatedFetch } from "../lib/authClient";
import type { MessagePriority } from "../chat/chatTypes";

const CHAT_BASE = import.meta.env.VITE_CHAT_API_BASE_URL ?? "/api/chat";

export type ScheduledTargetKind = "channel" | "dm";
export type ScheduledFailure = "no_access" | "invalid" | "blocked_link" | "unavailable";

export interface ScheduledMessage {
  id: string;
  bodyText: string;
  bodyFormat: string;
  priority: MessagePriority;
  sendAt: Date;
  status: "scheduled" | "sending" | "failed";
  failureReason?: ScheduledFailure;
}

export interface ScheduledDraft {
  bodyText: string;
  bodyFormat: string;
  priority: MessagePriority;
  sendAt: Date;
}

interface ScheduledJSON {
  id: string;
  body_text: string;
  body_format: string;
  priority: MessagePriority;
  send_at: string;
  status: ScheduledMessage["status"];
  failure_reason?: ScheduledFailure;
}

function mapScheduled(raw: ScheduledJSON): ScheduledMessage {
  return {
    id: raw.id,
    bodyText: raw.body_text,
    bodyFormat: raw.body_format,
    priority: raw.priority,
    sendAt: new Date(raw.send_at),
    status: raw.status,
    ...(raw.failure_reason ? { failureReason: raw.failure_reason } : {}),
  };
}

function listPath(kind: ScheduledTargetKind, targetId: string): string {
  const segment = kind === "channel" ? "channels" : "dm";
  return `${CHAT_BASE}/${segment}/${encodeURIComponent(targetId)}/scheduled-messages`;
}

function itemPath(id: string): string {
  return `${CHAT_BASE}/scheduled-messages/${encodeURIComponent(id)}`;
}

function draftBody(draft: ScheduledDraft): string {
  return JSON.stringify({
    body_text: draft.bodyText,
    body_format: draft.bodyFormat,
    priority: draft.priority,
    send_at: draft.sendAt.toISOString().replace(/\.\d{3}Z$/, "Z"),
  });
}

const json = { "Content-Type": "application/json" };

export async function listScheduled(
  kind: ScheduledTargetKind,
  targetId: string,
  signal?: AbortSignal,
): Promise<ScheduledMessage[]> {
  const res = await authenticatedFetch<{ data?: { scheduled_messages?: ScheduledJSON[] } }>(
    listPath(kind, targetId),
    { method: "GET", signal },
  );
  return (res?.data?.scheduled_messages ?? []).map(mapScheduled);
}

export async function createScheduled(
  kind: ScheduledTargetKind,
  targetId: string,
  draft: ScheduledDraft,
): Promise<ScheduledMessage> {
  const res = await authenticatedFetch<{ data: ScheduledJSON }>(listPath(kind, targetId), {
    method: "POST",
    headers: json,
    body: draftBody(draft),
  });
  return mapScheduled(res.data);
}

export async function updateScheduled(
  id: string,
  draft: ScheduledDraft,
): Promise<ScheduledMessage> {
  const res = await authenticatedFetch<{ data: ScheduledJSON }>(itemPath(id), {
    method: "PATCH",
    headers: json,
    body: draftBody(draft),
  });
  return mapScheduled(res.data);
}

export async function cancelScheduled(id: string): Promise<void> {
  await authenticatedFetch<unknown>(itemPath(id), { method: "DELETE" });
}

/** Sends it now. The message reaches the timeline the way every message does. */
export async function sendScheduledNow(id: string): Promise<void> {
  await authenticatedFetch<unknown>(`${itemPath(id)}/send`, { method: "POST" });
}
