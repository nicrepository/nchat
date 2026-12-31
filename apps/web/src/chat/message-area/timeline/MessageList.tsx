/**
 * The timeline itself (issue #834): the rows, and the box they scroll in.
 *
 * What it is *not* is where the scrolling happens. Every #492/#675/#788
 * invariant — the state machine, the sentinels, the observers, the prepend
 * restoration, the anchor — lives behind useConversationViewport, and reaches
 * this component as refs to attach and values to draw. Reading this file should
 * tell you what a conversation looks like, not how it stays where the reader
 * left it.
 */

import { useCallback, useMemo, type RefObject } from "react";
import type { DirectMessageAccess } from "../../directMessage";

import AttachmentViewerHost from "../../AttachmentViewerHost";
import type { CallParticipantProfile } from "../../chatApi";
import type { MentionTarget, Message, MessageAcknowledgement } from "../../chatTypes";
import type { ViewportAnchor } from "../../chatViewportPersistence";
import type { SystemMessageScope } from "../../conversationSystemMessage";
import type { EmojiUsage } from "../../emoji/emojiUsage";
import { TimelineScrollRootContext } from "../../lazyAttachment";
import type { TimelineRow } from "../../timelineVirtualization";
import type { LastMutation } from "../../useMessages";
import type { TimelinePosition } from "../../messages/messageOrder";
import type { ExposureCapability } from "../read/useExposureDetection";
import type { ReadProgress } from "../../readCursor";
import { useConversationViewport } from "../viewport/useConversationViewport";
import type { FocusReturn } from "../viewport/useListBoundaries";
import MessageTimelineItem, {
  type ConversationMessageActions,
  type TimelineRowContext,
} from "./MessageTimelineItem";
import ScrollToBottomButton from "./ScrollToBottomButton";
import type { ReactionMenuState } from "./useReactionMenu";

export interface MessageListProps {
  messages: Message[];
  currentUserId: string;
  workspaceId: string;
  hasMore: boolean;
  loadingMore: boolean;
  /** #1088: older pages that have come back, so a search can tell one arrived. */
  olderPagesSettled: number;
  lastMutation: LastMutation;
  /**
   * What a message offers. Without onQuoteJump: travelling to a quoted message
   * is the viewport's business, and this component is the only place that knows
   * both halves, so it joins them rather than the page above passing one down.
   */
  actions: ConversationMessageActions;
  /**
   * The one message with a menu, a picker or the touch selection open. Held
   * by the conversation (issue #1238): the selection's controls are the
   * header's, which is not in this list.
   */
  reactionMenu: ReactionMenuState;
  onLoadMore: () => void;
  editDisabledIds: Set<string>;
  mentionTarget?: MentionTarget;
  systemScope: SystemMessageScope;
  presenceTarget?: string;
  pinnedIds?: Set<string>;
  /** The shared open-DM operation and this conversation's claim on it. */
  directMessage?: DirectMessageAccess;
  /** Issue #824: the server's acknowledgement summary per message, if any. */
  acknowledgements?: Record<string, MessageAcknowledgement>;
  /** Issue #824: the message whose confirmation is in flight, if any. */
  acknowledgingId?: string | null;
  /** Issue #846: see TimelineRowContext.resolveRecipientIdentities. */
  resolveRecipientIdentities?: (
    userIds: string[],
    signal?: AbortSignal,
  ) => Promise<CallParticipantProfile[]>;
  recentReactionEmojis: string[];
  emojiUsage: EmojiUsage;
  onEmojiToneChange: (tone: number) => void;
  focusMessageId?: string;
  /** Issue #896: which request asked for focusMessageId. */
  focusRequest?: string;
  /**
   * #1099: which target focus returns to once a reopened list settles. Held
   * by the caller, because following a target can unmount this list.
   */
  focusReturnRef: RefObject<FocusReturn | null>;
  /** #492: `${kind}:${targetId}` — keys the per-conversation viewport anchor. */
  conversationKey: string;
  /** Human label for the active conversation shown in the Attachment Viewer header. */
  conversationLabel?: string;
  /** #492: the sidebar's unread_count for this target as of opening it. */
  unreadCountAtOpen: number;
  /** Where those begin, from a server that says (issue #1221). */
  firstUnreadSeqAtOpen?: string;
  /** #492: the anchor this conversation was left at, if any. */
  initialAnchor: ViewportAnchor | null;
  /** #492: called on unmount (leaving the conversation) with the current anchor. */
  onCaptureAnchor: (key: string, anchor: ViewportAnchor) => void;
  /** #1082: the server's current read point for this conversation, live. */
  serverReadThrough?: TimelinePosition | null;
  /** #1316: manual mark-as-unread boundary and suspension state. */
  markedUnreadMessageId?: string | null;
  serverUnreadEpoch?: number;
  serverUnreadCount?: number;
  autoReadSuspended?: boolean;
  interactionSignal?: number;
  onResumeAutoRead?: () => void;
  /** #1082: the read cursor advanced, or the unread it leaves changed. */
  onReadProgress: (conversationKey: string, progress: ReadProgress) => void;
  /** #1364: records individual exposure; absent while the server gives no context. */
  exposure?: ExposureCapability;
}

export default function MessageList(props: MessageListProps) {
  const {
    messages,
    currentUserId,
    workspaceId,
    hasMore,
    loadingMore,
    olderPagesSettled,
    lastMutation,
    actions,
    onLoadMore,
    conversationKey,
    unreadCountAtOpen,
    initialAnchor,
    focusMessageId,
    focusRequest,
    onCaptureAnchor,
    onReadProgress,
    exposure,
    reactionMenu,
  } = props;

  const {
    attachList,
    contentRef,
    topSentinelRef,
    bottomRef,
    unreadDividerRef,
    scrollRoot,
    setMessageRef,
    rows,
    virtualized,
    virtualizer,
    highlightedMessageId,
    targetMissed,
    armFocusReturn,
    scrollButton,
    onScrollButtonClick,
    focusList,
  } = useConversationViewport({
    messages,
    currentUserId,
    hasMore,
    olderPagesSettled,
    lastMutation,
    conversationKey,
    unreadCountAtOpen,
    firstUnreadSeqAtOpen: props.firstUnreadSeqAtOpen,
    initialAnchor,
    focusMessageId,
    focusRequest,
    focusReturnRef: props.focusReturnRef,
    onLoadMore,
    onCaptureAnchor,
    onReadProgress,
    exposure,
    serverReadThrough: props.serverReadThrough,
    markedUnreadMessageId: props.markedUnreadMessageId,
    serverUnreadEpoch: props.serverUnreadEpoch,
    serverUnreadCount: props.serverUnreadCount,
    autoReadSuspended: props.autoReadSuspended,
    interactionSignal: props.interactionSignal,
    onResumeAutoRead: props.onResumeAutoRead,
  });
  const messagesById = useMemo(
    () => new Map(messages.map((message) => [message.id, message])),
    [messages],
  );
  // Issue #1099: following a quote, loaded or not, makes its original the
  // conversation's one message target, so the latest request always wins — a
  // search still under way for an earlier one stops being followed. A loaded
  // original is jumped to in place; one no page has reached yet reopens the
  // conversation, whose bounded backward search (#1088) pages it in.
  const { onOpenMessageTarget } = actions;
  const followQuote = useCallback(
    (messageId: string) => {
      armFocusReturn(messageId);
      onOpenMessageTarget(messageId);
    },
    [armFocusReturn, onOpenMessageTarget],
  );
  const context: TimelineRowContext = {
    currentUserId,
    workspaceId,
    systemScope: props.systemScope,
    presenceTarget: props.presenceTarget,
    mentionTarget: props.mentionTarget,
    recentReactionEmojis: props.recentReactionEmojis,
    emojiUsage: props.emojiUsage,
    onEmojiToneChange: props.onEmojiToneChange,
    editDisabledIds: props.editDisabledIds,
    pinnedIds: props.pinnedIds,
    directMessage: props.directMessage,
    acknowledgements: props.acknowledgements,
    acknowledgingId: props.acknowledgingId,
    resolveRecipientIdentities: props.resolveRecipientIdentities,
    messagesById,
  };

  const renderRow = (row: TimelineRow) => (
    <MessageTimelineItem
      key={row.key}
      row={row}
      context={context}
      actions={{ ...actions, onQuoteJump: followQuote }}
      reactionMenu={reactionMenu}
      highlightedMessageId={highlightedMessageId}
      unreadDividerRef={unreadDividerRef}
      setMessageRef={setMessageRef}
    />
  );

  const timeline = (
    <div className="chat-msg-area__list-wrap">
      <div
        ref={attachList}
        className="chat-msg-area__list"
        role="log"
        aria-live="polite"
        aria-label="Mensagens"
        // #675: where focus goes when the row holding it is unmounted by the
        // virtualizer. Never in the tab order — only ever focused
        // programmatically, by the recovery effect and by a viewer closing
        // after its trigger has gone.
        tabIndex={-1}
      >
        {/* #788: the ResizeObserver target — see the tail-lock effect. */}
        <div ref={contentRef} className="chat-msg-area__list-content">
          <div ref={topSentinelRef} aria-hidden="true" />
          {loadingMore && (
            <div
              className="chat-msg-area__load-more"
              role="status"
              aria-label="Carregando mensagens anteriores"
              data-testid="load-more-indicator"
            />
          )}
          {virtualized ? (
            <div
              className="chat-msg-area__virtual-canvas"
              data-testid="chat-virtual-canvas"
              style={{ height: virtualizer.getTotalSize() }}
            >
              {virtualizer.getVirtualItems().map((virtualRow) => (
                <div
                  key={virtualRow.key}
                  data-index={virtualRow.index}
                  // Reports its real height back, which is what makes variable
                  // height work: an attachment finishing its layout remeasures
                  // its own row, and the tail lock absorbs the shift.
                  ref={virtualizer.measureElement}
                  className="chat-msg-area__virtual-row"
                  style={{ transform: `translateY(${virtualRow.start}px)` }}
                >
                  {renderRow(rows[virtualRow.index])}
                </div>
              ))}
            </div>
          ) : (
            rows.map(renderRow)
          )}
          <div ref={bottomRef} data-testid="chat-bottom-sentinel" />
        </div>
      </div>
      {targetMissed && (
        // #1099: the message asked for could not be reached — removed, no
        // longer visible, or beyond the bounded search. Said without telling
        // those apart, outside the scroller so it is seen wherever the
        // fallback landed, and never by highlighting a guess.
        <div
          className="chat-msg-area__target-missed"
          role="status"
          data-testid="message-target-missed"
        >
          Não foi possível localizar a mensagem no histórico.
        </div>
      )}
      <ScrollToBottomButton state={scrollButton} onClick={onScrollButtonClick} />
    </div>
  );

  return (
    // #675: the viewers live above the list, so a lightbox stays open when the
    // message that opened it is unmounted by the virtualizer, and focus has
    // somewhere predictable to land when its trigger is gone with it.
    //
    // The scroll root goes down the same way: the timeline scrolls in its own
    // box, so "800px before the viewport" only means anything measured against
    // that box rather than against the window.
    <TimelineScrollRootContext.Provider value={scrollRoot}>
      <AttachmentViewerHost
        key={JSON.stringify([workspaceId, conversationKey])}
        onFocusFallback={focusList}
        conversationLabel={props.conversationLabel}
        workspaceId={workspaceId}
      >
        {timeline}
      </AttachmentViewerHost>
    </TimelineScrollRootContext.Provider>
  );
}
