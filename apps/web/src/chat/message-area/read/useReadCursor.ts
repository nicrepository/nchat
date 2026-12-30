/**
 * The read cursor controller for one open conversation (issue #1082).
 *
 *   mounted rows → rows the reader actually saw → latest position read
 *     → monotonic cursor → unread projection → published to the sidebar
 *
 * It takes facts from the viewport and never gives it orders: it reads the
 * scroll container and the mounted rows useViewportCore already keeps, and it
 * never scrolls, navigates or restores anything. Where the timeline is and how
 * far the reader has read are two different answers, and this hook only owns
 * the second one.
 *
 * "Saw" is decided by readVisibility's rule, and only while somebody can be
 * looking — the tab is visible and the window has focus — and only while the
 * reader owns the scrollport. Before the opening position is settled, and
 * while a navigation, a prepend restoration or a jump is carrying the
 * scrollport somewhere, the frames on screen are transitional: nothing is read
 * off them, and the reading starts where the trip ends.
 *
 * Two inputs move the cursor, and only one of them writes:
 *
 *  - what this reader was observed to read, published with its position so the
 *    sidebar persists it;
 *  - the server's read point (another tab or device read further), adopted
 *    as-is: it is already persisted, so it is never echoed back as a write,
 *    and the sidebar already shows the count that came with it.
 *
 * The count the conversation was opened with stays what it was at opening: it
 * placed the "Novas mensagens" boundary, and that is all it decides.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { isEligibleUnreadMessage } from "../../chatViewportState";
import type { Message } from "../../chatTypes";
import type { TimelinePosition } from "../../messages/messageOrder";
import { useLatestRef } from "../../messages/useLatestRef";
import {
  isReadThrough,
  laterReadPosition,
  openingReadCursor,
  pointInWindow,
  projectUnread,
  type ReadPosition,
  type ReadProgress,
} from "../../readCursor";
import type { ViewportCore } from "../viewport/useViewportCore";
import { latestExposedMessage, pageIsAttended } from "./readVisibility";
import { useExposureDetection, type ExposureCapability } from "./useExposureDetection";

interface Params {
  core: ViewportCore;
  messages: Message[];
  currentUserId: string;
  /** The sidebar's unread_count for this target as of opening it. */
  unreadCountAtOpen: number;
  /** Where those unread messages begin, from a server that says (issue #1221). */
  firstUnreadSeqAtOpen?: string;
  /** The server's current read point for this conversation, live. */
  serverReadThrough: TimelinePosition | null | undefined;
  /** Issue #1316: the server's manual mark-as-unread epoch, live. */
  serverUnreadEpoch?: number;
  /**
   * Issue #1316: the server's unread count for resetting on remote unread.
   * Undefined while the epoch is known and its count is not (#1223).
   */
  serverUnreadCount?: number;
  /** Issue #1316: suspends automatic viewport reads after marking unread. */
  autoReadSuspended?: boolean;
  /** Issue #1316: increments when the user interacts (typing/sending/scroll button). */
  interactionSignal?: number;
  /** Issue #1316: called when a user interaction resumes automatic reading. */
  onResumeAutoRead?: () => void;
  /** Whether the opening position has been settled; nothing is read before. */
  resolved: boolean;
  /** `${kind}:${targetId}` of the conversation this timeline was mounted for. */
  conversationKey: string;
  onReadProgress: (conversationKey: string, progress: ReadProgress) => void;
  /** Individual exposure (#1364). No surface passes it yet: see useExposureDetection. */
  exposure?: ExposureCapability;
}

/** A position the reader was seen to reach, and the unread epoch it was under. */
interface Observation {
  epoch: number;
  position: ReadPosition;
}

/** The later of two observations; the same object when nothing moved. */
function laterObservation(current: Observation | null, seen: Observation): Observation {
  if (current?.epoch !== seen.epoch) return seen;
  const position = laterReadPosition(current.position, seen.position);
  return position === current.position ? current : { ...current, position };
}

export function useReadCursor(params: Params): { unreadCount: number } {
  const {
    core,
    messages,
    currentUserId,
    resolved,
    serverUnreadEpoch = 0,
    serverUnreadCount,
    autoReadSuspended = false,
    interactionSignal = 0,
    onResumeAutoRead,
  } = params;
  // Frozen when the timeline mounts — which is per conversation, since it
  // unmounts on every switch — and reset when a manual mark-as-unread advances
  // the server epoch (#1316).
  const [opening, setOpening] = useState<{
    conversationKey: string;
    unreadCount: number;
    /** The count is this window's own, until the server gives the epoch's (#1223). */
    provisional?: boolean;
    cursor: TimelinePosition | null;
    tail: ReadPosition | null;
  }>(() => ({
    conversationKey: params.conversationKey,
    unreadCount: params.unreadCountAtOpen,
    cursor: openingReadCursor(
      messages,
      currentUserId,
      params.unreadCountAtOpen,
      params.firstUnreadSeqAtOpen,
    ),
    tail: messages.at(-1) ?? null,
  }));
  const [remoteSuspended, setRemoteSuspended] = useState(false);
  const [epochResetKey, setEpochResetKey] = useState(0);
  // Opened between an epoch and its count (#1223): the count at opening is from
  // before it, so the reset below applies to the opening too.
  const [knownEpoch, setKnownEpoch] = useState(
    serverUnreadCount === undefined ? 0 : serverUnreadEpoch,
  );
  // Kept with the epoch it was read under, never cleared: React may still apply
  // an update queued before a mark-as-unread after the reset, and one read then
  // must not count as reading now (#1416).
  const [observation, setObservation] = useState<Observation | null>(null);
  const observed = observation?.epoch === knownEpoch ? observation.position : null;
  const [lastInteraction, setLastInteraction] = useState(interactionSignal);

  // Adjusting state directly during render when serverUnreadEpoch advances
  // ensures auto-read is suspended synchronously before useReadDetection's
  // layout effect runs in the same commit (#1316).
  if (serverUnreadEpoch > knownEpoch) {
    setKnownEpoch(serverUnreadEpoch);
    const nextCursor = pointInWindow(params.serverReadThrough, messages)
      ? params.serverReadThrough
      : null;
    setOpening({
      conversationKey: params.conversationKey,
      unreadCount:
        serverUnreadCount ??
        messages.filter((message) => isEligibleUnreadMessage(message, currentUserId)).length,
      provisional: serverUnreadCount === undefined,
      cursor: nextCursor,
      tail: messages.at(-1) ?? null,
    });
    setRemoteSuspended(true);
    setEpochResetKey((key) => key + 1);
  } else if (opening.provisional && serverUnreadCount !== undefined) {
    const tail = messages.at(-1) ?? null;
    setOpening({ ...opening, unreadCount: serverUnreadCount, provisional: false, tail });
  }

  // Similarly, adjust remoteSuspended synchronously on user interaction signals.
  if (interactionSignal !== lastInteraction) {
    setLastInteraction(interactionSignal);
    if (remoteSuspended) setRemoteSuspended(false);
  }

  const prevInteractionRef = useRef(interactionSignal);
  useEffect(() => {
    if (interactionSignal === prevInteractionRef.current) return;
    prevInteractionRef.current = interactionSignal;
    if (autoReadSuspended) onResumeAutoRead?.();
  }, [interactionSignal, autoReadSuspended, onResumeAutoRead]);

  const suspended = autoReadSuspended || remoteSuspended;
  const resumeAutoRead = useCallback(() => {
    setRemoteSuspended(false);
    onResumeAutoRead?.();
  }, [onResumeAutoRead]);

  const advance = useCallback(
    (position: ReadPosition) =>
      setObservation((current) => laterObservation(current, { epoch: knownEpoch, position })),
    [knownEpoch],
  );

  const authority = pointInWindow(params.serverReadThrough, messages)
    ? params.serverReadThrough
    : null;
  // What was already known read before this reader did anything here.
  const known = later(opening.cursor, authority);
  const cursor = later(known, observed);
  const unreadCount = useMemo(
    () =>
      projectUnread({
        messages,
        currentUserId,
        cursor,
        unreadCountAtOpen: opening.unreadCount,
        openTail: opening.tail,
      }),
    [messages, currentUserId, cursor, opening],
  );

  useReadDetection(core, messages, currentUserId, resolved, suspended, resumeAutoRead, advance);
  useExposureDetection({
    core,
    messages,
    currentUserId,
    enabled: resolved && !suspended,
    exposure: params.exposure,
  });
  usePublishProgress(
    opening.conversationKey,
    observed,
    known,
    epochResetKey,
    params.onReadProgress,
  );

  return { unreadCount };
}

/** The later of two points, either of which may be missing. */
function later(
  current: TimelinePosition | null,
  incoming: TimelinePosition | null,
): TimelinePosition | null {
  return incoming ? laterReadPosition(current, incoming) : current;
}

/**
 * Reports what this reader did, and nothing else: a cursor they were observed
 * to reach past everything already known read. An authoritative point arriving
 * on its own changes the button's projection but publishes nothing — echoing
 * it would be a write of the server's own state.
 *
 * Layout-phase, like the look on commit: a message that arrives already on
 * screen is read inside the same synchronous pass that rendered it.
 */
function usePublishProgress(
  conversationKey: string,
  observed: ReadPosition | null,
  known: TimelinePosition | null,
  epochResetKey: number,
  onReadProgress: (conversationKey: string, progress: ReadProgress) => void,
) {
  const latestOnReadProgress = useLatestRef(onReadProgress);
  const published = useRef<ReadPosition | null>(null);
  const lastResetRef = useRef(epochResetKey);
  useLayoutEffect(() => {
    if (epochResetKey !== lastResetRef.current) {
      lastResetRef.current = epochResetKey;
      published.current = null;
    }
    if (!observed || observed === published.current || isReadThrough(known, observed)) return;
    published.current = observed;
    latestOnReadProgress.current(conversationKey, { readThrough: observed });
  }, [conversationKey, observed, known, epochResetKey, latestOnReadProgress]);
}

/**
 * Looks for newly seen rows whenever what is on screen may have changed: a
 * scroll, a commit (new rows, a remeasure, a settled opening or trip), the tab
 * becoming visible, the window regaining focus. Each look measures only the
 * mounted rows, and only a position later than the observed one re-renders.
 */
function useReadDetection(
  core: ViewportCore,
  messages: Message[],
  currentUserId: string,
  resolved: boolean,
  suspended: boolean,
  onResumeAutoRead: () => void,
  advance: (position: ReadPosition) => void,
) {
  // What a row accounts for when it is seen: its own message, when that can be
  // unread at all. Every message that can be unread has a row of its own —
  // conversation events included (see systemMessagePresentation) — so nothing
  // is ever read by being next to something else.
  const readByRow = useMemo(() => {
    const byId = new Map<string, ReadPosition>();
    for (const message of messages) {
      if (isEligibleUnreadMessage(message, currentUserId)) byId.set(message.id, message);
    }
    return byId;
  }, [messages, currentUserId]);

  const look = () => {
    const list = core.listRef.current;
    if (!list || !resolved || suspended || core.ownsScrollport() || !pageIsAttended()) return;
    const viewport = list.getBoundingClientRect();
    const seen = latestExposedMessage(core.messageRefs.current, viewport, (id) =>
      readByRow.get(id),
    );
    if (seen) advance(seen);
  };
  // The listeners below are registered once and always call this render's look.
  const latestLook = useLatestRef(look);
  const latestSuspended = useLatestRef(suspended);
  const latestResume = useLatestRef(onResumeAutoRead);

  // After every commit: new rows, a remeasure, the end of a trip. Registered
  // last in useConversationViewport, so every ownership the viewport takes in
  // this commit is already in place when it runs.
  useLayoutEffect(() => {
    latestLook.current();
  });

  useEffect(() => {
    const list = core.listRef.current;
    if (!list) return;
    const onScroll = () => {
      if (latestSuspended.current) {
        if (!core.ownsScrollport()) latestResume.current();
        return;
      }
      latestLook.current();
    };
    const onChange = () => latestLook.current();
    list.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("visibilitychange", onChange);
    window.addEventListener("focus", onChange);
    return () => {
      list.removeEventListener("scroll", onScroll);
      document.removeEventListener("visibilitychange", onChange);
      window.removeEventListener("focus", onChange);
    };
  }, [core, latestLook, latestSuspended, latestResume]);
}
