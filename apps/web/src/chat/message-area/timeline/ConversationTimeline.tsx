/**
 * Which of the conversation's four states is on screen: still loading, failed,
 * empty, or a list of messages (moved out of ChatMessageArea, issue #834).
 *
 * The channel-only props are resolved here rather than by the caller, because
 * "does a DM have a channel id" is a question about this timeline and not about
 * the page around it.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { DirectMessageAccess } from "../../directMessage";

import type { CallParticipantProfile } from "../../chatApi";
import {
  fetchChannelCallParticipantProfiles,
  fetchGroupCallParticipantProfiles,
} from "../../chatApi";
import { formatConversationContextLabel } from "../../attachmentViewerMeta";
import type { MentionTarget, MessageAcknowledgement } from "../../chatTypes";
import type { ViewportAnchor } from "../../chatViewportPersistence";
import { systemScopeFor } from "../../conversationSystemMessage";
import type { EmojiUsage } from "../../emoji/emojiUsage";
import { presenceTargetKey } from "../../presence";
import type { MessagesState } from "../../useMessages";
import type { ConversationDetailsKind } from "../../useConversationDetailsPanel";
import type { TimelinePosition } from "../../messages/messageOrder";
import type { ExposureCapability } from "../read/useExposureDetection";
import type { ReadProgress } from "../../readCursor";
import { EmptyState, ErrorState, LoadingSkeleton } from "../ConversationStates";
import {
  dropFocusReturn,
  followFocusReturn,
  holdFocusReturn,
  type FocusReturn,
} from "../viewport/useListBoundaries";
import MessageList from "./MessageList";
import type { ConversationMessageActions } from "./MessageTimelineItem";
import type { ReactionMenuState } from "./useReactionMenu";

export interface ConversationTimelineProps {
  kind: "channel" | "dm";
  targetId: string;
  name: string;
  detailsKind: ConversationDetailsKind | null;
  mentionTarget?: MentionTarget;
  state: MessagesState;
  currentUserId: string;
  workspaceId: string;
  /** Every callback a message offers; see MessageTimelineItem. */
  actions: ConversationMessageActions;
  /** The conversation's contextual surface (issue #1238); see useReactionMenu. */
  reactionMenu: ReactionMenuState;
  onLoadMore: () => void;
  onRetry: () => void;
  editDisabledIds: Set<string>;
  pinnedIds: Set<string>;
  /** The shared open-DM operation and this conversation's claim on it. */
  directMessage?: DirectMessageAccess;
  /** Issue #824: the server's acknowledgement summary per message, if any. */
  acknowledgements?: Record<string, MessageAcknowledgement>;
  /** Issue #824: the message whose confirmation is in flight, if any. */
  acknowledgingId?: string | null;
  recentReactionEmojis: string[];
  emojiUsage: EmojiUsage;
  onEmojiToneChange: (tone: number) => void;
  focusMessageId: string;
  /** Issue #896: see MessageListProps. */
  focusRequest?: string;
  /** #492: see MessageListProps. */
  conversationKey: string;
  unreadCountAtOpen: number;
  firstUnreadSeqAtOpen?: string;
  /** #1082: the sidebar, and so this conversation's unread count, is not loaded yet. */
  sidebarLoading?: boolean;
  initialAnchor: ViewportAnchor | null;
  onCaptureAnchor: (key: string, anchor: ViewportAnchor) => void;
  /** #1082: see MessageListProps. */
  serverReadThrough?: TimelinePosition | null;
  /** #1316: see MessageListProps. */
  markedUnreadMessageId?: string | null;
  serverUnreadEpoch?: number;
  serverUnreadCount?: number;
  autoReadSuspended?: boolean;
  interactionSignal?: number;
  onResumeAutoRead?: () => void;
  /** #1082: see MessageListProps. */
  onReadProgress: (conversationKey: string, progress: ReadProgress) => void;
  /** #1364: records individual exposure; absent while the server gives no context. */
  exposure?: ExposureCapability;
}

/**
 * Resolves recipient identities for the acknowledgement details popover
 * (issue #846), scoped to whichever aggregate this conversation actually is.
 *
 * Undefined for a 1:1 DM: that view never offers the popover (see
 * MessageAcknowledgement's direct wording for a single recipient), so there is
 * nothing here for it to call.
 */
function recipientIdentityResolver(
  kind: "channel" | "dm",
  targetId: string,
  detailsKind: ConversationDetailsKind | null,
): ((userIds: string[], signal?: AbortSignal) => Promise<CallParticipantProfile[]>) | undefined {
  if (!targetId || detailsKind === "direct" || detailsKind === null) return undefined;
  return kind === "channel"
    ? (userIds, signal) => fetchChannelCallParticipantProfiles(targetId, userIds, signal)
    : (userIds, signal) => fetchGroupCallParticipantProfiles(targetId, userIds, signal);
}

export default function ConversationTimeline(props: ConversationTimelineProps) {
  const { kind, targetId, name, state, actions } = props;
  const resolveRecipientIdentities = useMemo(
    () => recipientIdentityResolver(kind, targetId, props.detailsKind),
    [kind, targetId, props.detailsKind],
  );
  // #1099: outlives the list, which a followed target can unmount and remount.
  const focusReturnRef = useRef<FocusReturn | null>(null);
  useEffect(() => () => dropFocusReturn(focusReturnRef), []);
  const { focusMessageId: focusTarget, focusRequest = "" } = props;
  // #1099: a route that left the trip — back where it was asked from, say —
  // cancels the return there and then, whether or not a list is mounted.
  useLayoutEffect(() => {
    followFocusReturn(focusReturnRef, focusTarget, focusRequest);
  }, [focusTarget, focusRequest]);
  // #1099: the reopening a followed target needed failed before any list came
  // back. Focus, lost with the old list, goes to the way to try again, which
  // stays ours: a retry that succeeds still lands focus on the target.
  const claimRetryFocus = useCallback(
    (retry: HTMLButtonElement | null) => {
      const pending = followFocusReturn(focusReturnRef, focusTarget, focusRequest);
      if (retry && pending) holdFocusReturn(pending, retry);
    },
    [focusTarget, focusRequest],
  );
  if (state.status === "loading") return <LoadingSkeleton />;
  if (state.status === "error") {
    return <ErrorState onRetry={props.onRetry} retryRef={claimRetryFocus} />;
  }
  if (state.status !== "ready") return null;
  if (state.messages.length === 0) return <EmptyState kind={kind} name={name} />;
  // #1082: where the conversation opens depends on its unread count, which
  // the sidebar brings — wait for it rather than settle on a guessed 0.
  if (props.sidebarLoading) return <LoadingSkeleton />;
  return (
    <MessageList
      messages={state.messages}
      currentUserId={props.currentUserId}
      workspaceId={props.workspaceId}
      // "canal" / "grupo" / "conversa" for this timeline's system messages
      // (issue #527).
      systemScope={systemScopeFor(props.detailsKind, kind)}
      conversationLabel={formatConversationContextLabel(kind, name)}
      hasMore={state.nextCursor !== ""}
      loadingMore={state.loadingMore}
      olderPagesSettled={state.olderPagesSettled}
      lastMutation={state.lastMutation}
      onLoadMore={props.onLoadMore}
      reactionMenu={props.reactionMenu}
      actions={{
        ...actions,
        // Forwarding is a channel affordance: a DM has no channel to forward from.
        onForwardMessage: kind === "channel" && targetId ? actions.onForwardMessage : undefined,
      }}
      editDisabledIds={props.editDisabledIds}
      mentionTarget={props.mentionTarget}
      presenceTarget={targetId ? presenceTargetKey(kind, targetId) : undefined}
      pinnedIds={props.pinnedIds}
      directMessage={props.directMessage}
      acknowledgements={props.acknowledgements}
      acknowledgingId={props.acknowledgingId}
      resolveRecipientIdentities={resolveRecipientIdentities}
      recentReactionEmojis={props.recentReactionEmojis}
      emojiUsage={props.emojiUsage}
      onEmojiToneChange={props.onEmojiToneChange}
      focusMessageId={props.focusMessageId}
      focusRequest={props.focusRequest}
      focusReturnRef={focusReturnRef}
      conversationKey={props.conversationKey}
      unreadCountAtOpen={props.unreadCountAtOpen}
      firstUnreadSeqAtOpen={props.firstUnreadSeqAtOpen}
      initialAnchor={props.initialAnchor}
      onCaptureAnchor={props.onCaptureAnchor}
      serverReadThrough={props.serverReadThrough}
      markedUnreadMessageId={props.markedUnreadMessageId}
      serverUnreadEpoch={props.serverUnreadEpoch}
      serverUnreadCount={props.serverUnreadCount}
      autoReadSuspended={props.autoReadSuspended}
      interactionSignal={props.interactionSignal}
      onResumeAutoRead={props.onResumeAutoRead}
      onReadProgress={props.onReadProgress}
      exposure={props.exposure}
    />
  );
}
