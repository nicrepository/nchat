/**
 * Issue #1367: the author's scheduled messages. Every route answers only for
 * the signed-in person.
 */
import { authenticatedFetch } from "../lib/authClient";
import { mapReference, type ReferenceResponse } from "../chat/chatApi";
import {
  parseMessageAttachments,
  type ChannelAttachment,
  type MessagePriority,
  type MessageReference,
} from "../chat/chatTypes";

const CHAT_BASE = import.meta.env.VITE_CHAT_API_BASE_URL ?? "/api/chat";

export type ScheduledTargetKind = "channel" | "dm";
export type ScheduledFailure =
  | "no_access"
  | "invalid"
  | "blocked_link"
  | "unavailable"
  | "attachment"
  | "reference";

/** Issue #1395: what a message carries besides its text. */
export interface ScheduledExtras {
  parentMessageId?: string;
  referencedMessageId?: string;
  attachmentIds?: string[];
  acknowledgementRequired?: boolean;
  persistentNotifications?: boolean;
}

export interface ScheduledMessage extends ScheduledExtras {
  id: string;
  bodyText: string;
  bodyFormat: string;
  priority: MessagePriority;
  sendAt: Date;
  status: "scheduled" | "sending" | "failed";
  failureReason?: ScheduledFailure;
  /** The files that still exist; one that is gone is only in attachmentIds. */
  attachments?: ChannelAttachment[];
  /** The message this one answers, and the one it quotes, as they are now. */
  parent?: MessageReference;
  reference?: MessageReference;
}

interface ScheduledContent {
  bodyText: string;
  bodyFormat: string;
  priority: MessagePriority;
  sendAt: Date;
}

export interface ScheduledDraft extends ScheduledContent, ScheduledExtras {}

/** An edit takes things off a scheduled message; it never adds them. */
export interface ScheduledChange extends ScheduledContent {
  removeReference?: boolean;
  removeAttachmentIds?: string[];
}

interface ScheduledJSON {
  id: string;
  body_text: string;
  body_format: string;
  priority: MessagePriority;
  send_at: string;
  status: ScheduledMessage["status"];
  failure_reason?: ScheduledFailure;
  parent_message_id?: string;
  referenced_message_id?: string;
  attachment_ids?: string[];
  acknowledgement_required?: boolean;
  persistent_notifications?: boolean;
  attachments?: unknown;
  parent?: ReferenceResponse;
  reference?: ReferenceResponse;
}

function mapScheduled(raw: ScheduledJSON): ScheduledMessage {
  return {
    id: raw.id,
    bodyText: raw.body_text,
    bodyFormat: raw.body_format,
    priority: raw.priority,
    sendAt: new Date(raw.send_at),
    status: raw.status,
    failureReason: raw.failure_reason,
    parentMessageId: raw.parent_message_id,
    referencedMessageId: raw.referenced_message_id,
    attachmentIds: raw.attachment_ids,
    acknowledgementRequired: raw.acknowledgement_required,
    persistentNotifications: raw.persistent_notifications,
    attachments: parseMessageAttachments(raw.attachments),
    parent: raw.parent && mapReference(raw.parent),
    reference: raw.reference && mapReference(raw.reference),
  };
}

function listPath(kind: ScheduledTargetKind, targetId: string): string {
  const segment = kind === "channel" ? "channels" : "dm";
  return `${CHAT_BASE}/${segment}/${encodeURIComponent(targetId)}/scheduled-messages`;
}

function itemPath(id: string): string {
  return `${CHAT_BASE}/scheduled-messages/${encodeURIComponent(id)}`;
}

const contentJSON = (content: ScheduledContent) => ({
  body_text: content.bodyText,
  body_format: content.bodyFormat,
  priority: content.priority,
  send_at: content.sendAt.toISOString().replace(/\.\d{3}Z$/, "Z"),
});

/**
 * Only what the message has goes out: the server refuses a field it does not
 * know, so a plain message still schedules on one that predates the extras.
 */
function draftBody(draft: ScheduledDraft): string {
  return JSON.stringify({
    ...contentJSON(draft),
    parent_message_id: draft.parentMessageId || undefined,
    referenced_message_id: draft.referencedMessageId || undefined,
    attachment_ids: draft.attachmentIds?.length ? draft.attachmentIds : undefined,
    acknowledgement_required: draft.acknowledgementRequired || undefined,
    persistent_notifications: draft.persistentNotifications || undefined,
  });
}

function changeBody(change: ScheduledChange): string {
  return JSON.stringify({
    ...contentJSON(change),
    remove_reference: change.removeReference || undefined,
    remove_attachment_ids: change.removeAttachmentIds?.length
      ? change.removeAttachmentIds
      : undefined,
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
  change: ScheduledChange,
): Promise<ScheduledMessage> {
  const res = await authenticatedFetch<{ data: ScheduledJSON }>(itemPath(id), {
    method: "PATCH",
    headers: json,
    body: changeBody(change),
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
