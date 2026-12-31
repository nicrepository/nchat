/**
 * The conversation viewport (issue #834): one hook that owns where the timeline
 * is scrolled to and why, so the timeline itself can be about drawing messages.
 *
 * It composes the primitives in this directory over one shared scroll authority
 * (see useViewportCore) — opening position, tail following, prepend
 * restoration, pagination, jumps, focus recovery, anchor capture — and hands
 * back only what the timeline has to render: the refs to attach, and the values
 * it draws.
 *
 * The timeline never learns the phase, the observers, or the restoration: every
 * invariant those encode stays on this side of the boundary.
 */

import type { RefObject } from "react";
import type { Virtualizer } from "@tanstack/react-virtual";

import type { Message } from "../../chatTypes";
import type { ViewportAnchor } from "../../chatViewportPersistence";
import type { LastMutation } from "../../useMessages";
import type { TimelineRow } from "../../timelineVirtualization";
import { useCallback } from "react";

import { scrollButtonState, type ScrollButtonState } from "./navigation";
import { useViewportCore } from "./useViewportCore";
import { isSameRequest, useInstantPositioning, useOpenPositionResolution } from "./useOpenPosition";
import { usePrependRestoreEffects, useRowResizeAdjustment } from "./usePrependRestore";
import { useTimelineRows } from "./useTimelineRows";
import { useNavigator, useUnreadBoundary } from "./useNavigator";
import { useTailArrival, useTailFollow } from "./useTailFollow";
import type { TimelinePosition } from "../../messages/messageOrder";
import type { ReadProgress } from "../../readCursor";
import type { ExposureCapability } from "../read/useExposureDetection";
import { useReadCursor } from "../read/useReadCursor";
import { useMessageJump } from "./useMessageJump";
import {
  useAnchorCapture,
  useInfiniteTop,
  useListFocusRecovery,
  useTargetFocusReturn,
  type FocusReturn,
} from "./useListBoundaries";

export interface ConversationViewportInput {
  messages: Message[];
  currentUserId: string;
  hasMore: boolean;
  /** Older pages that have come back, with a page or an error (#1088). */
  olderPagesSettled: number;
  lastMutation: LastMutation;
  /** `${kind}:${targetId}` — keys the per-conversation viewport anchor. */
  conversationKey: string;
  /** The sidebar's unread_count for this target as of opening it. */
  unreadCountAtOpen: number;
  firstUnreadSeqAtOpen?: string;
  /** The anchor this conversation was left at, if any. */
  initialAnchor: ViewportAnchor | null;
  /** A `?message=` deep link. */
  focusMessageId?: string;
  /** Which request asked for it, so asking again travels again (issue #896). */
  focusRequest?: string;
  /** #1099: the target focus is to return to, held above this list's lifetime. */
  focusReturnRef: RefObject<FocusReturn | null>;
  onLoadMore: () => void;
  onCaptureAnchor: (key: string, anchor: ViewportAnchor) => void;
  /** #1082: the server's current read point for this conversation, live. */
  serverReadThrough: TimelinePosition | null | undefined;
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

export interface ConversationViewport {
  /** Callback ref for the scroll container — also publishes it as state. */
  attachList: (element: HTMLDivElement | null) => void;
  /** #788: the ResizeObserver target — the wrapper a growing row moves. */
  contentRef: RefObject<HTMLDivElement | null>;
  /** The pagination sentinel. */
  topSentinelRef: RefObject<HTMLDivElement | null>;
  /** The tail sentinel: the scroll target and the arrival confirmation. */
  bottomRef: RefObject<HTMLDivElement | null>;
  /** #492: what AT_FIRST_UNREAD positioning actually lands on. */
  unreadDividerRef: RefObject<HTMLDivElement | null>;
  /**
   * #675: the scroll container as state, because the attachment observers need
   * it as their IntersectionObserver root and a ref alone never tells a
   * consumer it has arrived.
   */
  scrollRoot: HTMLDivElement | null;
  setMessageRef: (messageId: string, el: HTMLElement | null) => void;
  rows: TimelineRow[];
  virtualized: boolean;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  firstUnreadMessageId: string | null;
  highlightedMessageId: string | null;
  jumpToMessage: (messageId: string) => void;
  /**
   * #1099: a message target the bounded search could not reach, and that is
   * still not loaded — what the reader is told instead of a silent fallback.
   */
  targetMissed: boolean;
  /** #1099: marks a target as followed from inside the list; see useTargetFocusReturn. */
  armFocusReturn: (messageId: string) => void;
  /** #880: the one floating control — whether it shows, and what it offers. */
  scrollButton: ScrollButtonState;
  /** What pressing that control does, which depends on what it offers. */
  onScrollButtonClick: () => void;
  /** Where focus lands when the row that held it has been unmounted. */
  focusList: () => void;
}

export function useConversationViewport(input: ConversationViewportInput): ConversationViewport {
  const { core, phase, scrollRoot } = useViewportCore();

  // Order below is load-bearing, and it is the order of the layout effects each
  // of these registers — React runs them in registration order:
  //
  //   1. the row model, so every position expressed as a row index is current
  //      before anything looks one up;
  //   2. the navigator, whose per-commit pass re-derives its destination from
  //      that model (#880);
  //   3. the opening position's one instant scroll, which looks one up — and
  //      which hands the unread boundary to the navigator above;
  //   4. the prepend restoration, whose first effect arms what its second
  //      consumes in the very same commit.
  //
  // Reordering these silently breaks #492/#675/#880: a scroll resolved against
  // a stale row index lands on the wrong message, a restoration armed after its
  // own pass effect never runs at all, and a navigation pass that runs before
  // the row model is a destination computed from the previous page.
  const resolution = useOpenPositionResolution({
    core,
    messages: input.messages,
    currentUserId: input.currentUserId,
    hasMore: input.hasMore,
    olderPagesSettled: input.olderPagesSettled,
    unreadCountAtOpen: input.unreadCountAtOpen,
    firstUnreadSeqAtOpen: input.firstUnreadSeqAtOpen,
    initialAnchor: input.initialAnchor,
    focusMessageId: input.focusMessageId,
    focusRequest: input.focusRequest ?? "",
    onLoadMore: input.onLoadMore,
  });
  const { firstUnreadMessageId, resolved } = resolution;
  const effectiveFirstUnreadMessageId = input.markedUnreadMessageId ?? firstUnreadMessageId;

  const adjustForRowResize = useRowResizeAdjustment(core);

  const { rows, virtualized, virtualizer } = useTimelineRows({
    core,
    messages: input.messages,
    firstUnreadMessageId: effectiveFirstUnreadMessageId,
    adjustForRowResize,
  });

  const arrival = useTailArrival(core);
  const navigator = useNavigator({
    core,
    conversationKey: input.conversationKey,
    onTailArrived: arrival.arrive,
  });

  useInstantPositioning(
    core,
    resolution.scrollTarget,
    resolution.target,
    navigator.navigateToTail,
    navigator.navigateToFirstUnread,
  );

  usePrependRestoreEffects({
    core,
    messages: input.messages,
    lastMutation: input.lastMutation,
    resolved,
  });

  useTailFollow({
    core,
    messages: input.messages,
    lastMutation: input.lastMutation,
    resolved,
    arrival,
    navigator,
  });

  // #1088: a link the opening could not reach settled on another destination.
  // That request is spent — a page the reader loads by hand later must not yank
  // them back to it — but asking again for the same message still travels.
  // #1099: only the very request the opening was decided for — the same
  // message *and* the same navigation. Anything asked for afterwards, the
  // missed message included once a later page brought it in, is followed
  // without reopening the conversation.
  const focusMissed =
    resolution.target !== null &&
    resolution.target !== "MESSAGE_TARGET" &&
    isSameRequest(resolution.settledFor, input.focusMessageId, input.focusRequest);
  const { highlightedMessageId, jumpToMessage } = useMessageJump(
    core,
    input.messages,
    input.focusMessageId,
    input.focusRequest,
    focusMissed,
  );
  const targetMissed =
    focusMissed &&
    !!input.focusMessageId &&
    !input.messages.some((message) => message.id === input.focusMessageId);

  useInfiniteTop(core, input.hasMore, input.onLoadMore);
  useAnchorCapture(core, input.conversationKey, input.onCaptureAnchor);
  const focusList = useListFocusRecovery(core);
  const armFocusReturn = useTargetFocusReturn(
    core,
    input.focusReturnRef,
    input.focusMessageId,
    input.focusRequest,
    targetMissed,
  );

  // #1082: read state, beside the viewport rather than inside it — it reads
  // the same mounted rows and never moves the scrollport. Last on purpose: its
  // look after each commit is a layout effect too, and by registering after
  // every one above it runs after all of them — after the opening position has
  // started its navigation, a prepend restoration has armed, and a deep link
  // has claimed the scrollport — so it never reads a frame one of them is
  // about to move.
  const read = useReadCursor({
    core,
    messages: input.messages,
    currentUserId: input.currentUserId,
    unreadCountAtOpen: input.unreadCountAtOpen,
    firstUnreadSeqAtOpen: input.firstUnreadSeqAtOpen,
    serverReadThrough: input.serverReadThrough,
    serverUnreadEpoch: input.serverUnreadEpoch,
    serverUnreadCount: input.serverUnreadCount,
    autoReadSuspended: input.autoReadSuspended,
    interactionSignal: input.interactionSignal,
    onResumeAutoRead: input.onResumeAutoRead,
    resolved,
    conversationKey: input.conversationKey,
    onReadProgress: input.onReadProgress,
    exposure: input.exposure,
  });

  const boundaryAhead = useUnreadBoundary(core, effectiveFirstUnreadMessageId);
  const scrollButton = scrollButtonState({
    awayFromTail: phase !== "AT_BOTTOM" && phase !== "RESTORING_POSITION",
    unreadCount: read.unreadCount,
    hasBoundary: effectiveFirstUnreadMessageId !== null,
    boundaryAhead,
  });
  // #880 item 10: one control, two destinations. Which one it means is the
  // button state's answer, so pressing it can only ever agree with what it
  // says — there is no second source deciding where it goes.
  const { navigateToFirstUnread, navigateToTail } = navigator;
  const onResumeAutoRead = input.onResumeAutoRead;
  const onScrollButtonClick = useCallback(() => {
    onResumeAutoRead?.();
    if (scrollButton.mode === "first-unread") navigateToFirstUnread("button");
    else navigateToTail("button");
  }, [navigateToFirstUnread, navigateToTail, scrollButton.mode, onResumeAutoRead]);

  return {
    attachList: core.attachList,
    contentRef: core.contentRef,
    topSentinelRef: core.topSentinelRef,
    bottomRef: core.bottomRef,
    unreadDividerRef: core.unreadDividerRef,
    scrollRoot,
    setMessageRef: core.setMessageRef,
    rows,
    virtualized,
    virtualizer,
    firstUnreadMessageId,
    highlightedMessageId,
    jumpToMessage,
    targetMissed,
    armFocusReturn,
    scrollButton,
    onScrollButtonClick,
    focusList,
  };
}
