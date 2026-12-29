import { useCallback } from "react";

import { normalizeLinkSafety } from "../chatTypes";
import { linkUpdateNeedsSnapshot, parseMessageLink } from "../messageLinks";
import {
  useChatWebSocket,
  type WSAttachmentStatusEvent,
  type WSClientErrorEvent,
  type WSAcknowledgementUpdatedEvent,
  type WSConversationEventMessage,
  type WSMembersAddedEvent,
  type WSConversationUpdatedEvent,
  type WSMessageBlockedEvent,
  type WSMessageCreatedEvent,
  type WSMessageLinkSafetyChangedEvent,
  type WSMessageLinkUpdatedEvent,
  type WSMessageUpdatedEvent,
  type WSPinUpdatedEvent,
  type WSTypingUpdatedEvent,
} from "../useChatWebSocket";
import { blockedMessageReason } from "./composerReducer";
import { isOrderedBySequence, parseMessageSeq } from "./messageOrder";
import { messageFromCreatedPayload } from "./realtimeMessagePayload";
import {
  createdReadKey,
  realtimeFallbackErrorMessage,
  updatedReadKey,
  type AuthoritativeReads,
} from "./useAuthoritativeReads";
import type { ConversationScope } from "./useConversationScope";
import { useForwardedTargetEvent } from "./useForwardedTargetEvent";
import type { ReactionEventHandlers } from "./useReactionEvents";
import type { RequestRegistry } from "./useRequestRegistry";
import type { SecurityReconciliation } from "./useSecurityReconciliation";
import type { Action } from "./types";

type MessageUpdate = NonNullable<WSMessageUpdatedEvent["message_update"]>;

/** Events this hook does not act on, forwarded to whoever asked for them. */
export interface RealtimeListeners {
  onPinUpdated?: (event: WSPinUpdatedEvent) => void;
  onMembersAdded?: (event: WSMembersAddedEvent) => void;
  onConversationUpdated?: (event: WSConversationUpdatedEvent) => void;
  /**
   * Issue #469: called on a conversation.event for the active target, after
   * the timeline has reconciled it.
   *
   * A membership removal writes a system message and publishes exactly this
   * signal — there is no members.removed, and adding one would be a second
   * protocol for a fact this one already carries. The frame names only the
   * message, so a listener cannot tell which kind of event it was; the honest
   * response is the same refetch every other invalidation here performs.
   */
  onConversationEvent?: (event: WSConversationEventMessage) => void;
  onAttachmentStatus?: (event: WSAttachmentStatusEvent) => void;
  onTypingUpdated?: (event: WSTypingUpdatedEvent) => void;
  /**
   * Issue #896: called when the subscription comes back ready — the resync
   * point below — so state kept outside the timeline (the pins) re-reads what a
   * disconnect may have hidden from it.
   */
  onSubscriptionReady?: () => void;
}

export interface MessageRealtime {
  /** Sends a reaction toggle; false when the shared socket is not open. */
  toggleReaction: (messageId: string, emoji: string) => boolean;
  /** Declares this user's typing intent; false when the shared socket is not open. */
  sendTyping: (isTyping: boolean) => boolean;
}

interface Options {
  scope: ConversationScope;
  dispatch: (action: Action) => void;
  fallbacks: RequestRegistry;
  reads: AuthoritativeReads;
  reactions: ReactionEventHandlers;
  reconciliation: SecurityReconciliation;
  /**
   * Issue #824. Re-reads the acknowledgement summaries this view holds when the
   * subscription comes back ready, so a reconnect reconciles against the server
   * instead of trusting a cache that may have gone stale off-socket.
   */
  reconcileAcknowledgements?: () => void;
  /**
   * Issue #824. Re-reads one message's acknowledgement, because the server said
   * that message changed. Targeted rather than conversation-wide: the event
   * names the message, so exactly that message is asked about.
   */
  reconcileAcknowledgement?: (messageId: string) => void;
  /**
   * Issue #947. Reads back what the socket may have missed while it was down,
   * or while the server could not prove access to deliver it.
   */
  catchUpTimeline?: () => void;
  /** Told when an event took a message out of the timeline. */
  notifyRemoved: () => void;
  listeners: RealtimeListeners;
}

/** True when an update announces the message is gone rather than edited. */
function updateWithdrawsMessage(update: MessageUpdate): boolean {
  return update.is_removed === true || update.status === "deleted";
}

/**
 * The conversation's WebSocket subscription, and everything it delivers.
 *
 * Two shapes of event arrive here. One carries what it announces — a full
 * message DTO, a link-safety verdict, a reaction list — and is applied without
 * a request. The other carries only a route, because the server could not or
 * would not put the content on the wire, and is resolved by reading the message
 * back. Both end in the same reducer transitions, so a rolling deploy that
 * downgrades one to the other changes only the number of requests.
 *
 * Every handler filters on the active target before doing anything, on top of
 * the WebSocket hook's own filter: an event about another conversation must
 * never reach this one's state.
 */
export function useMessageRealtime({
  scope,
  dispatch,
  fallbacks,
  reads,
  reactions,
  reconciliation,
  reconcileAcknowledgements,
  reconcileAcknowledgement,
  catchUpTimeline,
  notifyRemoved,
  listeners,
}: Options): MessageRealtime {
  const { targetId, kind } = scope;
  const { readCreatedMessage, readMessageSnapshot, readConversationEventSnapshot } = reads;

  /**
   * A new message.
   *
   * Primary path: the event carries the full DTO, which is mapped and inserted
   * with no additional GET. Fallback path: the payload is absent (an old server
   * during a rolling deploy), so the message is read back rather than lost. So
   * is one that does not say where it goes in a timeline ordered by message_seq
   * (issue #1221).
   */
  const handleMessageCreated = useCallback(
    (event: WSMessageCreatedEvent) => {
      const loadKey = scope.key;
      // Double-check target (the ws hook already filters, but guard here too).
      if (event.target_id !== targetId) return;
      const unplaced =
        isOrderedBySequence(scope.messages()) &&
        parseMessageSeq(event.payload?.message_seq) === undefined;
      if (!event.payload || unplaced) {
        readCreatedMessage(event.message_id);
        return;
      }
      fallbacks.cancel(createdReadKey(event.message_id));
      const message = messageFromCreatedPayload(event.payload);
      if (!scope.isCurrent(loadKey)) return;
      dispatch({ type: "ws_received", message: scope.sanitize(message) });
    },
    [dispatch, fallbacks, readCreatedMessage, scope, targetId],
  );

  /**
   * RF-21: the author's message was refused.
   *
   * Without this the composer's "checking links…" bubble had no event that would
   * ever change it — the backend took the message to a terminal state and told
   * nobody — so the author was left believing a send was still in flight.
   *
   * The event is addressed to the author alone and carries no content, so there
   * is nothing to render from it: the pending bubble is removed and the send
   * error explains why. Removing rather than rewriting is deliberate — the
   * message was never published, so leaving a husk of it in the transcript would
   * suggest otherwise.
   */
  const handleMessageBlocked = useCallback(
    (event: WSMessageBlockedEvent) => {
      dispatch({
        type: "message_blocked",
        messageId: event.message_id,
        reason: blockedMessageReason(event.reason),
      });
    },
    [dispatch],
  );

  /**
   * RF-21: a published message's link-safety state changed (issue #135).
   *
   * This is the convergence path for a reconciliation that landed after the
   * message was delivered — the notice disappearing when a verdict finally
   * arrives, or the links being withdrawn when one turns out to be malicious.
   * Unlike message.blocked it never removes the message: it was published, and it
   * stays published.
   *
   * The event's own `link_safety.state` is preferred and the envelope's is not
   * consulted for the value, so a payload the server stripped simply carries the
   * conservative fallback normalizeLinkSafety produces for an unknown value.
   */
  const handleLinkSafetyChanged = useCallback(
    (event: WSMessageLinkSafetyChangedEvent) => {
      dispatch({
        type: "link_safety_changed",
        messageId: event.message_id,
        state: normalizeLinkSafety(event.link_safety?.state),
        updatedAt: event.link_safety.updated_at,
      });
    },
    [dispatch],
  );

  /**
   * Issue #807: one link of a message changed state. Every occurrence is
   * matched by the target's stable key, which survives redaction. A condemned
   * target arrives without its URL — nothing in the event could tell this
   * client which span to withhold — and a target released from condemnation
   * needs the text the server withheld; both are re-read from the
   * authoritative endpoint, which answers with the body and the links. Every
   * other update patches the occurrences in place; a malformed entity is
   * dropped, and the next read converges it.
   */
  const handleLinkUpdated = useCallback(
    (event: WSMessageLinkUpdatedEvent) => {
      const link = parseMessageLink(event.link_update.link);
      if (!link) return;
      // A condemnation, or the release of an occurrence this client holds
      // blocked, needs the body only the server can produce: the redacted
      // text, or the text it withheld. Either way the message is re-read.
      const rendered = scope.messages().find((message) => message.id === event.message_id);
      if (linkUpdateNeedsSnapshot(rendered?.links, link)) {
        readMessageSnapshot(event.message_id, false);
        return;
      }
      dispatch({ type: "link_updated", messageId: event.message_id, link });
    },
    [dispatch, readMessageSnapshot, scope],
  );

  /**
   * An update that carries what it announces.
   *
   * The tombstone is recorded before anything else, so a read already in flight
   * cannot bring the message back. A create this client is still waiting on for
   * the same message is abandoned in favour of one authoritative read, which is
   * what keeps a delete that overtakes its own create terminal.
   */
  const applyDeliveredUpdate = useCallback(
    (event: WSMessageUpdatedEvent, update: MessageUpdate) => {
      const messageId = update.message_id;
      const withdrawn = updateWithdrawsMessage(update);
      if (withdrawn) {
        scope.rememberDeleted(messageId, update.deleted_at ?? update.updated_at ?? null);
      }
      fallbacks.cancel(updatedReadKey(messageId));
      const createdKey = createdReadKey(messageId);
      if (fallbacks.has(createdKey) && !scope.isRendered(messageId)) {
        fallbacks.cancel(createdKey);
        readMessageSnapshot(messageId, true);
      }
      dispatch({ type: "message_updated", event });
      if (withdrawn) notifyRemoved();
    },
    [dispatch, fallbacks, notifyRemoved, readMessageSnapshot, scope],
  );

  const handleMessageUpdated = useCallback(
    (event: WSMessageUpdatedEvent) => {
      if (event.target_id !== targetId) return;
      const update = event.message_update;
      if (update) {
        applyDeliveredUpdate(event, update);
        return;
      }
      const messageId = event.message_id;
      if (!messageId) return;
      readMessageSnapshot(messageId, fallbacks.has(createdReadKey(messageId)));
    },
    [applyDeliveredUpdate, fallbacks, readMessageSnapshot, targetId],
  );

  const handleSubscriptionError = useCallback(
    (event: WSClientErrorEvent) => {
      // Issue #475: a conversation open when membership is revoked learns
      // about it here, via the same non-enumerating rejection the server
      // already uses for subscribe (room_access_denied) — converge on the
      // same access-denied state a fresh 404 produces, rather than reporting
      // it as a realtime hiccup the reader could "tentar novamente".
      if (event.code === "room_access_denied") {
        dispatch({ type: "denied" });
        return;
      }
      dispatch({ type: "ws_fetch_error", error: realtimeFallbackErrorMessage });
    },
    [dispatch],
  );

  // Issue #824. One event, one message, one re-read. The handler applies nothing
  // itself: the frame carries no acknowledgement state, so the only thing to do
  // with it is ask the authorised endpoint — which is also what keeps a
  // redelivered event idempotent, since two reads of the same message return the
  // same answer.
  const handleAcknowledgementUpdated = useCallback(
    (event: WSAcknowledgementUpdatedEvent) => {
      if (!event.message_id) return;
      reconcileAcknowledgement?.(event.message_id);
    },
    [reconcileAcknowledgement],
  );

  const { reconcilePendingLinkScans, refreshAuthoritativeMessageSecurity } = reconciliation;
  const { onSubscriptionReady } = listeners;
  const handleSubscribed = useCallback(() => {
    dispatch({ type: "ws_subscription_ready" });
    // Issue #947. The timeline itself: a message persisted while the socket was
    // down, or withheld because the server could not prove access, is read back
    // from the listing — the events that would have carried it are gone.
    catchUpTimeline?.();
    reconcilePendingLinkScans();
    refreshAuthoritativeMessageSecurity();
    // Issue #824. A subscription that comes back ready is this client's only
    // signal that it may have missed something, so acknowledgement re-reads the
    // server's own summaries here rather than polling for them. It is the
    // mechanism the two calls above already use; nothing new was invented for
    // acknowledgement, and no event was added to the protocol.
    reconcileAcknowledgements?.();
    onSubscriptionReady?.();
  }, [
    catchUpTimeline,
    dispatch,
    onSubscriptionReady,
    reconcileAcknowledgements,
    reconcilePendingLinkScans,
    refreshAuthoritativeMessageSecurity,
  ]);

  // The timeline reconciles itself from the event (RF-32) while the caller
  // still gets to refresh whatever else lists this destination's files. No
  // polling is introduced: this is the mechanism that already existed.
  const reconcileAttachment = useCallback(
    (event: WSAttachmentStatusEvent) => {
      if (!event.attachment?.attachment_id) return;
      dispatch({
        type: "attachment_status",
        attachmentId: event.attachment.attachment_id,
        status: event.attachment.status,
      });
    },
    [dispatch],
  );

  const target = { kind, targetId };
  const handlePinUpdated = useForwardedTargetEvent(target, listeners.onPinUpdated);
  const handleConversationUpdated = useForwardedTargetEvent(
    target,
    listeners.onConversationUpdated,
  );
  const handleMembersAdded = useForwardedTargetEvent(target, listeners.onMembersAdded);
  const handleTypingUpdated = useForwardedTargetEvent(target, listeners.onTypingUpdated);
  const handleAttachmentStatus = useForwardedTargetEvent(
    target,
    listeners.onAttachmentStatus,
    reconcileAttachment,
  );

  /**
   * Issue #685: a system event was persisted for this conversation — a
   * member added or removed, a rename, an archive, a call starting or
   * ending. The socket carries only the message id ("the message id
   * travels, the message does not"), so this is handled the same way an
   * update with no payload already is: one authorized read, inserted if the
   * timeline does not have it yet. Dedup by id in the reducer is what makes
   * this safe against redelivery or a reconnect replaying the same event.
   *
   * Reconciled internally *and* forwarded (issue #469): the timeline inserts
   * the system message, and a caller that renders anything else about this
   * conversation — the details panel's roster and counters — refetches. Both
   * happen for the same frame because both are stale for the same reason.
   */
  const reconcileConversationEvent = useCallback(
    (event: WSConversationEventMessage) => {
      if (!event.message_id) return;
      readConversationEventSnapshot(event.message_id);
    },
    [readConversationEventSnapshot],
  );
  const handleConversationEvent = useForwardedTargetEvent(
    target,
    listeners.onConversationEvent,
    reconcileConversationEvent,
  );

  const { toggleReaction, sendTyping } = useChatWebSocket({
    kind,
    targetId,
    onMessageCreated: handleMessageCreated,
    onMessageBlocked: handleMessageBlocked,
    onMessageLinkSafetyChanged: handleLinkSafetyChanged,
    onMessageLinkUpdated: handleLinkUpdated,
    onMessageUpdated: handleMessageUpdated,
    onReactionUpdated: reactions.handleReactionUpdated,
    onTypingUpdated: handleTypingUpdated,
    onPinUpdated: handlePinUpdated,
    onMembersAdded: handleMembersAdded,
    onConversationUpdated: handleConversationUpdated,
    onAttachmentStatus: handleAttachmentStatus,
    onConversationEvent: handleConversationEvent,
    onAcknowledgementUpdated: handleAcknowledgementUpdated,
    onReactionError: reactions.handleReactionError,
    onSubscriptionError: handleSubscriptionError,
    onSubscribed: handleSubscribed,
  });

  return { toggleReaction, sendTyping };
}
