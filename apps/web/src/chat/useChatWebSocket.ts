/**
 * useChatWebSocket — realtime message delivery over the tab's shared chat
 * connection.
 *
 * The socket itself lives in chatSocket.ts: this hook owns only the
 * subscription state for its targets. Two components use this hook at once
 * (the sidebar and the message list) and each used to open its own connection,
 * which is what exhausted the server's per-user connection budget (issue #449).
 *
 * Auth: chatSocket passes the Bearer access token as a credential subprotocol
 * plus a fixed public protocol selected by the server, so browser clients
 * (which cannot set arbitrary HTTP headers on the upgrade request) authenticate
 * without putting the token in the URL query string. The server validates the
 * token but does not echo it back in the response.
 *
 * Security notes:
 * - Token is passed as Sec-WebSocket-Protocol, not in the URL query string.
 * - onMessage callback is kept in a ref so re-renders don't restart anything.
 * - Target filtering is applied here AND in the caller (defence-in-depth).
 * - Events from a superseded socket generation are dropped, so a late callback
 *   can neither apply an event twice nor resubscribe on a dead connection.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  acquireChatSocket,
  releaseConsumerSubscriptions,
  resendConsumerSubscriptions,
  setConsumerSubscriptions,
  type ChatSocketHandle,
  type ChatSocketStatus,
} from "./chatSocket";
import { normalizeChatTargetId } from "./chatTargetId";
import { parseReadCursor, type ReadCursorUpdate } from "./readCursor";

/** Distinguishes one mounted hook from another for subscription ownership. */
let nextConsumerId = 0;

const SUBSCRIPTION_RETRY_BASE_DELAY_MS = 250;
const SUBSCRIPTION_RETRY_MAX_DELAY_MS = 2_000;
const MAX_SUBSCRIPTION_RECOVERY_ATTEMPTS = 3;

/**
 * The central delivery decision for one event (issue #744), produced by
 * chat-service with `libs/go/platform/notificationpolicy` and consumed — never
 * recomputed — by this client.
 *
 * Absent only on a legacy payload, from a chat-service that predates the
 * contract, during rollout compatibility; an explicit `deny` is a different
 * thing entirely. When present, each channel decision is authoritative on its
 * own and none of them implies another.
 */
export interface WSNotificationPolicy {
  policy_version: number;
  /**
   * Authorises the interruptive in-app surface — the toast — and nothing else.
   * Not the sidebar, the badge or the unread count: suppressing an alert may
   * never hide the message itself.
   */
  in_app: "allow" | "deny";
  /** Authorises the local chime, and nothing else. */
  sound: "allow" | "deny";
  /** Authorises the OS-level notification surface, and nothing else. */
  web_push: "allow" | "deny";
  /** Present only on a suppression, in the policy's own closed vocabulary. */
  reasons?: string[];
  /** The class every recipient of this event shares. */
  sound_class: "general" | "direct";
  /** The recipients this message names, as the server's mention codec read it. */
  named_user_ids?: string[];
  names_everyone?: boolean;
}

export interface WSMessagePayload {
  id: string;
  /** Issue #1221: the message's place in a timeline ordered by it; else absent. */
  message_seq?: unknown;
  workspace_id: string;
  channel_id?: string;
  dm_conversation_id?: string;
  sender_id: string;
  sender_display_name: string;
  sender_email?: string;
  /**
   * RF-495 sender avatar. Absent on a pre-#495 server and on a sender with
   * none set; the value is narrowed by the client that reads it, same as
   * every other avatar_url this app already validates.
   */
  sender_avatar_url?: unknown;
  is_integration?: unknown;
  kind: string;
  body_text: string;
  /** Missing means legacy v1 during rolling deploys. */
  body_format?: "v1" | "v2" | "v3";
  status: string;
  /**
   * RF-21 link safety (issue #135), a separate axis from `status`. Absent on a
   * message with no links and on any pre-#135 server; the value is narrowed by
   * the client that reads it.
   */
  link_safety_state?: unknown;
  /** Issue #807 per-link entities, the same shape the HTTP contract carries. */
  links?: unknown;
  /**
   * The author's stated priority (issue #821): standard, important or urgent.
   * Typed unknown because it is a value this client classifies rather than
   * trusts a shape of — normalizeMessagePriority narrows it, and anything it
   * does not recognise is read as an ordinary message. Absent on a pre-#840
   * server.
   */
  priority?: unknown;
  /**
   * The message asked its recipients to confirm receipt (issue #824). Only the
   * flag — who was asked and who answered is a separate authorised read, and
   * broadcasting a recipient list to a conversation's subscribers is exactly
   * the exposure #824 refuses.
   *
   * Carried here so a message inserted from this event and the same message
   * after a reload render identically (issue #823); absent on a pre-#824
   * server, which asked nobody.
   */
  acknowledgement_required?: unknown;
  /**
   * The message asked to keep reminding its recipients until they confirm,
   * answer, or the reminders run out (issue #825), shown as the
   * "Persistente" notice (issue #846).
   *
   * Carried here for the same reason acknowledgement_required is: a message
   * inserted from this event and the same message after a reload must render
   * identically. Absent on a pre-#846 server.
   */
  persistent_notifications?: unknown;
  /** The central delivery decision. See WSNotificationPolicy. */
  notification_policy?: WSNotificationPolicy;
  is_removed: boolean;
  created_at: string;
  updated_at: string;
  edited_at?: string | null;
  deleted_at?: string | null;
  quoted?: WSQuotePayload;
  /** Missing means a pre-RF-08 server during rolling deploys. */
  is_forwarded?: unknown;
  /**
   * RF-32 attachment metadata, so a subscriber renders a message carrying a
   * file without a follow-up GET. Absent on a text-only message and on any
   * pre-RF-32 server; the shape is validated by the client that reads it.
   */
  attachments?: unknown;
  /** Issue #1322 rich cards sent by an incoming webhook. */
  webhook_attachments?: unknown;
  /** Issue #1341 server-validated mentions sent by an incoming webhook. */
  webhook_mentions?: unknown;
}

export interface WSQuotePayload {
  id: string;
  author_id: string;
  body?: string;
  body_format?: "v1" | "v2" | "v3";
  is_removed?: boolean;
  deleted_at?: string | null;
  created_at: string;
  updated_at?: string;
  /** Absent on a pre-#135 server; treated as "unknown" by the reader. */
  link_safety_state?: string;
  /** Issue #1099. Absent on a pre-#1099 server; parsed, never trusted. */
  author_display_name?: unknown;
}

export interface WSMessageCreatedEvent {
  /** Optional for compatibility with older servers during rolling deploys. */
  schema_version?: number;
  type: "message.created";
  workspace_id: string;
  target_type: "channel" | "dm";
  target_id: string;
  message_id: string;
  event_id: string;
  created_at: string;
  /** Full message DTO — use this to insert the message without a follow-up GET. */
  payload?: WSMessagePayload;
}

export interface WSReactionUpdatedEvent {
  type: "reaction.updated";
  target_type: "channel" | "dm";
  target_id: string;
  message_id: string;
  reaction?: {
    message_id: string;
    actor_user_id: string;
    emoji: string;
    added: boolean;
    reactions: Array<{
      emoji: string;
      count: number;
      /**
       * The named prefix behind each count (issue #496). Absent on a pre-#496
       * server and on the cross-instance relay, which strips reaction payloads
       * and makes the client refetch instead.
       */
      users?: Array<{ user_id?: unknown; display_name?: unknown }>;
    }>;
  };
}

/**
 * Someone's typing state in a channel or DM changed.
 *
 * IsTyping is exactly what the server accepted from the typing user's own
 * typing.start/typing.stop — never inferred, never the local user's own
 * keystrokes echoed back with a different meaning. No draft, no character
 * count, no body: this answers "is this person typing right now" and nothing
 * about what they wrote.
 */
export interface WSTypingUpdatedEvent {
  type: "typing.updated";
  target_type: "channel" | "dm";
  target_id: string;
  typing?: {
    user_id: string;
    /**
     * The typing user's display name, resolved server-side once per
     * WebSocket connection. Absent when the server couldn't resolve one
     * (rare) — the caller falls back to its own heuristic in that case.
     */
    user_display_name?: string;
    is_typing: boolean;
    updated_at?: string;
  };
}

/**
 * RF-21: the author's message was refused by the link-safety check.
 *
 * Recipient-scoped rather than target-scoped — the server addresses it to one
 * user — so it carries no target and is routed before the subscription guard,
 * exactly like conversation.available. The payload is the message id and a
 * fixed reason; no body, no URL, no scan id, no provider detail.
 */
export interface WSMessageBlockedEvent {
  type: "message.blocked";
  message_id: string;
  reason?: string;
}

/**
 * RF-21: what is known about a published message's links changed (issue #135).
 *
 * Target-scoped, unlike message.blocked, and that difference is the whole point:
 * the message *was* delivered, so everyone holding it has to converge. It arrives
 * when a reconciliation obtains a verdict for a link whose scan had finished
 * without one — in either direction:
 *
 *   inconclusive -> safe       the "could not verify" notice goes away
 *   inconclusive -> malicious  the links stop being usable
 *
 * It carries a message id, state, and update time. No URL, scan id, or provider
 * text. The timestamp orders it against delayed create/edit events; the reducer
 * can retain it until the corresponding message arrives without inventing a
 * partial message.
 */
export interface WSMessageLinkSafetyChangedEvent {
  type: "message.link_safety_changed";
  target_type: "channel" | "dm";
  target_id: string;
  message_id: string;
  link_safety: {
    message_id: string;
    state: string;
    updated_at: string;
  };
}

/**
 * One link of a published message changed state (issue #807): its safety, what
 * the reader may do with it, or its preview. The payload is the link entity
 * for one target; the reducer patches every occurrence of that URL. Validated
 * by the same decoder the HTTP path uses, so an unknown value never becomes an
 * anchor.
 */
export interface WSMessageLinkUpdatedEvent {
  type: "message.link_updated";
  target_type: "channel" | "dm";
  target_id: string;
  message_id: string;
  link_update: {
    message_id: string;
    link: unknown;
  };
}

export interface WSMessageUpdatedEvent {
  type: "message.updated";
  target_type: "channel" | "dm";
  target_id: string;
  /** Present on route-only events relayed through another server instance. */
  message_id?: string;
  message_update?: {
    message_id: string;
    channel_id?: string;
    dm_id?: string;
    body: string;
    body_format: "v1" | "v2" | "v3";
    link_safety_state?: unknown;
    /** Issue #807: the edited body's link entities. */
    links?: unknown;
    edited_at: string;
    edit_count: number;
    is_edited: boolean;
    status?: "active" | "deleted";
    is_removed?: boolean;
    deleted_at?: string | null;
    updated_at?: string;
  };
}

/**
 * The target an inbound frame names, normalised once per frame.
 *
 * `key` is what every routing decision below compares against, and `data` is the
 * frame with its target id normalised — handlers receive that rather than the
 * raw frame, so no consumer has to re-normalise an id.
 */
interface IncomingTarget {
  id: string;
  type: "channel" | "dm" | "";
  key: string;
  data: Record<string, unknown>;
}

function incomingTarget(d: Record<string, unknown>): IncomingTarget {
  const id = typeof d["target_id"] === "string" ? normalizeChatTargetId(d["target_id"]) : "";
  const type = d["target_type"] === "channel" || d["target_type"] === "dm" ? d["target_type"] : "";
  return { id, type, key: `${type}:${id}`, data: id ? { ...d, target_id: id } : d };
}

/** A complete read_cursor.updated, or undefined: a partial one is dropped. */
function readCursorUpdatedEvent(
  d: Record<string, unknown>,
  { id, type }: IncomingTarget,
): ReadCursorUpdatedEvent | undefined {
  const { workspace_id: workspaceId, recipient_user_id: recipientUserId } = d;
  const cursor = parseReadCursor(d["read_cursor"]);
  if (!cursor || !id || !type) return undefined;
  if (typeof workspaceId !== "string" || typeof recipientUserId !== "string") return undefined;
  return { workspaceId, recipientUserId, target: { kind: type, targetId: id }, cursor };
}

/**
 * A link-safety frame is only applied when its payload is complete and names the
 * same message the frame does. A verdict for another message, or one missing its
 * state, is dropped rather than half-applied.
 */
function isLinkSafetyPayload(d: Record<string, unknown>): boolean {
  const linkSafety = d["link_safety"];
  if (!linkSafety || typeof linkSafety !== "object") return false;
  const payload = linkSafety as Record<string, unknown>;
  return (
    typeof payload["message_id"] === "string" &&
    payload["message_id"] === d["message_id"] &&
    typeof payload["state"] === "string" &&
    typeof payload["updated_at"] === "string"
  );
}

/** A link-update frame must carry a block that names the frame's own message. */
function isLinkUpdatePayload(d: Record<string, unknown>): boolean {
  const update = d["link_update"];
  if (!update || typeof update !== "object") return false;
  const payload = update as Record<string, unknown>;
  return (
    typeof payload["message_id"] === "string" &&
    payload["message_id"] === d["message_id"] &&
    typeof payload["link"] === "object" &&
    payload["link"] !== null
  );
}

function isMessageUpdatedEvent(
  value: Record<string, unknown>,
): value is Record<string, unknown> & WSMessageUpdatedEvent {
  const update = value["message_update"];
  if (update === undefined) return typeof value["message_id"] === "string";
  if (!update || typeof update !== "object") return false;
  const payload = update as Record<string, unknown>;
  return (
    typeof payload["message_id"] === "string" &&
    typeof payload["body"] === "string" &&
    (payload["body_format"] === "v1" ||
      payload["body_format"] === "v2" ||
      payload["body_format"] === "v3") &&
    typeof payload["edited_at"] === "string" &&
    typeof payload["edit_count"] === "number" &&
    typeof payload["is_edited"] === "boolean" &&
    (payload["link_safety_state"] === undefined ||
      typeof payload["link_safety_state"] === "string") &&
    (payload["status"] === undefined ||
      payload["status"] === "active" ||
      payload["status"] === "deleted") &&
    (payload["is_removed"] === undefined || typeof payload["is_removed"] === "boolean") &&
    (payload["deleted_at"] === undefined ||
      payload["deleted_at"] === null ||
      typeof payload["deleted_at"] === "string") &&
    (payload["updated_at"] === undefined || typeof payload["updated_at"] === "string")
  );
}

export interface WSPinUpdatedEvent {
  type: "pin.updated";
  target_type: "channel" | "dm";
  target_id: string;
  message_id: string;
  pin?: {
    message_id: string;
    actor_user_id: string;
    pinned: boolean;
  };
}

/**
 * A channel or group gained participants (issue #398).
 *
 * Names nobody by design: the server broadcasts only counts, because who may
 * see a roster is a per-reader decision the details endpoint makes and a
 * fan-out to every subscriber cannot. Receipt means "your view of this target
 * is stale", so the handler refetches — exactly like pin.updated.
 */
export interface WSMembersAddedEvent {
  type: "members.added";
  target_type: "channel" | "dm";
  target_id: string;
  members?: {
    actor_user_id: string;
    added_count: number;
    member_count: number;
  };
}

/**
 * A conversation the current user can now see (issue #398).
 *
 * The only user-scoped event in this protocol. It arrives *without* a
 * subscription to its target, by design: it is sent to someone who has just
 * been added to a channel or group and therefore cannot be subscribed to it
 * yet. That is why its routing below sits before the subscription guard.
 *
 * It is an invalidation hint carrying no identities and granting no access —
 * the client reacts by refetching the sidebar, which the server re-authorises.
 */
export interface WSConversationAvailableEvent {
  type: "conversation.available";
  target_type: "channel" | "dm";
  target_id: string;
}

/**
 * The reader read this conversation in another tab or on another device.
 *
 * User-scoped like conversation.available, so it is routed before the
 * subscription guard too. It names the conversation only: the client refetches
 * its read state and withdraws the notifications it shows for it.
 */
export interface WSConversationReadEvent {
  type: "conversation.read";
  target_type: "channel" | "dm";
  target_id: string;
}

/**
 * User-scoped event emitted when the user marks a conversation unread from a
 * message in another tab or device (issue #1316). Receiving sessions refetch
 * the sidebar without withdrawing notifications or triggering alerts.
 */
export interface WSConversationUnreadEvent {
  type: "conversation.unread";
  target_type: "channel" | "dm";
  target_id: string;
}

/**
 * read_cursor.updated (issue #1223): where the reader is now in a conversation,
 * after a read or a mark-as-unread in any of their sessions. User-scoped, and
 * parsed at the wire: it names whose it is, and the consumer checks that.
 */
export interface ReadCursorUpdatedEvent {
  workspaceId: string;
  recipientUserId: string;
  target: WSSubscriptionTarget;
  cursor: ReadCursorUpdate;
}

/**
 * A conversation's own metadata changed — today, it was renamed (issue #527).
 *
 * Carries no payload at all, not even the new name: like members.added it means
 * "your view of this target is stale", and the handler converges by refetching
 * the sidebar, which the server re-authorises. That is also what makes it
 * idempotent — a repeat costs one extra refetch and can never produce a second
 * row for the same conversation.
 *
 * One event for channels and groups, because it is one fact and `target_type`
 * already says which kind it is.
 */
export interface WSConversationUpdatedEvent {
  type: "conversation.updated";
  target_type: "channel" | "dm";
  target_id: string;
}

/**
 * A system message was persisted in a conversation — a rename, a departure
 * (issue #527).
 *
 * Route plus message id, and nothing else: not the event type, not the names,
 * not the actor. The message is read back through the same authorized listing
 * every other message goes through, so the broadcast grants nothing and the
 * rendered text can never come from a payload a remote node supplied.
 */
export interface WSConversationEventMessage {
  type: "conversation.event";
  target_type: "channel" | "dm";
  target_id: string;
  message_id: string;
}

/**
 * One message's acknowledgement changed (issue #824).
 *
 * An invalidation hint and nothing else: it names the message and the
 * conversation, and the handler re-reads the authorised summary for exactly
 * that message. The server deliberately puts no state on the wire — who
 * answered and how many are outstanding are a per-reader answer, and a
 * broadcast has no way to make one — so there is nothing here to apply
 * directly, and nothing here that a subscriber was not already allowed to know.
 */
export interface WSAcknowledgementUpdatedEvent {
  type: "message.acknowledgement_updated";
  target_type: "channel" | "dm";
  target_id: string;
  message_id: string;
}

/**
 * An attachment's antimalware verdict changed (RF-22).
 *
 * Produced by file-service and relayed over the same bus and the same
 * subscription fan-out as pin.updated, so it arrives only for a target this
 * client may already read. Like pin.updated it is an invalidation hint: the
 * handler refetches the authoritative list rather than patching a status in
 * place, which is what keeps a refetch and an event arriving together from
 * disagreeing.
 *
 * The payload carries no filename, no size and no scanner detail — the server
 * is deliberately not describing files over a broadcast.
 */
export interface WSAttachmentStatusEvent {
  type: "attachment.status";
  target_type: "channel" | "dm";
  target_id: string;
  attachment?: {
    attachment_id: string;
    /** One of the three states file-service persists. */
    status: "pending_scan" | "clean" | "rejected";
    updated_at: string;
  };
}

export interface WSClientErrorEvent {
  type: "error";
  operation?: string;
  code: string;
  retry_after?: number;
}

export interface WSSubscribedEvent {
  type: "subscribed";
  operation: "subscribe";
  target_type: "channel" | "dm";
  target_id: string;
}

export interface WSSubscriptionTarget {
  kind: "channel" | "dm";
  targetId: string;
}

interface UseChatWebSocketOptions {
  kind: "channel" | "dm";
  targetId: string;
  additionalTargets?: readonly WSSubscriptionTarget[];
  onMessageCreated: (event: WSMessageCreatedEvent) => void;
  onMessageBlocked?: (event: WSMessageBlockedEvent) => void;
  onMessageLinkSafetyChanged?: (event: WSMessageLinkSafetyChangedEvent) => void;
  /** Issue #807: one link of a message the reader holds changed state. */
  onMessageLinkUpdated?: (event: WSMessageLinkUpdatedEvent) => void;
  onMessageUpdated?: (event: WSMessageUpdatedEvent) => void;
  onReactionUpdated?: (event: WSReactionUpdatedEvent) => void;
  onTypingUpdated?: (event: WSTypingUpdatedEvent) => void;
  onPinUpdated?: (event: WSPinUpdatedEvent) => void;
  onMembersAdded?: (event: WSMembersAddedEvent) => void;
  onAttachmentStatus?: (event: WSAttachmentStatusEvent) => void;
  onConversationAvailable?: (event: WSConversationAvailableEvent) => void;
  onConversationRead?: (event: WSConversationReadEvent) => void;
  onConversationUnread?: (event: WSConversationUnreadEvent) => void;
  onReadCursorUpdated?: (event: ReadCursorUpdatedEvent) => void;
  onConversationUpdated?: (event: WSConversationUpdatedEvent) => void;
  onConversationEvent?: (event: WSConversationEventMessage) => void;
  /** Issue #824: one message's acknowledgement changed; re-read just that one. */
  onAcknowledgementUpdated?: (event: WSAcknowledgementUpdatedEvent) => void;
  onReactionError?: (event: WSClientErrorEvent) => void;
  onSubscriptionError?: (event: WSClientErrorEvent) => void;
  onSubscribed?: (event: WSSubscribedEvent) => void;
}

export interface ChatWebSocketActions {
  toggleReaction: (messageId: string, emoji: string) => boolean;
  /**
   * Declares this user's typing intent for the primary target. Returns false
   * when the shared socket is not open, the same "nothing sent, caller may
   * retry" contract toggleReaction uses. Never sends the composer's content —
   * only the boolean state.
   */
  sendTyping: (isTyping: boolean) => boolean;
  /** Shared connection state, for discreet feedback and diagnosis. */
  connectionStatus: ChatSocketStatus;
}

interface SubscriptionControl {
  generation: number;
  expected: Map<string, WSSubscriptionTarget>;
  pending: Set<string>;
  confirmed: Set<string>;
  primaryAcknowledgement: WSSubscribedEvent | null;
  attempts: number;
  timer: number | null;
}

function subscriptionTargetKey({ kind, targetId }: WSSubscriptionTarget): string {
  return `${kind}:${targetId}`;
}

export function useChatWebSocket({
  kind,
  targetId,
  additionalTargets,
  onMessageCreated,
  onMessageBlocked,
  onMessageLinkSafetyChanged,
  onMessageLinkUpdated,
  onMessageUpdated,
  onReactionUpdated,
  onTypingUpdated,
  onPinUpdated,
  onMembersAdded,
  onAttachmentStatus,
  onConversationAvailable,
  onConversationRead,
  onConversationUnread,
  onReadCursorUpdated,
  onConversationUpdated,
  onConversationEvent,
  onAcknowledgementUpdated,
  onReactionError,
  onSubscriptionError,
  onSubscribed,
}: UseChatWebSocketOptions): ChatWebSocketActions {
  const normalizedTargetId = normalizeChatTargetId(targetId);
  const seenTargets = new Set<string>();
  const subscriptionTargets = [
    { kind, targetId: normalizedTargetId },
    ...(additionalTargets ?? []).map(({ kind: targetKind, targetId: additionalTargetId }) => ({
      kind: targetKind,
      targetId: normalizeChatTargetId(additionalTargetId),
    })),
  ].filter(({ kind: targetKind, targetId: subscriptionTargetId }) => {
    const key = `${targetKind}:${subscriptionTargetId}`;
    if (!subscriptionTargetId || seenTargets.has(key)) return false;
    seenTargets.add(key);
    return true;
  });
  const subscriptionSignature = JSON.stringify(subscriptionTargets);
  const primaryTargetSignature = JSON.stringify(subscriptionTargets[0] ?? null);
  // Keep the callback current without restarting the effect.
  const onMessageRef = useRef(onMessageCreated);
  const onMessageBlockedRef = useRef(onMessageBlocked);
  const onLinkSafetyRef = useRef(onMessageLinkSafetyChanged);
  const onLinkUpdatedRef = useRef(onMessageLinkUpdated);
  const onMessageUpdatedRef = useRef(onMessageUpdated);
  const onReactionRef = useRef(onReactionUpdated);
  const onTypingRef = useRef(onTypingUpdated);
  const onPinRef = useRef(onPinUpdated);
  const onMembersRef = useRef(onMembersAdded);
  const onAttachmentStatusRef = useRef(onAttachmentStatus);
  const onConversationAvailableRef = useRef(onConversationAvailable);
  const onConversationReadRef = useRef(onConversationRead);
  const onConversationUnreadRef = useRef(onConversationUnread);
  const onReadCursorUpdatedRef = useRef(onReadCursorUpdated);
  const onConversationUpdatedRef = useRef(onConversationUpdated);
  const onConversationEventRef = useRef(onConversationEvent);
  const onAcknowledgementUpdatedRef = useRef(onAcknowledgementUpdated);
  const onReactionErrorRef = useRef(onReactionError);
  const onSubscriptionErrorRef = useRef(onSubscriptionError);
  const onSubscribedRef = useRef(onSubscribed);
  const socketRef = useRef<ChatSocketHandle | null>(null);
  // Stable for the life of this hook instance, across effect re-runs and the
  // double mount StrictMode performs. It is what the shared connection records
  // interest under, so two hooks watching one channel are two owners of it
  // rather than two subscribe/unsubscribe pairs racing each other.
  const consumerIdRef = useRef<string | null>(null);
  consumerIdRef.current ??= `chat-ws-${++nextConsumerId}`;
  const [connectionStatus, setConnectionStatus] = useState<ChatSocketStatus>("connecting");
  const desiredTargetsRef = useRef(subscriptionTargets);
  const subscriptionControlRef = useRef<SubscriptionControl | null>(null);
  useLayoutEffect(() => {
    onMessageRef.current = onMessageCreated;
    onMessageBlockedRef.current = onMessageBlocked;
    onLinkSafetyRef.current = onMessageLinkSafetyChanged;
    onLinkUpdatedRef.current = onMessageLinkUpdated;
    onMessageUpdatedRef.current = onMessageUpdated;
    onReactionRef.current = onReactionUpdated;
    onTypingRef.current = onTypingUpdated;
    onPinRef.current = onPinUpdated;
    onMembersRef.current = onMembersAdded;
    onAttachmentStatusRef.current = onAttachmentStatus;
    onConversationAvailableRef.current = onConversationAvailable;
    onConversationReadRef.current = onConversationRead;
    onConversationUnreadRef.current = onConversationUnread;
    onReadCursorUpdatedRef.current = onReadCursorUpdated;
    onConversationUpdatedRef.current = onConversationUpdated;
    onConversationEventRef.current = onConversationEvent;
    onAcknowledgementUpdatedRef.current = onAcknowledgementUpdated;
    onReactionErrorRef.current = onReactionError;
    onSubscriptionErrorRef.current = onSubscriptionError;
    onSubscribedRef.current = onSubscribed;
  });
  useLayoutEffect(() => {
    desiredTargetsRef.current = JSON.parse(subscriptionSignature) as WSSubscriptionTarget[];
  }, [subscriptionSignature]);

  const toggleReaction = useCallback((messageId: string, emoji: string) => {
    const handle = socketRef.current;
    if (!handle) return false;
    return handle.send({ type: "reaction.toggle", message_id: messageId, emoji });
  }, []);

  // Scoped to the primary target only — the one conversation actually open —
  // same as toggleReaction reading socketRef at call time rather than closing
  // over a stale handle.
  const sendTyping = useCallback(
    (isTyping: boolean) => {
      const handle = socketRef.current;
      if (!handle) return false;
      return handle.send({
        type: isTyping ? "typing.start" : "typing.stop",
        target_type: kind,
        target_id: normalizedTargetId,
      });
    },
    [kind, normalizedTargetId],
  );

  useEffect(() => {
    const primaryTarget = JSON.parse(primaryTargetSignature) as WSSubscriptionTarget | null;
    if (!primaryTarget) return;
    const primaryTargetKey = subscriptionTargetKey(primaryTarget);
    const consumerId = consumerIdRef.current!;
    let closed = false;
    let handle: ChatSocketHandle | null = null;

    // A control belongs to exactly one socket generation. Anything arriving
    // for an older generation — a late acknowledgement, a queued recovery —
    // is dropped rather than applied to the connection that replaced it.
    const currentSubscriptionControl = (generation: number) => {
      const control = subscriptionControlRef.current;
      return !closed && control?.generation === generation ? control : null;
    };

    const clearSubscriptionRecoveryTimer = (control: SubscriptionControl | null) => {
      if (!control || control.timer === null) return;
      window.clearTimeout(control.timer);
      control.timer = null;
    };

    const completeSubscriptionRecovery = (control: SubscriptionControl) => {
      if (control.pending.size > 0) return false;
      clearSubscriptionRecoveryTimer(control);
      control.attempts = 0;
      return true;
    };

    /**
     * Adopts targets the connection reports are already live because another
     * consumer holds them.
     *
     * No frame was sent for those, so no `subscribed` acknowledgement is coming
     * — waiting for one would leave the caller permanently un-resynchronised the
     * moment two views share a conversation. The acknowledgement is synthesised
     * from what the connection already knows to be true.
     */
    const adoptSharedSubscriptions = (control: SubscriptionControl, keys: readonly string[]) => {
      for (const key of keys) {
        if (!control.pending.delete(key)) continue;
        control.confirmed.add(key);
        const target = control.expected.get(key);
        if (!target || key !== primaryTargetKey) continue;
        control.primaryAcknowledgement = {
          type: "subscribed",
          operation: "subscribe",
          target_type: target.kind,
          target_id: target.targetId,
        };
      }
    };

    /** Declares this consumer's targets to the connection, which owns the frames. */
    const declareTargets = (control: SubscriptionControl) => {
      adoptSharedSubscriptions(
        control,
        setConsumerSubscriptions(consumerId, [...control.expected.values()]),
      );
    };

    const scheduleSubscriptionRecovery = (generation: number) => {
      const control = currentSubscriptionControl(generation);
      if (
        !control ||
        !handle?.isOpen() ||
        control.timer !== null ||
        control.attempts >= MAX_SUBSCRIPTION_RECOVERY_ATTEMPTS
      ) {
        return;
      }
      if (control.pending.size === 0) {
        control.confirmed.clear();
        control.primaryAcknowledgement = null;
        for (const key of control.expected.keys()) control.pending.add(key);
      }
      const delay = Math.min(
        SUBSCRIPTION_RETRY_BASE_DELAY_MS * 2 ** control.attempts,
        SUBSCRIPTION_RETRY_MAX_DELAY_MS,
      );
      control.attempts += 1;
      control.timer = window.setTimeout(() => {
        const activeControl = currentSubscriptionControl(generation);
        if (!activeControl || activeControl.generation !== control.generation) return;
        activeControl.timer = null;
        resendConsumerSubscriptions(consumerId, activeControl.pending);
      }, delay);
    };

    // ── Routing ──────────────────────────────────────────────────────────────
    // Declared here rather than at module scope because each one closes over the
    // consumer's callback refs and this effect's socket handle. Every one of them
    // returns true when it consumed the frame.

    function routeSubscriptionAck(
      control: SubscriptionControl,
      d: Record<string, unknown>,
      incoming: IncomingTarget,
    ): boolean {
      if (d["type"] !== "subscribed" || d["operation"] !== "subscribe") return false;
      if (!control.expected.has(incoming.key)) return false;
      const acknowledgement = incoming.data as unknown as WSSubscribedEvent;
      const wasPending = control.pending.delete(incoming.key);
      control.confirmed.add(incoming.key);
      if (incoming.key === primaryTargetKey) {
        control.primaryAcknowledgement = acknowledgement;
      }
      if (wasPending && completeSubscriptionRecovery(control)) {
        onSubscribedRef.current?.(control.primaryAcknowledgement ?? acknowledgement);
      }
      return true;
    }

    function routeClientError(
      control: SubscriptionControl,
      d: Record<string, unknown>,
      generation: number,
      incoming: IncomingTarget,
    ): boolean {
      if (d["type"] !== "error" || typeof d["code"] !== "string") return false;
      const clientError = d as unknown as WSClientErrorEvent;
      if (d["operation"] !== "subscribe") {
        onReactionErrorRef.current?.(clientError);
        return true;
      }
      // Older servers did not identify a failed subscription, so retain their
      // conservative handling. Newer frames are target-scoped: an additional
      // sidebar subscription must not make the currently open conversation
      // appear disconnected.
      if (incoming.type && !control.expected.has(incoming.key)) return true;
      onSubscriptionErrorRef.current?.(clientError);
      if (d["code"] === "room_subscription_unavailable" && handle?.isOpen()) {
        scheduleSubscriptionRecovery(generation);
      }
      return true;
    }

    // Routed before the subscription guard on purpose. conversation.available
    // exists precisely for a target the client is not subscribed to yet, so
    // requiring a subscription would drop the one message that tells a
    // newly-added user their sidebar is stale; message.blocked is addressed to a
    // user rather than to a conversation and carries no target to match against,
    // and without it the author of a blocked message would sit on "checking
    // links…" forever.
    function routeUnscopedEvent(d: Record<string, unknown>, incoming: IncomingTarget): boolean {
      if (d["type"] === "conversation.available" && incoming.id && incoming.type) {
        onConversationAvailableRef.current?.(
          incoming.data as unknown as WSConversationAvailableEvent,
        );
        return true;
      }
      if (d["type"] === "conversation.read" && incoming.id && incoming.type) {
        onConversationReadRef.current?.(incoming.data as unknown as WSConversationReadEvent);
        return true;
      }
      if (d["type"] === "conversation.unread" && incoming.id && incoming.type) {
        onConversationUnreadRef.current?.(incoming.data as unknown as WSConversationUnreadEvent);
        return true;
      }
      if (d["type"] === "read_cursor.updated") {
        const event = readCursorUpdatedEvent(d, incoming);
        if (event) onReadCursorUpdatedRef.current?.(event);
        return true;
      }
      if (d["type"] === "message.blocked" && typeof d["message_id"] === "string") {
        onMessageBlockedRef.current?.(incoming.data as unknown as WSMessageBlockedEvent);
        return true;
      }
      return false;
    }

    // Delivered for any subscribed target rather than only the primary one
    // (RF-22): none of these is a mutating action the user just took. A scan
    // verdict, a link-safety reconciliation, a rename or a departure lands
    // seconds or minutes later, quite possibly while the reader is looking at a
    // different conversation — and the correction still has to be applied, or a
    // message that stopped being safe stays drawn as safe because its tab is in
    // the background.
    function routeSubscribedTargetEvent(
      d: Record<string, unknown>,
      incoming: IncomingTarget,
    ): boolean {
      if (routeLinkSafetyEvent(d, incoming)) return true;
      if (d["type"] === "message.created") {
        onMessageRef.current(incoming.data as unknown as WSMessageCreatedEvent);
        return true;
      }
      if (d["type"] === "attachment.status") {
        onAttachmentStatusRef.current?.(incoming.data as unknown as WSAttachmentStatusEvent);
        return true;
      }
      if (routeAcknowledgementUpdated(d, incoming)) return true;
      return routeConversationEvent(d, incoming);
    }

    /**
     * RF-21 and issue #807: the aggregate correction and the per-link update,
     * both about one message. A frame naming no message has nothing to apply
     * to; a malformed block is dropped rather than handed on.
     */
    function routeLinkSafetyEvent(d: Record<string, unknown>, incoming: IncomingTarget): boolean {
      const type = d["type"];
      const aboutOne = typeof d["message_id"] === "string";
      if (type === "message.link_safety_changed" && aboutOne) {
        if (isLinkSafetyPayload(d)) {
          onLinkSafetyRef.current?.(incoming.data as unknown as WSMessageLinkSafetyChangedEvent);
        }
        return true;
      }
      if (type === "message.link_updated" && aboutOne) {
        if (isLinkUpdatePayload(d)) {
          onLinkUpdatedRef.current?.(incoming.data as unknown as WSMessageLinkUpdatedEvent);
        }
        return true;
      }
      return false;
    }

    /**
     * Issue #824. One message's acknowledgement changed; re-read that one.
     *
     * Its own router rather than another branch inside routeConversationEvent:
     * that function is already at the complexity the project allows, and a hint
     * that is neither a conversation update nor a system message does not belong
     * in the function named for those two anyway.
     *
     * Gated on the message id for the same reason its neighbours are — a frame
     * naming nothing to re-read is a frame with nothing to do.
     */
    function routeAcknowledgementUpdated(
      d: Record<string, unknown>,
      incoming: IncomingTarget,
    ): boolean {
      if (
        d["type"] !== "message.acknowledgement_updated" ||
        !incoming.type ||
        typeof d["message_id"] !== "string"
      ) {
        return false;
      }
      onAcknowledgementUpdatedRef.current?.(
        incoming.data as unknown as WSAcknowledgementUpdatedEvent,
      );
      return true;
    }

    /**
     * Issue #947. The server withheld a delivery to this connection because it
     * could not prove access, and has since proven it: the target is to be read
     * back. The answer is the one a resubscription already triggers — this
     * hook's resync point — so consumers need nothing new.
     *
     * Decided by the named target alone. The server cleared its gap when it
     * queued this frame, so dropping it because some *other* target of this
     * consumer is still pending would lose it for good. A target that is itself
     * still pending is left to its acknowledgement, which resynchronises anyway.
     */
    function routeSyncRequired(
      control: SubscriptionControl,
      d: Record<string, unknown>,
      incoming: IncomingTarget,
    ): boolean {
      if (d["type"] !== "conversation.sync_required") return false;
      if (incoming.type && control.confirmed.has(incoming.key)) {
        onSubscribedRef.current?.(
          control.primaryAcknowledgement ?? {
            type: "subscribed",
            operation: "subscribe",
            target_type: incoming.type,
            target_id: incoming.id,
          },
        );
      }
      return true;
    }

    // An event with no recognised target type is not one this protocol produces
    // and is dropped.
    function routeConversationEvent(d: Record<string, unknown>, incoming: IncomingTarget): boolean {
      if (d["type"] === "conversation.updated" && incoming.type) {
        onConversationUpdatedRef.current?.(incoming.data as unknown as WSConversationUpdatedEvent);
        return true;
      }
      if (
        d["type"] === "conversation.event" &&
        incoming.type &&
        typeof d["message_id"] === "string"
      ) {
        onConversationEventRef.current?.(incoming.data as unknown as WSConversationEventMessage);
        return true;
      }
      return false;
    }

    // Split in two along what the frame is about: an edit, a reaction or a pin
    // changes a message that is on screen; typing and a new member change the
    // room around it. Both are scoped to the primary target because they are the
    // consequence of an action someone took in the conversation being read.
    function routePrimaryTargetEvent(d: Record<string, unknown>, incoming: IncomingTarget): void {
      if (routeMessageMutation(d, incoming)) return;
      routeRoomActivity(d, incoming);
    }

    function routeMessageMutation(d: Record<string, unknown>, incoming: IncomingTarget): boolean {
      if (d["type"] === "message.updated" && isMessageUpdatedEvent(incoming.data)) {
        onMessageUpdatedRef.current?.(incoming.data);
        return true;
      }
      if (d["type"] === "reaction.updated") {
        onReactionRef.current?.(incoming.data as unknown as WSReactionUpdatedEvent);
        return true;
      }
      if (d["type"] === "pin.updated") {
        onPinRef.current?.(incoming.data as unknown as WSPinUpdatedEvent);
        return true;
      }
      return false;
    }

    function routeRoomActivity(d: Record<string, unknown>, incoming: IncomingTarget): void {
      if (d["type"] === "typing.updated") {
        onTypingRef.current?.(incoming.data as unknown as WSTypingUpdatedEvent);
      } else if (d["type"] === "members.added") {
        onMembersRef.current?.(incoming.data as unknown as WSMembersAddedEvent);
      }
    }

    handle = acquireChatSocket({
      onStatus: (next) => {
        if (!closed) setConnectionStatus(next);
      },

      onOpen: (generation) => {
        if (closed) return;
        const expected = new Map(
          desiredTargetsRef.current.map((target) => [subscriptionTargetKey(target), target]),
        );
        const control: SubscriptionControl = {
          generation,
          expected,
          pending: new Set(expected.keys()),
          confirmed: new Set(),
          primaryAcknowledgement: null,
          attempts: 0,
          timer: null,
        };
        clearSubscriptionRecoveryTimer(subscriptionControlRef.current);
        subscriptionControlRef.current = control;
        // The connection has already re-established what it owns; this only
        // declares what *this* consumer wants of it, which is also the
        // resynchronisation point since the acknowledgement is what the caller
        // waits on.
        declareTargets(control);
        if (control.pending.size === 0 && control.primaryAcknowledgement) {
          onSubscribedRef.current?.(control.primaryAcknowledgement);
        }
      },

      // Routing only. Each route function answers one question — is this frame
      // mine? — and reports whether it consumed the frame, so the order of the
      // guards below *is* the protocol: control frames first, then the events
      // addressed to a user rather than to a conversation, then the subscription
      // check, then events any subscribed target may deliver, and last the ones
      // scoped to the conversation on screen. Nothing here decides what an event
      // means; that is still the consumer's callback.
      onMessage: (d, generation) => {
        const control = currentSubscriptionControl(generation);
        if (!control) return;
        const incoming = incomingTarget(d);
        if (routeSubscriptionAck(control, d, incoming)) return;
        if (routeClientError(control, d, generation, incoming)) return;
        if (routeUnscopedEvent(d, incoming)) return;
        if (!control.expected.has(incoming.key)) return;
        if (routeSyncRequired(control, d, incoming)) return;
        if (routeSubscribedTargetEvent(d, incoming)) return;
        // Mutating actions remain scoped to the primary target.
        if (incoming.key !== primaryTargetKey) return;
        routePrimaryTargetEvent(d, incoming);
      },

      onClose: (generation) => {
        const control = currentSubscriptionControl(generation);
        clearSubscriptionRecoveryTimer(control);
        if (subscriptionControlRef.current === control) subscriptionControlRef.current = null;
      },
    });
    socketRef.current = handle;
    // Seed a control for the generation the handle is already on, so an event
    // that lands between acquiring the socket and its open callback is still
    // routed. onOpen replaces it with the control that owns the subscriptions.
    if (!subscriptionControlRef.current) {
      const seeded = new Map(
        desiredTargetsRef.current.map((target) => [subscriptionTargetKey(target), target]),
      );
      subscriptionControlRef.current = {
        generation: handle.generation(),
        expected: seeded,
        pending: new Set(seeded.keys()),
        confirmed: new Set(),
        primaryAcknowledgement: null,
        attempts: 0,
        timer: null,
      };
    }

    return () => {
      closed = true;
      const control = subscriptionControlRef.current;
      clearSubscriptionRecoveryTimer(control);
      subscriptionControlRef.current = null;
      const releasing = handle;
      handle = null;
      socketRef.current = null;
      // Interest is dropped, not the subscription: the connection unsubscribes
      // only if nobody else declared this target. Sending the frame from here is
      // what used to cut the sidebar off from a channel the message list happened
      // to close.
      releaseConsumerSubscriptions(consumerId);
      releasing?.release();
    };
  }, [primaryTargetSignature]);

  useEffect(() => {
    const control = subscriptionControlRef.current;
    const handle = socketRef.current;
    if (!control || !handle?.isOpen()) return;

    const consumerId = consumerIdRef.current!;
    const primaryTarget = JSON.parse(primaryTargetSignature) as WSSubscriptionTarget | null;
    const primaryTargetKey = primaryTarget ? subscriptionTargetKey(primaryTarget) : "";
    const targets = JSON.parse(subscriptionSignature) as WSSubscriptionTarget[];
    const nextTargets = new Map(targets.map((target) => [subscriptionTargetKey(target), target]));
    let awaited = control.pending.size > 0;
    const adopted: string[] = [];
    for (const [key] of control.expected) {
      if (nextTargets.has(key)) continue;
      control.expected.delete(key);
      control.pending.delete(key);
      control.confirmed.delete(key);
    }
    for (const [key, target] of nextTargets) {
      if (control.expected.has(key)) continue;
      control.expected.set(key, target);
      control.pending.add(key);
      awaited = true;
    }
    // One declaration for the whole new set. The connection works out which
    // targets genuinely arrived and which genuinely left; a target this consumer
    // dropped but another still wants produces no unsubscribe at all.
    adopted.push(...setConsumerSubscriptions(consumerId, targets));
    for (const key of adopted) {
      if (!control.pending.delete(key)) continue;
      control.confirmed.add(key);
      const target = control.expected.get(key);
      if (target && key === primaryTargetKey) {
        control.primaryAcknowledgement = {
          type: "subscribed",
          operation: "subscribe",
          target_type: target.kind,
          target_id: target.targetId,
        };
      }
    }
    if (control.pending.size === 0) {
      if (control.timer !== null) window.clearTimeout(control.timer);
      control.timer = null;
      control.attempts = 0;
      if (awaited && control.primaryAcknowledgement) {
        onSubscribedRef.current?.(control.primaryAcknowledgement);
      }
    }
  }, [subscriptionSignature, primaryTargetSignature]);

  return { toggleReaction, sendTyping, connectionStatus };
}
