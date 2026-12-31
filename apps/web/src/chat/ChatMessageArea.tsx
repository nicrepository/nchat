/**
 * ChatMessageArea — central message area rendered for /chat/channel/:id and /chat/dm/:id.
 *
 * A composition root (issue #834): it resolves the conversation, wires the
 * hooks that own each concern, and lays out the column. Everything it composes
 * lives under ./message-area — the header, the timeline and its viewport, the
 * notices, the pins, the dialogs — so reading this file tells you what a
 * conversation is made of, not how any one part of it works.
 *
 * Security invariants:
 * - Message text is rendered as React text nodes (no dangerouslySetInnerHTML).
 * - Line breaks preserved via CSS white-space: pre-wrap, never via HTML injection.
 * - Route :id is decoded via safeDecodeURIComponent before use and re-encoded on navigate.
 * - localStorage stores only allowlisted recent reaction emojis, scoped by user ID.
 * - No token, attachment, or voice recording is ever written to localStorage or
 *   sessionStorage. The one narrow exception (issue #769, reviewed for security):
 *   a draft's text and the id of the message it replies to are mirrored to
 *   sessionStorage, scoped by user, so an unsent draft survives an F5 — see
 *   chatDraftPersistence.ts.
 * - AbortController in useMessages cancels in-flight requests on target change or unmount.
 * - author_id is never sent; sender identity comes from the server-side JWT.
 * - ChatComposer is keyed by `${kind}:${targetId}`, so its TipTap instance, upload
 *   queue and voice recorder never leak between conversations by construction —
 *   but the *content* they hold now survives that remount via useConversationDrafts
 *   (issue #769), the same way #492's viewport anchors already survive it below.
 *
 * WebSocket realtime delivery:
 * Implemented — see useMessages and useChatWebSocket.
 * Auth uses Sec-WebSocket-Protocol to pass the Bearer token (browser WebSocket
 * upgrade cannot set custom headers; token-in-URL is rejected server-side).
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";

import "./ChatMessageArea.css";
import "../redesign/conversation.css";
import type { Message } from "./chatTypes";
import {
  normalizePriorityIntent,
  standardPriorityIntent,
  type MessagePriorityIntent,
} from "./messagePriority";
import type { MentionType } from "./richTextMarkers";
import { fetchAllowedReactionEmojis } from "./chatApi";
import { usePendingReference } from "./usePendingReference";
import { FailedMessages } from "../redesign/FailedMessages";
import { useFailedMessages } from "../redesign/useFailedMessages";
import { useConversationTarget, withMessageJump } from "./useConversationTarget";
import { useEmojiUsage } from "./emoji/useEmojiUsage";
import { useMessages, type SendResult } from "./useMessages";
import { useLatestRef } from "./messages/useLatestRef";
import { useTypingIndicator } from "./useTypingIndicator";
import type { WSTypingUpdatedEvent } from "./useChatWebSocket";
import { usePins } from "./usePins";
import { selectLatestPin } from "./selectLatestPin";
import { useConversationDetailsPanel } from "./useConversationDetailsPanel";
import { useResourceCallBar } from "./useResourceCallBar";
import ConversationDetailsPanel from "./ConversationDetailsPanel";
import { conversationRenameAction } from "./conversationRename";
import ChatComposer, { type ComposerScheduleOptions } from "./ChatComposer";
import { ScheduledStrip } from "../scheduled/ScheduledStrip";
import { useScheduledMessages } from "../scheduled/useScheduledMessages";
import { noopConversationDrafts } from "./useConversationDrafts";
import { senderLabel } from "./messageDisplay";
import ConversationHeader from "./message-area/ConversationHeader";
import { useBackButton } from "./conversationBack";
import ConversationCallBars from "./message-area/ConversationCallBars";
import ConversationNotices from "./message-area/ConversationNotices";
import { ConnectionNotice } from "../redesign/ConnectionNotice";
import { AccessDeniedState } from "./message-area/ConversationStates";
import PinnedBar from "./message-area/PinnedBar";
import ConversationDialogs from "./message-area/dialogs/ConversationDialogs";
import ConversationTimeline from "./message-area/timeline/ConversationTimeline";
import { useReactionMenu } from "./message-area/timeline/useReactionMenu";
import { useSelectionMode } from "./message-area/timeline/useSelectionMode";
import { quickReactionEmojis } from "./message-area/conversationText";
import { directCallBar } from "./message-area/directCallBar";
import { inertDirectMessage, useDirectMessageAccess } from "./directMessage";
import { useMessageDialogs } from "./message-area/hooks/useMessageDialogs";
import { useTypingIndicatorLabel } from "./message-area/hooks/useTypingIndicatorLabel";
import { useViewportAnchors } from "./message-area/hooks/useViewportAnchors";
import { readEpochOf, type ReadProgress } from "./readCursor";
import { readTargetFromKey } from "./readCursorWriter";
import { confirmedRead } from "./sidebarReadState";

interface ChatMessageAreaProps {
  kind: "channel" | "dm";
}

/** A repeat toggle of the same reaction inside this window is a double-fire. */
const reactionToggleDedupeMs = 300;

/**
 * Whether "conversar com o autor" applies here.
 *
 * Only where a message can be from someone this reader has no DM with yet: a
 * channel, or a group DM. In a 1:1 the author is already the conversation.
 */
function authorDMAction(
  currentUserId: string,
  kind: "channel" | "dm",
  activeDM: { type?: string } | undefined,
  openAuthorDM: (message: Message) => void,
) {
  if (!currentUserId) return undefined;
  if (kind === "channel" || activeDM?.type === "group") return openAuthorDM;
  return undefined;
}

export default function ChatMessageArea({ kind }: ChatMessageAreaProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const target = useConversationTarget(kind);
  const { ctx, targetId, focusMessageId, activeDM, resolvedName } = target;
  // Issue #1367: the author's scheduled messages for this conversation.
  const scheduled = useScheduledMessages(kind, targetId);
  // Issue #769: falls back to a no-op store when the outlet context has not
  // reached AppShell's real one yet (mirrors emptyOutletContext), so a
  // screen rendered before that is ready never behaves as if drafts exist.
  const drafts = ctx.drafts ?? noopConversationDrafts;
  const pendingReference = usePendingReference(location.state, ctx.channels, ctx.dms);
  const [allowedReactionEmojis, setAllowedReactionEmojis] = useState<string[]>([]);
  const [editDisabledIds, setEditDisabledIds] = useState<Set<string>>(new Set());
  const lastReactionToggleRef = useRef({ key: "", at: 0 });
  const {
    usage: emojiUsage,
    remember: rememberReaction,
    changeTone: changeEmojiTone,
  } = useEmojiUsage(ctx.currentUserId);

  const dialogs = useMessageDialogs({ kind, targetId, navigate });
  /*
    The shell's coordinator, never one of this component's own (issue #895): the
    in-flight registry inside it is what makes a second request for a recipient
    already being resolved impossible, and the details panel beside this
    timeline can address the same person. Two registries meant two POSTs. Falls
    back to an inert one for the same reason drafts does — a ChatOutletContext
    fixture that predates the field, never production.

    The lifetime on top of it is this conversation's, stated as the domain
    discriminant the rest of this component already keys everything by. So a
    switch from one conversation to another releases what this surface was
    waiting for, and a reply that arrives afterwards navigates nowhere — while
    leaving untouched anything the details panel is still waiting for.
  */
  const directMessage = useDirectMessageAccess(
    ctx.directMessage ?? inertDirectMessage,
    `${kind}:${targetId}`,
  );
  const openAuthorDM = useCallback(
    (message: Message) => {
      if (message.senderId) directMessage.coordinator.open(message.senderId, directMessage.origin);
    },
    [directMessage],
  );
  const anchors = useViewportAnchors({
    kind,
    targetId,
    currentUserId: ctx.currentUserId,
    channels: ctx.channels,
    dms: ctx.dms,
  });
  // #1082: progress is reported for the conversation the timeline was mounted
  // for, named by its key — never for whatever the route says now, which can
  // already be the next conversation while the previous one's rows are still
  // on screen.
  const reportReadProgress = ctx.reportReadProgress;
  // The server's read point for this conversation, as the sidebar holds it now
  // — not as of opening — so a read on another device reaches the timeline.
  const serverRow = useMemo(
    () => (kind === "channel" ? ctx.channels : ctx.dms).find((item) => item.id === targetId),
    [kind, targetId, ctx.channels, ctx.dms],
  );
  // It may be ahead of the count (#1223), which then is not this epoch's.
  const serverConfirmed = serverRow && confirmedRead(serverRow);
  const serverReadThrough = serverConfirmed?.readThrough;
  const serverUnreadEpoch = readEpochOf(serverConfirmed);
  const serverUnreadCount =
    serverUnreadEpoch === readEpochOf(serverRow?.serverRead)
      ? (serverRow?.serverRead?.unreadCount ?? serverRow?.unreadCount)
      : undefined;
  const [unreadControl, setUnreadControl] = useState<{
    key: string;
    suspended: boolean;
    markedMessageId: string | null;
    error: string | null;
  }>({ key: "", suspended: false, markedMessageId: null, error: null });
  const activeUnreadControl =
    unreadControl.key === anchors.conversationKey
      ? unreadControl
      : { key: anchors.conversationKey, suspended: false, markedMessageId: null, error: null };
  const autoReadSuspended = activeUnreadControl.suspended;
  const autoReadSuspendedRef = useLatestRef(autoReadSuspended);
  const [interactionSignal, setInteractionSignal] = useState(0);
  const markUnreadFromMessage = ctx.markUnreadFromMessage;
  const handleMarkUnreadFromMessage = useCallback(
    async (message: Message) => {
      if (!markUnreadFromMessage || !targetId) return;
      const key = anchors.conversationKey;
      setUnreadControl({ key, suspended: true, markedMessageId: message.id, error: null });
      try {
        await markUnreadFromMessage({ kind, targetId }, message.id);
      } catch {
        setUnreadControl((current) =>
          current.key === key
            ? {
                key,
                suspended: false,
                markedMessageId: null,
                error: "Não foi possível marcar a conversa como não lida. Tente novamente.",
              }
            : current,
        );
      }
    },
    [anchors.conversationKey, kind, markUnreadFromMessage, targetId],
  );
  const handleResumeAutoRead = useCallback(() => {
    setUnreadControl((current) => (current.suspended ? { ...current, suspended: false } : current));
  }, []);
  const onReadProgress = useCallback(
    (conversationKey: string, progress: ReadProgress) => {
      const readTarget = readTargetFromKey(conversationKey);
      if (readTarget) reportReadProgress?.(readTarget, progress);
    },
    [reportReadProgress],
  );
  const exposureContext = ctx.exposureContexts?.get(anchors.conversationKey);
  const reportExposure = ctx.reportExposure;
  const exposure = useMemo(() => {
    const exposed = readTargetFromKey(anchors.conversationKey);
    if (!exposureContext || !exposed || !reportExposure) return undefined;
    return {
      contextKey: `${anchors.conversationKey}|${exposureContext}`,
      onExposed: (ids: string[]) => reportExposure(exposed, exposureContext, ids),
    };
  }, [anchors.conversationKey, exposureContext, reportExposure]);

  const recentReactionEmojis = useMemo(
    () => quickReactionEmojis(emojiUsage, allowedReactionEmojis),
    [allowedReactionEmojis, emojiUsage],
  );
  // One object, so the composer's toolbar is not re-rendered by the identity of
  // its own props changing every frame.
  const composerEmoji = useMemo(
    () => ({ usage: emojiUsage, onToneChange: changeEmojiTone, onUsed: rememberReaction }),
    [changeEmojiTone, emojiUsage, rememberReaction],
  );

  const pinTarget = useMemo(() => (targetId ? { kind, id: targetId } : null), [kind, targetId]);
  const {
    collection: pinCollection,
    pins,
    pinnedIds,
    pendingIds: pendingPinIds,
    error: pinError,
    togglePin,
    reload: reloadPins,
  } = usePins(pinTarget);
  // One list, one instance: the bar shows its latest pin, the details panel the
  // whole collection (issue #896), so a pin/unpin updates both at once.
  const latestPin = useMemo(() => selectLatestPin(pins), [pins]);
  // A pinned row — and, since #1099, a quote whose original is not loaded —
  // opens its message through the RF-09 deep link: the same `?message=` the
  // timeline already follows, loading history when needed, on this
  // conversation's own path, keeping any other query and the state (so a
  // pending reference survives). Marked as a jump request, so asking for the
  // same message again travels again.
  const openMessageTarget = useCallback(
    (messageId: string) => {
      const search = new URLSearchParams(location.search);
      search.set("message", messageId);
      navigate(`${location.pathname}?${search.toString()}`, {
        state: withMessageJump(location.state),
      });
    },
    [location.pathname, location.search, location.state, navigate],
  );
  const pinnedMessages = useMemo(
    () => ({
      conversationKey: `${kind}:${targetId}`,
      collection: pinCollection,
      pendingIds: pendingPinIds,
      onNavigate: openMessageTarget,
      onUnpin: (messageId: string) => togglePin(messageId, false),
      onRetry: reloadPins,
    }),
    [kind, targetId, pinCollection, pendingPinIds, openMessageTarget, togglePin, reloadPins],
  );

  // Issue #1238: the header and the timeline share one contextual surface — a
  // message's menu, picker and touch selection — so it lives above both.
  const reactionMenu = useReactionMenu(`${kind}:${targetId}`);
  const selection = useSelectionMode(reactionMenu);

  const detailsToggleRef = useRef<HTMLButtonElement>(null);
  const details = useConversationDetailsPanel({
    kind,
    targetId,
    activeDM,
    resolvedName,
    toggleRef: detailsToggleRef,
  });
  const back = useBackButton(ctx.goBack, `${kind}:${targetId}`);
  const reloadOpenDetails = details.reload;
  // The rename the panel may offer for the conversation on screen (issue #893).
  // The capability is the server's, read from the canonical sidebar payload,
  // and the mutation is the very one the sidebar's own dialog calls — so both
  // surfaces converge through one refetch and neither holds a name.
  const renameConversation = useMemo(
    () =>
      conversationRenameAction({
        kind: details.detailsKind,
        targetId,
        channels: ctx.channels,
        renameChannel: ctx.renameChannel,
        renameGroup: ctx.renameGroup,
      }),
    [details.detailsKind, targetId, ctx.channels, ctx.renameChannel, ctx.renameGroup],
  );

  // Typing indicator: useTypingIndicator needs sendTyping, which useMessages
  // only produces once called, but useMessages needs an onTypingUpdated
  // callback to hand inbound events to useTypingIndicator. Breaking that cycle
  // is the one job of this ref — a stable callback handed to useMessages that
  // indirects to whatever useTypingIndicator currently returns, kept current by
  // the layout effect below (same "ref holds the latest callback" shape as
  // every onXRef in useMessages itself).
  const typingHandleRemoteEventRef = useRef<(event: WSTypingUpdatedEvent) => void>(() => {});
  const handleTypingUpdatedFromMessages = useCallback((event: WSTypingUpdatedEvent) => {
    typingHandleRemoteEventRef.current(event);
  }, []);

  const {
    state,
    sendMessage,
    retry,
    loadMore,
    selectReply: selectReplyBase,
    cancelReply: cancelReplyBase,
    toggleReaction,
    sendTyping,
    toggleFavorite,
    acknowledgements,
    acknowledgingId,
    acknowledgeError,
    acknowledge,
    loadAcknowledgementDetail,
    reconcileLinkSafety,
    editMessageLocal,
    deleteMessageLocal,
  } = useMessages({
    kind,
    targetId,
    bodyFormat: target.bodyFormat,
    currentUserId: ctx.currentUserId,
    focusMessageId,
    focusRequest: target.focusRequest,
    onOwnReactionConfirmed: rememberReaction,
    onPinUpdated: reloadPins,
    // A pin.updated missed while disconnected is recovered here (issue #896).
    onSubscriptionReady: () => {
      reloadPins();
      reloadOpenDetails();
    },
    onTypingUpdated: handleTypingUpdatedFromMessages,
    // Someone added participants to the open conversation (issue #398). The
    // event names nobody, so the only correct response is to refetch — which is
    // also the same call the local add makes, so the two converge instead of
    // producing two different views of the roster.
    //
    // Passed directly: useMessages holds this callback in a ref, so a new
    // identity each render does not restart the socket or its subscriptions.
    onMembersAdded: reloadOpenDetails,
    // An attachment's malware verdict landed (RF-22). The same treatment as
    // members.added and for the same reason: the event says which row changed,
    // not what the list should now look like, so the panel refetches and the
    // server stays the single authority on every attachment's status.
    //
    // Refetching rather than patching is also what makes the event and the
    // panel's own reconciliation poll safe together. Both end in one
    // `files_ready` carrying a whole list, so two of them arriving at once
    // cannot duplicate a row, and neither can write a status the server did not
    // just report. A missed event costs nothing: the poll, a reopen, or a
    // reload all recover the current state, because the persisted status is the
    // source of truth and this is only a hint that it moved.
    onAttachmentStatus: reloadOpenDetails,
    onMessageRemoved: reloadPins,
  });

  // Issue #769, "REPLY CONTEXT": selectReply/cancelReply already own the
  // *live* reply used for sending — these two wrappers are the only place
  // that also mirrors it into the conversation's draft, so it comes back
  // after a conversation switch the same way the text does.
  const selectReply = useCallback(
    (message: Message) => {
      selectReplyBase(message);
      if (anchors.conversationKey) drafts.setReply(anchors.conversationKey, message.id);
    },
    [selectReplyBase, drafts, anchors.conversationKey],
  );
  const cancelReply = useCallback(() => {
    cancelReplyBase();
    if (anchors.conversationKey) drafts.setReply(anchors.conversationKey, null);
  }, [cancelReplyBase, drafts, anchors.conversationKey]);

  const failedMessages = useFailedMessages({
    drafts,
    conversationKey: anchors.conversationKey,
    sendMessage,
    reference: location.state,
    showReply: (messageId) => {
      const message = state.messages.find((m) => m.id === messageId && !m.isRemoved);
      if (message) selectReply(message);
      else cancelReply();
    },
    showReference: (reference) =>
      navigate(`${location.pathname}${location.search}`, { replace: true, state: reference }),
  });

  // Issue #769: historyReducer.applyLoaded unconditionally resets replyTo on
  // every initial load, i.e. on every conversation switch (#492 review) —
  // correct for the reducer's own operational state, but the reply is draft
  // state and the draft store is its owner (issue #929). Once the page a
  // reply target could be found in has loaded, the live reply — the Message
  // the preview draws and sendMessage takes the parent id from — is derived
  // back from the store's id.
  //
  // Keyed on the *loaded state*, never on the conversation key. On the
  // render where the route has already moved to A, `state` is still B's:
  // the reducer only leaves "ready" from an effect. An effect reacting to
  // the key change looked for A's reply in B's messages and dropped it —
  // the reported bug of #929. `lastMutation === "initial"` is what says
  // "this is the page that just loaded", so an append (a send, a realtime
  // message) can never re-run this against a reply a send just consumed.
  //
  // A reply whose message is not in the loaded page — outside it, or
  // removed — is dropped rather than guessed at, and only the reply: RF
  // says "não apagar texto", not "restore at any cost", and a dangling
  // replyTo the server would reject on send is worse than none.
  const conversationKeyRef = useLatestRef(anchors.conversationKey);
  useEffect(() => {
    if (state.status !== "ready" || state.lastMutation !== "initial" || state.replyTo) return;
    const draftKey = conversationKeyRef.current;
    const draftReplyId = draftKey ? drafts.getDraft(draftKey)?.replyToMessageId : undefined;
    if (!draftReplyId) return;
    const message = state.messages.find((m) => m.id === draftReplyId);
    if (message && !message.isRemoved) selectReplyBase(message);
    else drafts.setReply(draftKey, null);
  }, [
    conversationKeyRef,
    drafts,
    selectReplyBase,
    state.lastMutation,
    state.messages,
    state.replyTo,
    state.status,
  ]);

  const typing = useTypingIndicator({
    kind,
    targetId,
    currentUserId: ctx.currentUserId,
    sendTyping,
    // Never start a typing session while the composer itself would refuse one —
    // matches the disabled prop ChatComposer already receives below.
    disabled: state.status !== "ready",
  });
  useLayoutEffect(() => {
    typingHandleRemoteEventRef.current = typing.handleRemoteEvent;
  });
  // Destructured so the callback below depends on these specific, stable
  // functions rather than the whole `typing` object, whose identity changes
  // every render.
  const { notifyActivity: typingNotifyActivity, stop: typingStop } = typing;
  const typingIndicatorLabel = useTypingIndicatorLabel({
    kind,
    activeDM,
    messages: state.messages,
    typingUserIds: typing.typingUserIds,
    typingDisplayNameByUserId: typing.typingDisplayNameByUserId,
  });

  // A content-changing edit starts/renews typing; the composer being emptied
  // stops it immediately rather than waiting out the inactivity timer.
  const handleComposerActivity = useCallback(
    (hasContent: boolean) => {
      if (hasContent) {
        typingNotifyActivity();
        if (autoReadSuspendedRef.current) setInteractionSignal((n) => n + 1);
      } else {
        typingStop();
      }
    },
    [autoReadSuspendedRef, typingNotifyActivity, typingStop],
  );

  useEffect(() => {
    let active = true;
    fetchAllowedReactionEmojis().then(
      (emojis) => {
        if (active) setAllowedReactionEmojis(emojis);
      },
      () => {
        // Message rendering remains available if optional reaction config fails.
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const handleSend = useCallback(
    async (
      body: string,
      attachmentIds?: string[],
      priority?: MessagePriorityIntent,
    ): Promise<SendResult> => {
      const sentFrom = anchors.conversationKey;
      const result = await sendMessage(
        body,
        pendingReference.messageId || undefined,
        attachmentIds,
        priority,
      );
      // What the draft keeps or loses is the composer's, decided against the
      // snapshot it captured at submit (issue #929). What is left here is
      // this screen's: the typing session and the pending reference in the
      // location state — both of the conversation the send left from, so
      // neither is touched once the reader has moved to another one.
      if (result.status === "sent" && conversationKeyRef.current === sentFrom) {
        // Sending is itself the clearest possible "stopped typing" signal — do
        // not wait for the composer-cleared activity event or the inactivity
        // timeout to catch up.
        typingStop();
        if (autoReadSuspendedRef.current) setInteractionSignal((n) => n + 1);
        navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
      }
      return result;
    },
    [
      anchors.conversationKey,
      autoReadSuspendedRef,
      conversationKeyRef,
      location.pathname,
      location.search,
      navigate,
      pendingReference.messageId,
      sendMessage,
      typingStop,
    ],
  );

  const jumpToReference = useCallback(
    (reference: NonNullable<Message["reference"]>) => {
      if (!reference.available) return;
      navigate(
        `/chat/${reference.targetType}/${encodeURIComponent(reference.targetId)}?message=${encodeURIComponent(reference.messageId)}`,
      );
    },
    [navigate],
  );

  const replyPreview = useMemo(
    () =>
      state.replyTo
        ? {
            authorLabel: senderLabel(state.replyTo),
            bodyText: state.replyTo.bodyText,
            bodyFormat: state.replyTo.bodyFormat,
            isRemoved: state.replyTo.isRemoved,
          }
        : null,
    [state.replyTo],
  );

  /**
   * Toggle a reaction, whatever the reader touched to ask for it.
   *
   * Nothing is checked against the emoji catalog here. Every value that reaches
   * this comes from a control this UI drew — the server's quick row, an entry
   * picked out of the loaded catalog, or a reaction the server already returned
   * on the message — and the server validates the sequence again on the toggle.
   * The catalog is loaded lazily with the picker, so asking it was really asking
   * whether the picker had been opened yet: an existing reaction someone else
   * made was refused until it had, and accepted afterwards (issue #496).
   */
  const handleToggleReaction = useCallback(
    (messageId: string, emoji: string) => {
      const key = `${messageId}\u0000${emoji}`;
      const now = Date.now();
      const last = lastReactionToggleRef.current;
      if (last.key === key && now - last.at < reactionToggleDedupeMs) return;
      lastReactionToggleRef.current = { key, at: now };
      toggleReaction(messageId, emoji);
    },
    [toggleReaction],
  );

  const handleEditForbidden = useCallback(
    (messageId: string) => {
      setEditDisabledIds((current) => new Set(current).add(messageId));
      retry();
    },
    [retry],
  );

  const resourceCall = useResourceCallBar({
    kind,
    targetId,
    resolvedName,
    detailsKind: details.detailsKind,
    ctx,
  });

  const clearPendingReference = useCallback(
    () => navigate(`${location.pathname}${location.search}`, { replace: true, state: null }),
    [location.pathname, location.search, navigate],
  );

  // Issue #1395: a scheduled message leaves the composer as a sent one does —
  // it takes the reply and the quote with it, unless the reader has since
  // moved to another conversation or picked another message to answer.
  const replyToRef = useLatestRef(state.replyTo);
  const composerSchedule: ComposerScheduleOptions = {
    onSchedule: async (sendAt, bodyText, attachmentIds, priority) => {
      const from = anchors.conversationKey;
      const parentMessageId = state.replyTo?.id;
      const created = await scheduled.schedule({
        ...normalizePriorityIntent(priority ?? standardPriorityIntent),
        bodyText,
        bodyFormat: target.bodyFormat,
        sendAt,
        attachmentIds,
        parentMessageId,
        referencedMessageId: pendingReference.messageId,
      });
      if (!created) return { status: "stale" };
      if (conversationKeyRef.current === from) {
        if (replyToRef.current?.id === parentMessageId) cancelReply();
        clearPendingReference();
      }
      return { status: "sent" };
    },
  };

  // Clicking an individual @mention opens a DM with that user (issue #795).
  // `@all`/non-user mentions and a mention of the reader themself never reach
  // here — RichTextRenderer only wires the click affordance for a "user"
  // mention whose id differs from mentionInteraction.currentUserId — but the
  // guard is repeated here too, since this handler is the one thing actually
  // calling getOrCreateDirectDM.
  const handleMentionClick = useCallback(
    (mentionType: MentionType, id: string) => {
      if (mentionType !== "user" || !id || id === ctx.currentUserId) return;
      directMessage.coordinator.open(id, directMessage.origin);
    },
    [ctx.currentUserId, directMessage],
  );

  // One object rather than a dozen props: the timeline hands every one of these
  // straight down to a message, and none of them means anything on its own here.
  const messageActions = {
    onToggleReaction: handleToggleReaction,
    onReplyMessage: selectReply,
    onReferenceMessage: dialogs.openReference,
    onForwardMessage: dialogs.openForward,
    onReferenceJump: jumpToReference,
    onOpenMessageTarget: openMessageTarget,
    onOpenAuthorDM: authorDMAction(ctx.currentUserId, kind, activeDM, openAuthorDM),
    onMentionClick: handleMentionClick,
    onToggleFavorite: toggleFavorite,
    onReconcileLinkSafety: reconcileLinkSafety,
    onEditMessage: editMessageLocal,
    onEditForbidden: handleEditForbidden,
    onDeleteMessage: deleteMessageLocal,
    onTogglePin: togglePin,
    onMarkUnreadFromMessage:
      ctx.markUnreadEnabled && markUnreadFromMessage ? handleMarkUnreadFromMessage : undefined,
    onAcknowledge: acknowledge,
    onOpenAcknowledgementDetails: loadAcknowledgementDetail,
  };

  const directCallBarProps = directCallBar(
    kind,
    ctx.directCallSession,
    activeDM?.counterpart,
    ctx.workspaceId,
  );

  // Issue #475: a conversation this reader is not a member of renders nothing
  // of the conversation column — no header (name/avatar/participants), no
  // timeline (messages/attachments/pins/system events), no composer, no
  // details panel/dialogs. Returning early here, before any of that JSX, is
  // what makes "nothing renders" a property of the code rather than of every
  // descendant remembering to check state.status on its own.
  if (state.status === "denied") {
    return (
      <div className="chat-msg-area chat-msg-area--denied" data-testid="chat-message-area">
        <AccessDeniedState onBack={() => navigate("/chat")} />
      </div>
    );
  }

  return (
    <div
      className={`chat-msg-area${details.showDetails ? " chat-msg-area--with-details" : ""}`}
      data-testid="chat-message-area"
    >
      {/*
        The conversation column is always rendered, never conditionally, so the
        panel below is a trailing sibling: adding or removing it leaves this
        entire subtree — message list, composer, scroll container — reconciled in
        place rather than remounted.
      */}
      <div className="chat-msg-area__conversation">
        <ConversationHeader
          targetId={targetId}
          kind={kind}
          workspaceId={ctx.workspaceId}
          name={resolvedName}
          isPrivate={target.isPrivateChannel}
          counterpart={activeDM?.counterpart}
          conversation={activeDM}
          presenceTarget={target.presenceTarget}
          // #673: once the direct call bar takes over presentation for this DM,
          // the header suppresses its own call actions — the same pattern #657
          // established for the resource call header action.
          onStartCall={directCallBarProps ? undefined : ctx.startCall}
          resourceCall={resourceCall.headerState}
          details={details}
          detailsToggleRef={detailsToggleRef}
          onBack={back.onBack}
          backRef={back.ref}
          selection={selection}
        />

        <ConnectionNotice />

        <ConversationCallBars
          resourceCall={resourceCall.barProps}
          directCall={directCallBarProps}
        />

        <PinnedBar pin={latestPin} onUnpin={togglePin} />

        <ConversationTimeline
          kind={kind}
          targetId={targetId}
          name={resolvedName}
          detailsKind={details.detailsKind}
          mentionTarget={target.mentionTarget}
          state={state}
          currentUserId={ctx.currentUserId}
          workspaceId={ctx.workspaceId}
          actions={messageActions}
          reactionMenu={reactionMenu}
          onLoadMore={loadMore}
          onRetry={retry}
          editDisabledIds={editDisabledIds}
          pinnedIds={pinnedIds}
          directMessage={directMessage}
          acknowledgements={acknowledgements}
          acknowledgingId={acknowledgingId}
          recentReactionEmojis={recentReactionEmojis}
          emojiUsage={emojiUsage}
          onEmojiToneChange={changeEmojiTone}
          focusMessageId={focusMessageId}
          focusRequest={target.focusRequest}
          conversationKey={anchors.conversationKey}
          unreadCountAtOpen={anchors.unreadCountAtOpen}
          firstUnreadSeqAtOpen={anchors.firstUnreadSeqAtOpen}
          sidebarLoading={ctx.sidebarLoading}
          initialAnchor={anchors.initialAnchor}
          onCaptureAnchor={anchors.onCaptureAnchor}
          serverReadThrough={serverReadThrough}
          markedUnreadMessageId={activeUnreadControl.markedMessageId}
          serverUnreadEpoch={serverUnreadEpoch}
          serverUnreadCount={serverUnreadCount}
          autoReadSuspended={autoReadSuspended}
          interactionSignal={interactionSignal}
          onResumeAutoRead={handleResumeAutoRead}
          onReadProgress={onReadProgress}
          exposure={exposure}
        />

        <FailedMessages control={failedMessages} bodyFormat={target.bodyFormat} />
        <ConversationNotices
          sendError={failedMessages.noticeOf(state.sendError)}
          realtimeError={state.realtimeError}
          syncError={state.syncError}
          actionError={state.actionError}
          pinError={pinError}
          acknowledgeError={acknowledgeError}
          unreadError={activeUnreadControl.error}
          typingLabel={typingIndicatorLabel}
        />

        {/*
        The composer is keyed by the conversation identity so switching targets
        destroys the TipTap instance and mounts a fresh one, rather than one
        editor silently carrying content from channel A into channel B (both
        are bodyFormat "v3", so useEditor would otherwise keep the same
        instance) and the send button posting it to the wrong conversation.
        That isolation is still exactly why the key exists (issue #769
        review) — what changed is that the content is no longer thrown away
        on the way out: `drafts` (an AppShell-level store, keyed the same
        way, unaffected by this remount) is what the fresh instance below
        seeds itself from and writes back into, so the same content comes
        back on returning to this target instead of finding it gone.
      */}
        <ScheduledStrip
          conversationName={resolvedName}
          mentionTarget={target.mentionTarget}
          scheduled={scheduled}
        />
        <ChatComposer
          key={`${kind}:${targetId}`}
          mentionTarget={target.mentionTarget}
          bodyFormat={target.bodyFormat}
          placeholder={target.composerPlaceholder}
          disabled={state.status !== "ready"}
          replyPreview={replyPreview}
          onCancelReply={cancelReply}
          drafts={drafts}
          referencePreview={pendingReference.preview}
          referenceTargetLabel={pendingReference.originLabel}
          onCancelReference={clearPendingReference}
          onSend={handleSend}
          onUnsent={failedMessages.onUnsent}
          reopenedPriority={failedMessages.reopenedPriority}
          schedule={composerSchedule}
          onActivity={handleComposerActivity}
          // The composer's emoji button opens the same picker the reactions use,
          // over the same history — one emoji experience in one product (#496).
          emoji={composerEmoji}
          // RF-32 (issue #458): the same composer serves channels and DMs, so
          // one target prop covers both. It is the route's own kind and id —
          // the very pair the composer is keyed by — so an attachment can never
          // be posted to the destination the user just navigated away from.
          uploadTarget={target.uploadTarget}
          attachmentLimits={ctx.attachmentLimits}
        />
        <ConversationDialogs
          kind={kind}
          targetId={targetId}
          channels={ctx.channels}
          dms={ctx.dms}
          referenceSource={dialogs.referenceSource}
          forwardSource={dialogs.forwardSource}
          onCloseReference={dialogs.closeReference}
          onSelectReferenceDestination={dialogs.selectReferenceDestination}
          onCloseForward={dialogs.closeForward}
        />
      </div>

      {details.showDetails && (
        <ConversationDetailsPanel
          kind={details.detailsKind ?? "channel"}
          workspaceId={ctx.workspaceId}
          state={details.detailsState}
          currentUserId={ctx.currentUserId}
          pins={pinnedMessages}
          onRename={renameConversation}
          // The very flow a mention and a message author already use, and the
          // very same instance, so the roster cannot acquire a second way — or a
          // second in-flight map — for the same endpoint.
          openDM={directMessage}
          onClose={details.close}
        />
      )}
    </div>
  );
}
