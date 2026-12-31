import {
  invalidateConversationDetails,
  invalidateOpenConversationDetails,
} from "./detailsInvalidation";
import { withdrawConversationNotifications } from "../notifications/withdrawConversationNotifications";
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";

import { ApiRequestError } from "../lib/api";
import { getSessionGeneration, isAuthenticated, onAuthChange } from "../lib/authSession";

import {
  fetchSidebarData,
  leaveConversation as leaveConversationRequest,
  markConversationRead,
  markConversationUnread,
  recordExposures,
  renameChannel as renameChannelRequest,
  renameGroup as renameGroupRequest,
  setGroupAvatarEmoji,
  setConversationMuted,
  setConversationNotificationMode,
  setSidebarConversationPinned,
} from "./chatApi";
import type { WorkspaceAttachmentLimits } from "./chatApi";
import { computeBackoffDelay } from "./chatSocket";
import { normalizeChatTargetId } from "./chatTargetId";
import {
  normalizeMessagePriority,
  type Channel,
  type ChannelCategory,
  type ConversationActivity,
  type ConversationNotificationLevel,
  type ConversationNotificationMode,
  type ConversationReadState,
  type DMConversation,
} from "./chatTypes";
import {
  createExposureWriter,
  type ExposureBatch,
  type ExposureContexts,
  type ExposureWriter,
} from "./exposureWriter";
import { laterActivity } from "./sidebarOrder";
import { clearPendingExposures } from "./pendingExposurePersistence";
import { clearPendingReads, loadPendingReads, savePendingReads } from "./pendingReadPersistence";
import { isReadThrough, readEpochOf, type ReadProgress } from "./readCursor";
import { parseMessageSeq } from "./messages/messageOrder";
import {
  createReadCursorWriter,
  readTargetFromKey,
  readTargetKey,
  type PendingRead,
  type ReadCursorWriter,
  type ReadTarget,
  type ReadWriteOutcome,
  type ReadWriteSender,
} from "./readCursorWriter";
import {
  acceptServerRead,
  acceptSidebarAnswer,
  applyArrival,
  applyCursorUpdate,
  applyMarkAllRequested,
  applyReadProgress,
  rememberRead,
  type AnswerProvenance,
  type ReadRow,
} from "./sidebarReadState";
import {
  loadPersistedUnread,
  savePersistedUnread,
  type PersistedUnreadEntry,
} from "./sidebarUnreadPersistence";
import type { InAppAlert } from "./InAppMessageAlert";
import {
  presentLiveMessageNotification,
  type MessageNotificationEvent,
  type MessagePresentationSinks,
} from "./notificationPresentation";
import { admitRealtimeMessage } from "./realtimeMessageLedger";
import { isNamedRecipient } from "./soundRules";
import {
  useChatWebSocket,
  type ReadCursorUpdatedEvent,
  type WSMessageCreatedEvent,
  type WSSubscriptionTarget,
} from "./useChatWebSocket";

// ── State ────────────────────────────────────────────────────────────────────

/** #1082: a write's answer, and when — on the session's request clock — it was sent. */
type TimedReadState = ConversationReadState & { startedAt: number };

export type SidebarState =
  | { status: "loading" }
  | { status: "error"; error: string }
  | {
      status: "ready";
      currentUserId: string;
      workspaceId: string;
      attachmentLimits?: WorkspaceAttachmentLimits;
      /**
       * Whether this deployment has opened the issue #136 rollout gate, as the
       * server reported it in the same payload that hydrated this state.
       *
       * The settings page reads it to decide which control to render: the
       * binary switch every build has always had, or the three-mode select.
       * It is an affordance and never the control — the server re-derives the
       * same answer on every write.
       *
       * Optional for the same reason `attachmentLimits` is: a state assembled
       * without it — a fixture, or a build whose payload predates the field —
       * reads as "off", which is the compatible control rather than an offer
       * the server would refuse.
       */
      notificationLevelsEnabled?: boolean;
      /**
       * Issue #1082: whether this server implements the precise read cursor,
       * as the payload that hydrated this state says. Reading is persisted
       * progressively only when it does.
       */
      preciseReadCursor?: boolean;
      /** Issue #1316: whether this server implements POST .../unread and unread_epoch. */
      markUnreadEnabled?: boolean;
      channels: Channel[];
      dms: DMConversation[];
      categories: ChannelCategory[];
    };

type Action =
  | {
      type: "loaded";
      currentUserId: string;
      workspaceId: string;
      attachmentLimits: WorkspaceAttachmentLimits;
      notificationLevelsEnabled: boolean;
      channels: Channel[];
      dms: DMConversation[];
      categories: ChannelCategory[];
      /**
       * Unread/mention state restored from localStorage for this
       * (user, workspace) — only consulted when there is no in-memory
       * `previous` state yet (the very first load of the tab). Required
       * rather than optional so every dispatch site states its intent
       * explicitly; refreshSidebar() always passes [] since `previous` is
       * never undefined there.
       */
      persistedUnread: PersistedUnreadEntry[];
      preciseReadCursor: boolean;
      markUnreadEnabled: boolean;
      /** #1082: when, on the session's request clock, this fetch started and landed. */
      provenance: AnswerProvenance;
    }
  | { type: "error"; error: string }
  | { type: "reload" }
  | {
      type: "message_created";
      target: WSSubscriptionTarget;
      senderId: string;
      messageId: string;
      /** The message's own persisted creation instant, as the server stated it. */
      messageCreatedAt: string;
      messageSeq?: string;
      /** Whether this message names the current user (specific @mention or @all). */
      isMentioned: boolean;
      /** #1082: the request-clock tick at which this client learned of the message. */
      at: number;
    }
  | { type: "read_progress"; target: WSSubscriptionTarget; progress: ReadProgress }
  | { type: "marked_all_read"; target: WSSubscriptionTarget; at: number }
  | {
      type: "read_confirmed";
      target: WSSubscriptionTarget;
      outcome: ReadWriteOutcome<TimedReadState>;
      receivedAt: number;
    }
  | {
      type: "unread_confirmed";
      target: WSSubscriptionTarget;
      state: ConversationReadState;
      provenance: AnswerProvenance;
    }
  | { type: "cursor_updated"; event: ReadCursorUpdatedEvent; at: number }
  | { type: "pin_changed"; target: WSSubscriptionTarget; pinnedAt: string | null }
  | {
      type: "preference_changed";
      target: WSSubscriptionTarget;
      change: ConversationPreferenceChange;
    };

/**
 * Replaces the list with the server's, keeping each surviving item's activity
 * at the later of the two instants (issue #414).
 *
 * Membership comes from `incoming` and only from there. An item the server
 * stopped returning — access revoked, conversation archived — disappears, and
 * one it started returning appears; nothing is retained merely because it was
 * on screen a moment ago. What survives the swap is a single fact per surviving
 * item: how recently it was written in.
 *
 * That is what settles the refetch/event race without a request-generation
 * counter. A response computed before an event arrived reports the older
 * activity, and `laterActivity` keeps the newer one, so a slow response cannot
 * undo a conversation's promotion; a response computed after reports the same
 * or newer, and wins. Since activity never moves backwards in the database
 * (deletion is soft and leaves created_at intact), taking the maximum can only
 * ever agree with what is persisted.
 */
function mergeActivity<T extends ConversationActivity & { id: string }>(
  incoming: T[],
  previous: T[] | undefined,
): T[] {
  if (!previous?.length) return incoming;
  const known = new Map(previous.map((item) => [item.id, item.lastMessageAt]));
  return incoming.map((item) => {
    if (!known.has(item.id)) return item;
    const merged = laterActivity(item.lastMessageAt, known.get(item.id));
    return merged === item.lastMessageAt ? item : { ...item, lastMessageAt: merged };
  });
}

/**
 * Restores unread/mention state across a "loaded" dispatch — the reducer's
 * only reconciliation point, run on mount and on every refreshSidebar().
 *
 * Each row is what sidebarReadState makes of the server's answer and what this
 * session remembers about it (#1082). Membership still comes from `incoming`
 * only, same as mergeActivity — this never fabricates a row for a conversation
 * the server did not return.
 */
function mergeUnread<T extends ReadRow>(
  incoming: T[],
  previous: T[] | undefined,
  type: "channel" | "dm",
  action: Extract<Action, { type: "loaded" }>,
): T[] {
  const known = new Map((previous ?? []).map((item) => [item.id, item]));
  const restored = new Map(
    action.persistedUnread.filter((entry) => entry.type === type).map((entry) => [entry.id, entry]),
  );
  return incoming.map((item) =>
    acceptSidebarAnswer(
      rememberRead(item, known.get(item.id), restored.get(item.id)),
      {
        readState: item.readState,
        unreadCount: item.unreadCount,
        precise: action.preciseReadCursor,
      },
      action.provenance,
    ),
  );
}

/**
 * Moves one conversation's activity forward, and never backwards.
 *
 * Only the item the event names is touched, and only when it is already in the
 * list: an event for a conversation the sidebar does not have is not enough to
 * build a row from, because the server — not a broadcast — decides what this
 * user may see. `laterActivity` makes the update monotonic and idempotent, so
 * an event that arrives out of order cannot demote a conversation and the same
 * event applied twice is indistinguishable from once.
 */
function bumpActivity<T extends ConversationActivity & { id: string }>(
  items: T[],
  targetId: string,
  messageCreatedAt: string,
): T[] {
  return items.map((item) => {
    if (item.id !== targetId) return item;
    const merged = laterActivity(item.lastMessageAt, messageCreatedAt);
    return merged === item.lastMessageAt ? item : { ...item, lastMessageAt: merged };
  });
}

/**
 * Applies one per-conversation preference to whichever list owns the target.
 *
 * Pin and mute are the same operation on two different fields — find the row by
 * id, replace one value, leave every other row untouched — so they share this
 * rather than each carrying a copy of the branch. Both are private to the
 * viewer, which is why neither ever needs to touch anything but the named row.
 *
 * Membership is never invented here: an id the list does not hold changes
 * nothing, because what this user may see is the server's decision and not an
 * event's.
 */
/**
 * One optimistic change to a conversation's notification preference.
 *
 * The two fields are optional and independent, which is the invariant of issue
 * #136 expressed in the client's own state: silencing sets `muted` and says
 * nothing about the level, so turning notifications back on shows the level
 * that was already there rather than a guess. A change that sets only `muted`
 * is *how* the sidebar shortcut stays non-destructive.
 */
interface ConversationPreferenceChange {
  muted?: boolean;
  notificationLevel?: ConversationNotificationLevel;
}

function applyPreference(
  state: SidebarState,
  target: WSSubscriptionTarget,
  change: ConversationPreferenceChange | { pinnedAt: string | null },
): SidebarState {
  if (state.status !== "ready") return state;
  const update = <T extends { id: string }>(items: T[]): T[] =>
    items.map((item) => (item.id === target.targetId ? { ...item, ...change } : item));
  return {
    ...state,
    channels: target.kind === "channel" ? update(state.channels) : state.channels,
    dms: target.kind === "dm" ? update(state.dms) : state.dms,
  };
}

/**
 * Replaces the one row `target` names with `update(row)`, and returns the same
 * state object when the update changed nothing — so a repeated report costs no
 * render anywhere.
 */
function updateReadRow(
  state: Extract<SidebarState, { status: "ready" }>,
  target: WSSubscriptionTarget,
  update: <T extends ReadRow>(row: T) => T,
): SidebarState {
  const apply = <T extends ReadRow>(items: T[]): T[] => {
    const index = items.findIndex((item) => item.id === target.targetId);
    if (index < 0) return items;
    const updated = update(items[index]);
    if (updated === items[index]) return items;
    return items.map((item, i) => (i === index ? updated : item));
  };
  if (target.kind === "channel") {
    const channels = apply(state.channels);
    return channels === state.channels ? state : { ...state, channels };
  }
  const dms = apply(state.dms);
  return dms === state.dms ? state : { ...state, dms };
}

/**
 * Rebuilds the ready state from a server response, carrying forward the two
 * things the response does not carry: how recently each surviving conversation
 * was written in, and the viewer's unread/mention state.
 */
function applyLoaded(
  state: SidebarState,
  action: Extract<Action, { type: "loaded" }>,
): SidebarState {
  // Read state belongs to the user and workspace that produced it (#1082): a
  // payload for anyone else is a first load, never merged into theirs.
  const previous =
    state.status === "ready" &&
    state.currentUserId === action.currentUserId &&
    state.workspaceId === action.workspaceId
      ? state
      : undefined;
  const channels = mergeActivity(action.channels, previous?.channels);
  const dms = mergeActivity(action.dms, previous?.dms);
  return {
    status: "ready",
    currentUserId: action.currentUserId,
    workspaceId: action.workspaceId,
    attachmentLimits: action.attachmentLimits,
    notificationLevelsEnabled: action.notificationLevelsEnabled,
    preciseReadCursor: action.preciseReadCursor,
    markUnreadEnabled: action.markUnreadEnabled,
    channels: mergeUnread(channels, previous?.channels, "channel", action),
    dms: mergeUnread(dms, previous?.dms, "dm", action),
    categories: action.categories || [],
  };
}

function applyMessageCreated(
  state: SidebarState,
  action: Extract<Action, { type: "message_created" }>,
): SidebarState {
  if (state.status !== "ready") return state;
  const eligible = action.senderId !== state.currentUserId;
  const kind = {
    eligible,
    counts: eligible,
    isMention: action.isMentioned && eligible,
  };
  const message = {
    id: action.messageId,
    createdAt: action.messageCreatedAt,
    messageSeq: action.messageSeq,
  };
  const arrived = updateReadRow(state, action.target, (row) =>
    applyArrival(row, kind, message, action.at),
  );
  if (arrived.status !== "ready") return arrived;
  const { targetId } = action.target;
  if (action.target.kind === "channel") {
    return {
      ...arrived,
      channels: bumpActivity(arrived.channels, targetId, action.messageCreatedAt),
    };
  }
  return { ...arrived, dms: bumpActivity(arrived.dms, targetId, action.messageCreatedAt) };
}

/**
 * The read state of one row moved (#1082): the open timeline reported
 * progress, the reader marked everything read, or a write came back with the
 * server's answer. Only the named row is touched.
 */
function applyReadTransition(
  state: SidebarState,
  action: Extract<
    Action,
    { type: "read_progress" | "marked_all_read" | "read_confirmed" | "unread_confirmed" }
  >,
): SidebarState {
  if (state.status !== "ready") return state;
  return updateReadRow(state, action.target, (row) => {
    if (action.type === "read_progress") return applyReadProgress(row, action.progress);
    if (action.type === "marked_all_read") return applyMarkAllRequested(row, action.at);
    if (action.type === "unread_confirmed") {
      return acceptServerRead(row, action.state, action.provenance, { endsMarkAll: true });
    }
    // A precise answer means nothing to a row whose server no longer has the
    // cursor (a rollback that reached this tab after the write left).
    const { outcome, receivedAt } = action;
    const answer = state.preciseReadCursor ? outcome.state : undefined;
    const provenance = answer && { startedAt: answer.startedAt, receivedAt };
    return acceptServerRead(row, answer, provenance, { endsMarkAll: outcome.request === "all" });
  });
}

/**
 * read_cursor.updated (#1223), for the user and workspace on screen only. A
 * conversation the sidebar does not list stays unlisted: what this user may see
 * is the server's to say, never an event's.
 */
function applyCursorUpdated(
  state: SidebarState,
  { event, at }: Extract<Action, { type: "cursor_updated" }>,
): SidebarState {
  if (state.status !== "ready") return state;
  if (event.recipientUserId !== state.currentUserId || event.workspaceId !== state.workspaceId) {
    return state;
  }
  return updateReadRow(state, event.target, (row) => applyCursorUpdate(row, event.cursor, at));
}

// Routing only: each case names the transition and hands the state to the pure
// function that performs it. Every one of those functions is exhaustive about
// its own case, so what the switch shows is the set of transitions that exist.
function reducer(state: SidebarState, action: Action): SidebarState {
  switch (action.type) {
    case "loaded":
      return applyLoaded(state, action);
    case "error":
      return { status: "error", error: action.error };
    case "reload":
      return { status: "loading" };
    case "message_created":
      return applyMessageCreated(state, action);
    case "read_progress":
    case "marked_all_read":
    case "read_confirmed":
    case "unread_confirmed":
      return applyReadTransition(state, action);
    case "cursor_updated":
      return applyCursorUpdated(state, action);
    case "preference_changed":
      return applyPreference(state, action.target, action.change);
    case "pin_changed":
      return applyPreference(state, action.target, { pinnedAt: action.pinnedAt });
  }
}

function targetFromPath(pathname: string): WSSubscriptionTarget | undefined {
  const match = /^\/chat\/(channel|dm)\/([^/]+)$/.exec(pathname);
  if (!match?.[1] || !match[2]) return undefined;
  try {
    const targetId = normalizeChatTargetId(decodeURIComponent(match[2]));
    return targetId ? { kind: match[1] as "channel" | "dm", targetId } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the sidebar already knows about the conversation an event arrived in.
 *
 * One lookup rather than one per field: the mute preference and the
 * conversation's name are two facts about the same row, and reading it twice is
 * how they eventually come from different rows. The absent row is normalised
 * here as well, so the caller reads two plain values instead of re-deciding what
 * a missing conversation means at each use.
 */
function conversationRowFor(
  event: WSMessageCreatedEvent,
  state: SidebarState,
): { muted: boolean; name: string } {
  const items =
    state.status !== "ready" ? [] : event.target_type === "channel" ? state.channels : state.dms;
  const row = items.find(({ id }) => id === event.target_id);
  return { muted: Boolean(row?.muted), name: row?.name ?? "" };
}

/** The wire payload projected onto what the presentation layer reads. */
function notificationEventFrom(
  event: WSMessageCreatedEvent,
  payload: NonNullable<WSMessageCreatedEvent["payload"]>,
  conversationName: string,
): MessageNotificationEvent {
  return {
    eventId: payload.id,
    targetKind: event.target_type,
    targetId: event.target_id,
    senderId: payload.sender_id ?? "",
    senderDisplayName: payload.sender_display_name ?? "",
    // Typed unknown on the wire on purpose: it is a URL from another user's
    // profile and the payload does not vouch for it. A non-string is simply
    // no avatar, which the alert already renders as initials.
    senderAvatarUrl:
      typeof payload.sender_avatar_url === "string" ? payload.sender_avatar_url : undefined,
    bodyText: payload.body_text ?? "",
    conversationName,
    // Narrowed here, at the wire's edge, so the presentation layer receives one
    // of three values and never a server string it has to interpret (#826).
    priority: normalizeMessagePriority(payload.priority),
    policy: payload.notification_policy,
  };
}

/**
 * Hands one freshly received message to the presentation layer (issue #749).
 *
 * The sidebar's own part is over by the time this runs: the event has been
 * deduplicated and unread is about to be updated. Whether anything is heard or
 * shown, on which surface, and on which tab, is decided entirely over there —
 * this supplies the event plus the two facts no server can observe (the reader
 * has this conversation open here; they muted it).
 *
 * Nothing comes back. A chime that is blocked, an event another tab claimed, or
 * a browser that cannot coordinate at all changes nothing about the badge:
 * presentation and message state are separate on purpose.
 */
function presentIncomingMessage(
  event: WSMessageCreatedEvent,
  state: SidebarState,
  activeTarget: WSSubscriptionTarget | undefined,
  row: { muted: boolean; name: string },
  sinks: MessagePresentationSinks,
): void {
  const payload = event.payload;
  if (state.status !== "ready" || !payload) return;
  // Deliberately not awaited, and safe to drop: the presentation layer never
  // rejects, and its outcome changes nothing here. Whether this tab won the
  // event's claim, lost it, or found no way to coordinate at all, the unread
  // badge and the message itself are decided by the lines that follow.
  void presentLiveMessageNotification(
    notificationEventFrom(event, payload, row.name),
    {
      currentUserId: state.currentUserId,
      isMutedConversation: row.muted,
      isActiveConversation:
        activeTarget?.kind === event.target_type && activeTarget.targetId === event.target_id,
    },
    sinks,
  );
}

/**
 * #1082 (security review SR-002): how long the read cursor writer waits after
 * the server rate-limits a write — the server's own Retry-After for POST
 * …/read, a fixed 60s (UserRateLimiter).
 */
export const READ_RATE_LIMIT_BACKOFF_MS = 60_000;

function readBackoffAfter(error: unknown): number | undefined {
  const limited = error instanceof ApiRequestError && error.status === 429;
  return limited ? READ_RATE_LIMIT_BACKOFF_MS : undefined;
}

/**
 * #1220: how long before a read position is sent again after a failure that may
 * answer differently in a moment — no response, a timeout, a server error — on
 * the socket's own jittered schedule. A 4xx answers the same every time.
 */
function transientReadBackoffAfter(error: unknown, failures: number): number | undefined {
  if (!(error instanceof ApiRequestError)) return undefined;
  const { status } = error;
  const transient = status === 0 || status === 408 || status >= 500;
  return transient ? computeBackoffDelay(failures) : undefined;
}

// ── Hook ─────────────────────────────────────────────────────────────────────

type SidebarData = Awaited<ReturnType<typeof fetchSidebarData>>;

const noExposureContexts: ExposureContexts = new Map();

/** The "loaded" action a sidebar payload makes. */
function loadedAction(
  data: SidebarData,
  persistedUnread: PersistedUnreadEntry[],
  provenance: AnswerProvenance,
): Extract<Action, { type: "loaded" }> {
  return {
    type: "loaded",
    currentUserId: data.currentUserId,
    workspaceId: data.workspaceId,
    attachmentLimits: {
      maxUploadBytes: data.maxUploadBytes ?? null,
      maxFiles: data.maxFiles ?? 1,
      maxBytes: data.maxBytes ?? Number.MAX_SAFE_INTEGER,
    },
    notificationLevelsEnabled: data.notificationLevelsEnabled ?? false,
    channels: data.channels,
    dms: data.dms,
    categories: data.categories,
    persistedUnread,
    preciseReadCursor: data.preciseReadCursor ?? false,
    markUnreadEnabled: data.markUnread ?? false,
    provenance,
  };
}

/** Whose sidebar it is: the user and the workspace, as confirmedIdentity keys them. */
function identityOf({
  currentUserId,
  workspaceId,
}: {
  currentUserId: string;
  workspaceId: string;
}) {
  return `${currentUserId}:${workspaceId}`;
}

/**
 * The sidebar, as answered for the token installed when the answer arrives
 * (#1124 CQ-13). The answer says whose token asked, and a rotation while it was
 * out — even one labelled "refresh" — may have installed another account's:
 * what came back speaks for the previous token, so it is asked again under the
 * current one, failure included. Only an answer whose whole flight saw one
 * session generation is handed on; `wanted` false (the caller's session is
 * over) stops asking and lets the caller drop the answer.
 * One revalidation per operation: a successful refresh followed by another
 * 401 also changes generation, so following every change could retry forever.
 *
 * The answer is handed to `accept` / `refuse` in the very callback that checked
 * the generation, never returned for a later `.then` to take: between two
 * continuations another microtask — the refresh installing a token — can run,
 * and an answer checked for G1 would be taken under G2 (R6).
 */
function fetchSidebarForCurrentToken<T>(
  wanted: () => boolean,
  accept: (data: Awaited<ReturnType<typeof fetchSidebarData>>) => T,
  refuse: (error: unknown) => T,
  revalidationsLeft = 1,
): Promise<T> {
  const generation = getSessionGeneration();
  const answered = () => generation === getSessionGeneration() || !wanted();
  const again = () =>
    revalidationsLeft > 0
      ? fetchSidebarForCurrentToken(wanted, accept, refuse, revalidationsLeft - 1)
      : refuse(new Error("Não foi possível confirmar a sessão. Tente novamente."));
  return fetchSidebarData().then(
    (data) => (answered() ? accept(data) : again()),
    (error: unknown) => (answered() ? refuse(error) : again()),
  );
}

/**
 * Notes which conversations the server's newest sidebar still holds (#1219):
 * true while it lists one, false once it stopped. One it never listed is
 * absent — not evidence of anything, so it is not treated as lost. What was
 * waiting to be written there is dropped for good (#1220): access coming back
 * does not bring it back.
 */
function noteReadAccess(
  access: Map<string, boolean>,
  writer: ReadCursorWriter | null,
  data: SidebarData,
) {
  for (const key of access.keys()) access.set(key, false);
  for (const { id } of data.channels) {
    access.set(readTargetKey({ kind: "channel", targetId: id }), true);
  }
  for (const { id } of data.dms) access.set(readTargetKey({ kind: "dm", targetId: id }), true);
  for (const [key, listed] of access) {
    const target = listed ? undefined : readTargetFromKey(key);
    if (target) writer?.cancelPending(target);
  }
}

/**
 * What this tab's previous page left unsaved and may still send (#1220), as the
 * server's sidebar now stands: the same user and workspace, a conversation
 * still listed, and a position the server takes, under the same epoch, and does
 * not hold yet. A backoff stands even where its position does not, but never
 * longer than the server ever asks for — the clock may have moved since.
 */
function restorableReads(data: SidebarData): PendingRead[] {
  const listed = new Map<string, ConversationReadState | undefined>();
  for (const { id, readState } of data.channels) {
    listed.set(readTargetKey({ kind: "channel", targetId: id }), readState);
  }
  for (const { id, readState } of data.dms) {
    listed.set(readTargetKey({ kind: "dm", targetId: id }), readState);
  }
  const latest = Date.now() + READ_RATE_LIMIT_BACKOFF_MS;
  return loadPendingReads(identityOf(data))
    .filter(({ target }) => listed.has(readTargetKey(target)))
    .map((saved) => {
      const state = listed.get(readTargetKey(saved.target));
      const wanted =
        data.preciseReadCursor &&
        saved.position &&
        saved.epoch === readEpochOf(state) &&
        !isReadThrough(state?.readThrough, saved.position);
      return {
        ...saved,
        position: wanted ? saved.position : null,
        blockedUntil: Math.min(saved.blockedUntil, latest),
        retryAt: Math.min(saved.retryAt, latest),
      };
    });
}

/** Synchronizes read-writer epochs from a fresh sidebar payload (#1316). */
function syncWriterEpochs(writer: ReadCursorWriter | null, data: SidebarData) {
  if (!writer) return;
  for (const ch of data.channels) {
    if (ch.readState?.unreadEpoch) {
      writer.syncEpoch(
        { kind: "channel", targetId: ch.id },
        ch.readState.unreadEpoch,
        ch.readState.readThrough,
      );
    }
  }
  for (const dm of data.dms) {
    if (dm.readState?.unreadEpoch) {
      writer.syncEpoch(
        { kind: "dm", targetId: dm.id },
        dm.readState.unreadEpoch,
        dm.readState.readThrough,
      );
    }
  }
}

export function useChatSidebar() {
  const [state, dispatch] = useReducer(reducer, { status: "loading" });
  // The in-app surface of the delivery plan (issue #744). One alert, the newest,
  // and nothing kept: it is a notification, not a history. Held here because
  // this hook is where an arriving message is already turned into effects.
  const [inAppAlert, setInAppAlert] = useState<InAppAlert | null>(null);
  const dismissInAppAlert = useCallback(() => setInAppAlert(null), []);
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const openedTarget = targetFromPath(pathname);
  const openedTargetKind = openedTarget?.kind;
  const openedTargetId = openedTarget?.targetId;
  const mountedRef = useRef(true);
  const loadPromiseRef = useRef<Promise<void> | null>(null);
  // #1082: this session's request clock. Every sidebar fetch and read write
  // takes a tick when it starts and when it is answered, every arrival and
  // mark-all the tick at which it happened. It only answers causal questions —
  // was this request sent after that answer arrived, did this message arrive
  // before that request left — never which messages a snapshot counted. See
  // sidebarReadState.
  const clockRef = useRef(0);
  const tick = useCallback(() => ++clockRef.current, []);
  // #1082: the auth session the read state belongs to, advanced by the same
  // auth changes that restart the writer — a login, a logout, an account
  // switch, never a refresh rotation. A fetch started under another session
  // lands nowhere.
  const sessionRef = useRef(0);
  // #1082: whether the server takes precise read positions, as the newest
  // accepted payload said — synchronous, so a write about to be sent asks the
  // server that is there now, not the one the last render saw.
  const capabilityRef = useRef(false);
  const markUnreadCapabilityRef = useRef(false);
  // #1221: whether it takes them in message_seq order.
  const sequenceCapabilityRef = useRef(false);
  // #1219: which conversations this session may still advance a read cursor in
  // — see noteReadAccess. Synchronous for the same reason as the capability.
  const readAccessRef = useRef(new Map<string, boolean>());
  // #1220: a reconnect was signalled, and no sidebar payload has landed since.
  const reconnectedRef = useRef(false);
  // The writes waiting for that payload: told true when it lands, false when
  // the request for it failed.
  const reconnectWaitersRef = useRef<((confirmed: boolean) => void)[]>([]);
  const answerReconnectWaiters = useCallback((confirmed: boolean) => {
    for (const answer of reconnectWaitersRef.current.splice(0)) answer(confirmed);
  }, []);
  // #1082 (security review SR-001): the user (and workspace, #1124 CQ-13 —
  // identityOf) this session's read state was loaded for, and — after a
  // refresh rotation, until the server has said
  // whose token it is — the check every read write waits on. The refresh token
  // is a cookie every tab shares, so a rotation can hand this tab another
  // account's token; "refresh" is a claim, and this is where it is verified.
  const sessionUserRef = useRef<string | null>(null);
  const identityCheckRef = useRef<Promise<boolean> | null>(null);
  // Whether a rotated token is still waiting for the server to say whose it is:
  // until then the sidebar on screen is the previous identity's (#1124).
  const identityPending = useCallback(() => identityCheckRef.current !== null, []);
  // The same doubt, for what renders (CQ-07): a screen holding the previous
  // identity's state keeps it off screen while this is true.
  const [confirmingIdentity, setConfirmingIdentity] = useState(false);

  /**
   * What a fresh sidebar payload means for the read writes. After a reconnect
   * it is also the proof the writer waits for (#1220) — the server answered,
   * and said who still has access, under which epoch and capability — so what
   * the outage held back goes out here, never on the browser's word alone. The
   * session's first payload, whichever request brought it, says whose session
   * this is, and is what a position left by the previous page waits for.
   */
  const adoptReadContract = useCallback(
    (data: SidebarData, startedAt: number) => {
      const writer = readWriterRef.current;
      exposureWriterRef.current?.adopt({
        owner: identityOf(data),
        contexts: data.exposureContexts ?? noExposureContexts,
        startedAt,
      });
      capabilityRef.current = data.preciseReadCursor ?? false;
      markUnreadCapabilityRef.current = data.markUnread ?? false;
      sequenceCapabilityRef.current = data.messageSeqUnread ?? false;
      syncWriterEpochs(writer, data);
      noteReadAccess(readAccessRef.current, writer, data);
      if (!capabilityRef.current) writer?.dropPositions();
      if (sessionUserRef.current === null) {
        sessionUserRef.current = identityOf(data);
        writer?.restore(restorableReads(data));
      }
      if (!reconnectedRef.current) return;
      reconnectedRef.current = false;
      writer?.resume();
      answerReconnectWaiters(true);
    },
    [answerReconnectWaiters],
  );

  const load = useCallback(() => {
    if (loadPromiseRef.current) return loadPromiseRef.current;
    dispatch({ type: "reload" });
    const session = sessionRef.current;
    const startedAt = tick();
    const current = () => mountedRef.current && session === sessionRef.current;

    const fail = (err: unknown) => {
      if (current()) {
        const message = err instanceof Error ? err.message : "Não foi possível carregar os dados.";
        dispatch({ type: "error", error: message });
      }
    };
    const loading = fetchSidebarForCurrentToken(
      current,
      (data) => {
        if (!current()) return;
        const { currentUserId, workspaceId } = data;
        const persistedUnread =
          currentUserId && workspaceId ? loadPersistedUnread(currentUserId, workspaceId) : [];
        adoptReadContract(data, startedAt);
        sessionUserRef.current = identityOf(data);
        dispatch(loadedAction(data, persistedUnread, { startedAt, receivedAt: tick() }));
      },
      fail,
    )
      .catch(fail)
      .finally(() => {
        if (loadPromiseRef.current === loading) loadPromiseRef.current = null;
      });
    loadPromiseRef.current = loading;
    return loading;
  }, [tick, adoptReadContract]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
    };
  }, [load]);

  /**
   * Keeps the unread/mention cache in sync with every state change — new
   * message, opening a conversation, a reconciling refetch — so it is never
   * more than one render behind what's on screen. A pure side effect of
   * `state`: it never decides badge values itself, only mirrors them.
   */
  useEffect(() => {
    if (state.status !== "ready" || !state.currentUserId || !state.workspaceId) return;
    const entries: PersistedUnreadEntry[] = [
      ...state.channels.map((c) => ({
        id: c.id,
        type: "channel" as const,
        unreadCount: c.unreadCount ?? 0,
        hasMentionUnread: !!c.hasMentionUnread,
      })),
      ...state.dms.map((d) => ({
        id: d.id,
        type: "dm" as const,
        unreadCount: d.unreadCount ?? 0,
        hasMentionUnread: !!d.hasMentionUnread,
      })),
    ];
    savePersistedUnread(state.currentUserId, state.workspaceId, entries);
  }, [state]);

  /**
   * Refetches the sidebar in place after a membership change (issue #398).
   *
   * Distinct from `load`, which resets to the loading state: that is right for
   * a first mount and wrong here, because blanking a populated sidebar to add
   * one conversation loses the rendered list, the unread counts and the
   * selection for a frame. This replaces the data when it arrives instead.
   *
   * `fetchSidebarData` is the authoritative source and re-derives membership
   * server-side, so the event is only a hint: a signal for a conversation the
   * user cannot actually read adds nothing.
   *
   * Coalescing: a burst (two people added in quick succession, or several
   * sessions of the same user) must not start several overlapping refetches. A
   * request already in flight sets a "do it again when done" flag rather than
   * starting a second one, so no event is lost and at most two run in sequence.
   */
  const refreshInFlight = useRef(false);
  const refreshQueued = useRef(false);
  // #1223: a read cursor event is counting on the refetch already out, so a
  // failure of that one is followed by one more.
  const refreshAwaited = useRef(false);

  const refreshSidebar = useCallback(() => {
    if (refreshInFlight.current) {
      refreshQueued.current = true;
      return;
    }
    refreshInFlight.current = true;
    const run = () => {
      const session = sessionRef.current;
      const startedAt = tick();
      const current = () => mountedRef.current && session === sessionRef.current;
      // A failure leaves the sidebar on screen valid; the next event or
      // navigation retries. Deliberately no error state and no retry loop — a
      // failed hint must not blank a working sidebar.
      const ignore = () => {
        if (refreshAwaited.current) refreshQueued.current = true;
      };
      fetchSidebarForCurrentToken(
        current,
        (data) => {
          if (!current()) return;
          adoptReadContract(data, startedAt);
          // previous is always defined at this call site (refreshSidebar only
          // ever runs once the sidebar is already "ready"), so mergeUnread
          // never consults the persisted cache — never worth a localStorage
          // read here.
          dispatch(loadedAction(data, [], { startedAt, receivedAt: tick() }));
        },
        ignore,
      )
        .catch(ignore)
        .finally(() => {
          refreshAwaited.current = false;
          if (refreshQueued.current && mountedRef.current) {
            refreshQueued.current = false;
            run();
            return;
          }
          refreshInFlight.current = false;
          answerReconnectWaiters(false);
        });
    };
    run();
  }, [tick, adoptReadContract, answerReconnectWaiters]);

  /** The network or the socket is back: ask the server, then resume (#1220). */
  const recoverReads = useCallback(() => {
    reconnectedRef.current = true;
    exposureWriterRef.current?.hold(tick());
    refreshSidebar();
  }, [tick, refreshSidebar]);

  /**
   * Holds a write that came due — a retry's timer, a flush, new reading —
   * between a reconnect and the sidebar payload that answers it (#1220): until
   * then its access, capability and epoch are the ones from before the outage.
   * No answer is a passing failure, so the writer keeps the position, backs off
   * and, when it tries again, asks again here.
   */
  const reconnectConfirmed = useCallback(async () => {
    const answered = new Promise<boolean>((resolve) => reconnectWaitersRef.current.push(resolve));
    if (!refreshInFlight.current) refreshSidebar();
    if (await answered) return;
    throw new ApiRequestError(0, "reconnect_unconfirmed", "read cursor held: no sidebar yet");
  }, [refreshSidebar]);

  // #1082: a row holding what it could not settle — an answer refused, or one
  // taken as a conservative upper bound — is reconciled by one refetch, whose
  // request starts after it and so settles it. Event-driven and coalesced: all
  // the marks up to the latest are covered by the same refetch, and its own
  // answer leaves a new mark only if something new happened while it was out.
  const convergedThrough = useRef(0);
  useEffect(() => {
    if (state.status !== "ready") return;
    let latest = 0;
    for (const row of [...state.channels, ...state.dms]) {
      latest = Math.max(latest, row.reconcileAfter ?? 0);
    }
    if (latest <= convergedThrough.current) return;
    convergedThrough.current = latest;
    refreshSidebar();
  }, [state, refreshSidebar]);

  /**
   * POST …/read for the read cursor writer (#1082), stamped with the tick it
   * was sent at. A position refused as a bad request means the server no
   * longer has the precise cursor — a rollback reached this tab: positions
   * stop at once, nothing is acknowledged or retried, and the sidebar asks the
   * server for its authority instead.
   *
   * `live` says whether the writer that asked is still this session's — not
   * replaced by a login, a logout or an account switch, not disposed by an
   * unmount (CQ-16). It is asked at every point the write is about to go out,
   * after each wait included, so a write held across a session change is
   * dropped instead of sent with the next session's token. It says no for a
   * position the writer dropped meanwhile (#1220). It also says no once
   * the server's sidebar stopped listing the conversation (#1219): whatever was
   * read or queued there, access ended, so nothing more leaves for it.
   *
   * A 404 is the server saying "no access now" — or that the one message is
   * gone, which it does not tell apart — so the sidebar is asked which it was.
   */
  const sendReadCursor = useCallback(
    (
      target: ReadTarget,
      lastReadMessageId: string | undefined,
      options: { keepalive: boolean; unreadEpoch?: number; sequenceOrder?: boolean },
      live: () => boolean,
    ): ReturnType<ReadWriteSender<TimedReadState>> => {
      const session = sessionRef.current;
      const send = () => {
        const startedAt = tick();
        const sendEpoch = markUnreadCapabilityRef.current ? options.unreadEpoch : undefined;
        return markConversationRead(target.kind, target.targetId, lastReadMessageId, {
          keepalive: options.keepalive,
          unreadEpoch: sendEpoch,
          ...(options.sequenceOrder && sequenceCapabilityRef.current
            ? { sequenceOrder: true }
            : {}),
        }).then(
          (state) => state && { ...state, startedAt },
          (error: unknown) => {
            const refused = error instanceof ApiRequestError && error.status === 400;
            const missing = error instanceof ApiRequestError && error.status === 404;
            if (missing && session === sessionRef.current) refreshSidebar();
            if (refused && session === sessionRef.current) {
              if (lastReadMessageId) capabilityRef.current = false;
              if (sendEpoch !== undefined) markUnreadCapabilityRef.current = false;
              if (lastReadMessageId || sendEpoch !== undefined) refreshSidebar();
            }
            throw error;
          },
        );
      };
      // A position read under one identity is never sent under another: while
      // a rotated token is unconfirmed, the write waits, and it is dropped if
      // the token turns out to be someone else's.
      // A check that settled for one token is asked again on the way out: a
      // rotation may have started another one before this continuation ran.
      const confirmed = (): ReturnType<typeof send> => {
        if (!live()) return Promise.reject(new Error("read cursor dropped: no longer allowed"));
        const check = identityCheckRef.current;
        if (!check) return reconnectedRef.current ? reconnectConfirmed().then(confirmed) : send();
        return check.then((same) => {
          if (!same) throw new Error("read cursor dropped: the session changed");
          return confirmed();
        });
      };
      // The client never replays a cursor after a 401 (CQ-17): the refresh may
      // have installed another user's token. It is asked again here, once, and
      // through `confirmed` — so it goes out only while this writer lives and
      // only under a token the server confirmed is still this session's user.
      return confirmed().catch((error: unknown) => {
        if (!(error instanceof ApiRequestError && error.status === 401)) throw error;
        return confirmed();
      });
    },
    [tick, refreshSidebar, reconnectConfirmed],
  );

  /**
   * POST …/exposures for the exposure writer (#1364), under the same rule as a
   * read position: never while a rotated token is unconfirmed, and never once
   * the writer that asked is not this session's.
   */
  const sendExposures = useCallback(
    async ({ target, context, messageIds, keepalive }: ExposureBatch, live: () => boolean) => {
      while (identityCheckRef.current) await identityCheckRef.current;
      if (!live()) throw new Error("exposure dropped: the session changed");
      await recordExposures(target.kind, target.targetId, context, messageIds, { keepalive });
    },
    [],
  );

  // #1082: the one writer of read cursors for this session. It outlives every
  // timeline that feeds it, so a conversation left mid-debounce still gets its
  // write, under its own target; and it lives exactly as long as the session —
  // the auth session itself, not the sidebar that last loaded — so a token
  // installed or removed drops everything pending at that very moment, before
  // any timer of the old session can fire. The read state goes with it: what
  // the sidebar showed belonged to the previous identity, so it is dropped and
  // loaded again for the new one. A refresh rotation keeps the writer, what it
  // has pending, and the read state — once the server confirms the rotated
  // token is still this session's user. Until then writes wait; a token of
  // another user, or no answer, is a session change like any other.
  const readWriterRef = useRef<ReadCursorWriter | null>(null);
  // #1364: and, beside it and as long-lived, the one writer of exposures.
  const exposureWriterRef = useRef<ExposureWriter | null>(null);
  const [exposureContexts, setExposureContexts] = useState(noExposureContexts);
  useEffect(() => {
    const start = () => {
      readWriterRef.current?.dispose();
      const writer: ReadCursorWriter = createReadCursorWriter(
        (target, lastReadMessageId, options, current) =>
          sendReadCursor(
            target,
            lastReadMessageId,
            options,
            () =>
              current() &&
              readWriterRef.current === writer &&
              readAccessRef.current.get(readTargetKey(target)) !== false,
          ),
        (target, outcome) => {
          if (readWriterRef.current !== writer) return;
          dispatch({ type: "read_confirmed", target, outcome, receivedAt: tick() });
        },
        {
          acceptsPositions: () => capabilityRef.current,
          backoffAfter: readBackoffAfter,
          transientBackoffAfter: transientReadBackoffAfter,
          // Until the server says whose session this is, what the previous
          // page left is not this one's to replace.
          onPendingChange: (pending) => {
            const owner = sessionUserRef.current;
            if (owner !== null) savePendingReads(owner, pending);
          },
        },
      );
      readWriterRef.current = writer;
      exposureWriterRef.current?.dispose();
      const exposures: ExposureWriter = createExposureWriter({
        send: (batch) => sendExposures(batch, () => exposureWriterRef.current === exposures),
        onContexts: setExposureContexts,
        requestSidebar: refreshSidebar,
      });
      exposureWriterRef.current = exposures;
    };
    start();
    const changeSession = () => {
      sessionRef.current += 1;
      clearPendingReads();
      clearPendingExposures();
      setExposureContexts(noExposureContexts);
      capabilityRef.current = false;
      markUnreadCapabilityRef.current = false;
      sequenceCapabilityRef.current = false;
      readAccessRef.current.clear();
      sessionUserRef.current = null;
      identityCheckRef.current = null;
      setConfirmingIdentity(false);
      loadPromiseRef.current = null;
      start();
      dispatch({ type: "reload" });
      if (isAuthenticated()) void load();
    };
    const confirmIdentity = () => {
      const expected = sessionUserRef.current;
      // Nothing was loaded for anyone yet: the load in flight asks again for the
      // new token (fetchSidebarForCurrentToken), and only its answer loads.
      if (expected === null) return;
      // A check already out asks again for this token too, and answers for it.
      if (identityCheckRef.current) return;
      const session = sessionRef.current;
      const current = () => mountedRef.current && session === sessionRef.current;
      // Settled in the callback that checked the generation, not in a later
      // continuation: a rotation landing in between must find no check out, or
      // it would take this one — answered for the previous token — as its own.
      const settle = (same: boolean) => {
        if (identityCheckRef.current === check) {
          identityCheckRef.current = null;
          setConfirmingIdentity(false);
        }
        if (!current()) return false;
        if (!same) changeSession();
        return same;
      };
      const check: Promise<boolean> = fetchSidebarForCurrentToken(
        current,
        (data) => settle(identityOf(data) === expected),
        () => settle(false),
      );
      identityCheckRef.current = check;
      setConfirmingIdentity(true);
    };
    const unsubscribe = onAuthChange((change) => {
      if (change === "refresh") confirmIdentity();
      else changeSession();
    });
    return () => {
      unsubscribe();
      readWriterRef.current?.dispose();
      readWriterRef.current = null;
      exposureWriterRef.current?.dispose();
      exposureWriterRef.current = null;
    };
  }, [load, sendReadCursor, sendExposures, refreshSidebar, tick]);

  // #1223: a read point an event confirmed ahead of its count. The writer learns
  // it here, in the commit in which the open timeline does, and not on arrival:
  // a timeline that has not yet heard of a newer epoch may still report reading,
  // and that must go out under the epoch it was read in, for the server to refuse.
  //
  // The count is the server's to give. The legacy event sent just before this
  // one has usually started the refetch that brings it; that one is not repeated
  // unless its answer turns out to be from before the event (see judge, in
  // sidebarReadState).
  const cursorsAsked = useRef(0);
  useLayoutEffect(() => {
    if (state.status !== "ready") return;
    let latest = 0;
    const confirm = (kind: ReadTarget["kind"], rows: readonly ReadRow[]) => {
      for (const { id, confirmed, confirmedAt = 0 } of rows) {
        if (!confirmed) continue;
        latest = Math.max(latest, confirmedAt);
        readWriterRef.current?.syncEpoch(
          { kind, targetId: id },
          readEpochOf(confirmed),
          confirmed.readThrough,
        );
      }
    };
    confirm("channel", state.channels);
    confirm("dm", state.dms);
    if (latest <= cursorsAsked.current) return;
    cursorsAsked.current = latest;
    if (refreshInFlight.current) refreshAwaited.current = true;
    else refreshSidebar();
  }, [state, refreshSidebar]);

  const realtimeTargets: WSSubscriptionTarget[] =
    state.status === "ready"
      ? [
          ...state.channels.map(({ id }) => ({ kind: "channel" as const, targetId: id })),
          ...state.dms.map(({ id }) => ({ kind: "dm" as const, targetId: id })),
        ]
      : [];
  const primaryTarget = realtimeTargets[0];

  useChatWebSocket({
    kind: primaryTarget?.kind ?? "channel",
    targetId: primaryTarget?.targetId ?? "",
    additionalTargets: realtimeTargets.slice(1),
    // A conversation the user was just added to. They are not subscribed to it,
    // so this is the only way they hear about it before a reload.
    onConversationAvailable: refreshSidebar,
    // Read in another tab or on another device: the badge follows the server's
    // read state, and this device stops showing notifications for it.
    onConversationRead: (event) => {
      refreshSidebar();
      void withdrawConversationNotifications(event.target_type, event.target_id);
    },
    // Marked unread on another tab or device (#1316): refetch the sidebar
    // without withdrawing notifications or triggering push/sound alerts.
    onConversationUnread: () => {
      refreshSidebar();
    },
    // Where the reader is now, after a read or a mark-as-unread in any of their
    // sessions, this one included (#1223). While a rotated token is unconfirmed
    // the state on screen may be somebody else's: nothing is applied to it, and
    // the refetch brings what the event said.
    onReadCursorUpdated: (event) => {
      if (identityPending()) refreshSidebar();
      else dispatch({ type: "cursor_updated", event, at: tick() });
    },
    // #947 fires this only after subscriptions are ready, including reconnect
    // and recovery on the existing shared socket. Missed hints need a fresh read.
    onSubscribed: () => {
      invalidateOpenConversationDetails();
      recoverReads();
    },
    onSubscriptionError: (event) => {
      if (event.code !== "room_access_denied") return;
      invalidateOpenConversationDetails();
      refreshSidebar();
    },
    // A conversation was renamed somewhere else (issue #527). The event names
    // the target and nothing else, so the only correct response is the same
    // coalescing refetch membership changes use: the server re-derives what this
    // user may see, and the row keeps its identity, its pin, its mute state and
    // its unread badge because the reducer replaces items by id.
    onConversationUpdated: (event) => {
      invalidateConversationDetails(event);
      refreshSidebar();
    },
    // A system message landed (a rename, someone leaving). The sidebar shows no
    // message content, but a departure changes what this user may see, so the
    // same refetch settles it — and it is coalesced, so a burst costs one.
    // It is also the only signal of a removal, and one of the two of an addition
    // (issue #469), so the open panel and the header's count (issue #1394) read
    // the conversation again.
    onConversationEvent: (event) => {
      invalidateConversationDetails(event);
      refreshSidebar();
    },
    onMessageCreated: (event: WSMessageCreatedEvent) => {
      // State ingestion, once per message and before anything derives from it
      // (issue #750). `false` is a redelivery: this client already took the
      // message in, so it must neither count again nor be offered for
      // presentation. The ledger is bounded and session-scoped — it replaced an
      // unbounded Set held here, which grew for the life of the tab. See
      // realtimeMessageLedger for why bounding it is safe against the server's
      // own delivery contract.
      if (!admitRealtimeMessage(event.message_id)) return;
      // A file joins the conversation's list when its message is sent, so an
      // open panel reads it again; without a payload there is no telling.
      if (!event.payload || event.payload.attachments) invalidateConversationDetails(event);
      // The message's own created_at, assigned when the row was written — not
      // the envelope's created_at (when the event was published), not the moment
      // it arrived here, and never a browser clock. It is absent on route-only
      // events, which carry no payload: those say "something happened" without
      // saying when, so the sidebar asks the server instead of guessing. The
      // refetch is the same coalescing one membership changes use, so a burst of
      // such events costs one refetch, not one per event.
      const messageCreatedAt = event.payload?.created_at;
      if (!messageCreatedAt) {
        refreshSidebar();
        return;
      }
      const row = conversationRowFor(event, state);
      // The mention half of the classification the presentation layer also
      // reads, and the only part of it the sidebar needs: it decides the unread
      // badge's dot. Authoritative — the server's own mention codec decided
      // this, not a reading of the body here.
      const isMentioned =
        state.status === "ready" &&
        isNamedRecipient(event.payload?.notification_policy, state.currentUserId);
      presentIncomingMessage(event, state, openedTarget, row, {
        showInApp: setInAppAlert,
        navigate: (path) => {
          navigate(path);
          refreshSidebar();
        },
      });
      dispatch({
        type: "message_created",
        target: { kind: event.target_type, targetId: event.target_id },
        senderId: event.payload?.sender_id ?? "",
        messageId: event.message_id,
        messageCreatedAt,
        messageSeq: parseMessageSeq(event.payload?.message_seq),
        isMentioned,
        at: tick(),
      });
    },
  });

  const setPinned = useCallback(
    async (target: WSSubscriptionTarget, pinned: boolean) => {
      if (state.status !== "ready") return;
      const items = target.kind === "channel" ? state.channels : state.dms;
      const previous = items.find((item) => item.id === target.targetId)?.pinnedAt ?? null;
      const optimistic = pinned ? "0001-01-01T00:00:00Z" : null;
      dispatch({ type: "pin_changed", target, pinnedAt: optimistic });
      try {
        await setSidebarConversationPinned(target.kind, target.targetId, pinned);
        refreshSidebar();
      } catch (error) {
        dispatch({ type: "pin_changed", target, pinnedAt: previous });
        throw error;
      }
    },
    [refreshSidebar, state],
  );

  /**
   * The open timeline's read progress (#1082): the cursor it reached.
   *
   * The cursor goes to the writer, which coalesces a reading session into a
   * handful of writes; the count moves when the server answers them, never on
   * the cursor alone — the browser cannot prove which messages a count
   * included (see sidebarReadState). Opening a
   * conversation reports nothing by itself — only rows actually seen move the
   * cursor, so a conversation opened and left keeps every unread it had.
   *
   * Against a server without the precise cursor (one an open tab can meet
   * during a rollback) nothing is persisted progressively: that server would
   * read any write as "everything is read until now". There are no
   * automatic read writes. Only an explicit manual mark-all is safe when the
   * loaded timeline may contain gaps.
   */
  const reportReadProgress = useCallback((target: ReadTarget, progress: ReadProgress) => {
    dispatch({ type: "read_progress", target, progress });
    // Rows of a conversation whose access ended may still be on screen (#1219).
    const listed = readAccessRef.current.get(readTargetKey(target)) !== false;
    if (capabilityRef.current && listed) {
      readWriterRef.current?.advance(target, progress.readThrough);
    }
  }, []);

  /** Messages individually exposed (#1364). Moves no cursor and changes no count. */
  const reportExposure = useCallback<ExposureWriter["add"]>(
    (target, context, messageIds) =>
      exposureWriterRef.current?.add(target, context, messageIds) ?? [],
    [],
  );

  // A cursor read moments before the tab is hidden or closed must not wait out
  // the debounce: the page may never run another timer. A page restored from
  // the back/forward cache has been frozen for an unknown time, so it asks the
  // server again rather than trusting what it showed. A network that comes back
  // may find the socket still open, and so no reconnect to say it: `online` does.
  useEffect(() => {
    const onPageHide = () => {
      readWriterRef.current?.flushOnUnload();
      exposureWriterRef.current?.flush();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      exposureWriterRef.current?.hold(tick());
      refreshSidebar();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "hidden") return;
      readWriterRef.current?.flush();
      exposureWriterRef.current?.flush();
    };
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("online", recoverReads);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("online", recoverReads);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [tick, refreshSidebar, recoverReads]);

  /**
   * Marks a conversation read without opening it (issue #527).
   *
   * The explicit "everything here is read": the row clears at once, and the
   * server resolves "everything" to the newest message it holds — the client
   * names no position, so nothing that arrives afterwards is consumed. It goes
   * through the same writer as the cursor, so it never races a read write for
   * the same conversation. Nothing here navigates, changes the selection or
   * touches the composer, and a failed write is reconciled by the next refetch
   * rather than surfaced.
   */
  const markRead = useCallback(
    (target: WSSubscriptionTarget) => {
      dispatch({ type: "marked_all_read", target, at: tick() });
      readWriterRef.current?.markAll(target);
    },
    [tick],
  );

  /**
   * Rewinds the read cursor to just before `messageId` (issue #1316). Cancels
   * pending debounced reads before sending so an auto-read cannot race ahead.
   */
  const markUnreadFromMessage = useCallback(
    async (target: ReadTarget, messageId: string): Promise<void> => {
      const session = sessionRef.current;
      readWriterRef.current?.cancelPending(target);
      const startedAt = tick();
      const updated = await markConversationUnread(target.kind, target.targetId, messageId);
      if (!mountedRef.current || session !== sessionRef.current || !updated) return;
      readWriterRef.current?.syncEpoch(target, updated.unreadEpoch ?? 0, updated.readThrough);
      dispatch({
        type: "unread_confirmed",
        target,
        state: updated,
        provenance: { startedAt, receivedAt: tick() },
      });
    },
    [tick],
  );

  /**
   * Renames a channel and converges every surface that renders its name.
   *
   * No optimistic write: unlike a pin — a private preference this user owns —
   * a rename is a workspace-wide change the server may refuse, and showing a
   * name that was never persisted is exactly the divergence issue #527 forbids.
   * The refetch after a confirmed 200 is what updates the sidebar, the open
   * conversation's header and the outlet context, from the one canonical
   * source. The error is re-thrown so the dialog can stay open and actionable.
   */
  const renameChannel = useCallback(
    async (channelId: string, displayName: string) => {
      await renameChannelRequest(channelId, displayName);
      refreshSidebar();
    },
    [refreshSidebar],
  );

  /**
   * Conversations with a notification-preference write in flight, keyed
   * `kind:targetId`.
   *
   * One set for every writer of this preference, not one per entry point. The
   * sidebar's mute shortcut and the settings page's select change the same row
   * through two different endpoints (issue #136), and two independent guards
   * would each police only their own surface — leaving the one interleaving that
   * matters, a click in each, completely unguarded.
   *
   * A ref rather than state: nothing renders from it, and it has to be read and
   * written synchronously inside one call — a state update would land a render
   * later, which is exactly the window two clicks slip through.
   */
  const preferenceInFlight = useRef<Set<string>>(new Set());

  /**
   * Writes one conversation's notification preference, optimistically and with
   * at most one write per conversation in flight.
   *
   * The one coordination primitive both public setters below go through
   * (issue #136), because both change the same row and the property has to hold
   * across them rather than within each:
   *
   *  - optimistic first, because this is a private preference the server either
   *    accepts or refuses outright, so showing it immediately and rolling back
   *    on failure is honest;
   *  - the refetch after a confirmed write reconciles with what was actually
   *    persisted, which is what makes the server — not the click — the last
   *    word. That matters most for the mute shortcut, whose restored level this
   *    client never predicted;
   *  - a second call for a conversation already being written is dropped, not
   *    queued: the endpoints behind this have no ordering guarantee in flight,
   *    and the refetch that follows the first one converges the row anyway;
   *  - the key is the target, so different conversations are independent and
   *    never wait on each other, and the entry is released in `finally` even
   *    when the error is re-thrown for the caller to render.
   *
   * `rollback` is the caller's, because only the caller knows which fields its
   * optimistic change touched — reverting a field the write never claimed would
   * undo something somebody else wrote.
   */
  const writePreference = useCallback(
    async (
      target: WSSubscriptionTarget,
      optimistic: ConversationPreferenceChange,
      rollback: ConversationPreferenceChange,
      request: () => Promise<void>,
    ) => {
      const key = `${target.kind}:${target.targetId}`;
      if (preferenceInFlight.current.has(key)) return;
      preferenceInFlight.current.add(key);
      dispatch({ type: "preference_changed", target, change: optimistic });
      try {
        await request();
        refreshSidebar();
      } catch (error) {
        dispatch({ type: "preference_changed", target, change: rollback });
        throw error;
      } finally {
        preferenceInFlight.current.delete(key);
      }
    },
    [refreshSidebar],
  );

  /**
   * Silences or restores one conversation for this user only (issue #527).
   *
   * The sidebar's quick shortcut, and it touches `muted` only — on the wire and
   * in the optimistic state alike. That is the invariant of issue #136: the
   * level the user chose in their profile is not this action's to change, so
   * silencing a conversation and turning it back on returns them to the level
   * they had, and the row shows it immediately rather than after a round trip.
   */
  const setMuted = useCallback(
    async (target: WSSubscriptionTarget, muted: boolean) => {
      if (state.status !== "ready") return;
      const items = target.kind === "channel" ? state.channels : state.dms;
      const previous = Boolean(items.find((item) => item.id === target.targetId)?.muted);
      await writePreference(target, { muted }, { muted: previous }, () =>
        setConversationMuted(target.kind, target.targetId, muted),
      );
    },
    [state, writePreference],
  );

  /**
   * Sets the whole notification preference of one conversation (issue #136).
   *
   * The settings page's control, against the canonical endpoint. It shares
   * `writePreference` with the mute shortcut above, so the two cannot be used
   * out of order against the same conversation even while both surfaces are
   * mounted together on /profile.
   *
   * The optimistic change states both dimensions, because this mode decides
   * both: `muted` names the third mode and the other two are levels that also
   * lift a mute. Choosing what to hear is choosing to hear something, which is
   * what the server does too.
   *
   * The `muted` mode is the exception, and deliberately: it leaves the level
   * alone, exactly like the shortcut, so the profile select and the row menu
   * agree about what silencing costs.
   */
  const setNotificationMode = useCallback(
    async (target: WSSubscriptionTarget, mode: ConversationNotificationMode) => {
      if (state.status !== "ready") return;
      const items = target.kind === "channel" ? state.channels : state.dms;
      const current = items.find((item) => item.id === target.targetId);
      const previous: ConversationPreferenceChange = {
        muted: Boolean(current?.muted),
        notificationLevel: current?.notificationLevel ?? "all",
      };
      const optimistic: ConversationPreferenceChange =
        mode === "muted"
          ? { muted: true }
          : { muted: false, notificationLevel: mode as ConversationNotificationLevel };
      await writePreference(target, optimistic, previous, () =>
        setConversationNotificationMode(target.kind, target.targetId, mode),
      );
    },
    [state, writePreference],
  );

  /**
   * Renames a group. Same no-optimism rule the channel rename follows: a name
   * the server never accepted must not appear, so the refetch after a confirmed
   * 200 is what updates every surface.
   */
  const renameGroup = useCallback(
    async (conversationId: string, title: string) => {
      await renameGroupRequest(conversationId, title);
      refreshSidebar();
    },
    [refreshSidebar],
  );

  /**
   * Sets or clears a group's identity (issue #1026), under the rename's rule:
   * no optimism, the refetch after the server confirmed it is what changes
   * every surface — and the same refetch the realtime signal triggers for
   * everyone else in the group.
   */
  const setGroupAvatar = useCallback(
    async (conversationId: string, emoji: string | undefined) => {
      await setGroupAvatarEmoji(conversationId, emoji);
      refreshSidebar();
    },
    [refreshSidebar],
  );

  /**
   * Removes this user from a channel or group and drops it from the sidebar.
   *
   * The refetch is the removal: membership is the server's to decide, so the row
   * disappears because the canonical list stopped returning it, never because
   * the client deleted it locally. That also unsubscribes it from realtime —
   * the socket's target list is derived from the same state — without touching
   * the connection itself.
   *
   * Leaving the conversation you are *reading* additionally has to move you off
   * it. Staying would leave the route pointing at something this user can no
   * longer see: the message area would keep asking for its history, the details
   * panel would keep polling, and the composer would still be aimed at it. The
   * navigation happens only after the request resolved — never optimistically —
   * so a refusal leaves the reader exactly where they were.
   *
   * The fallback is the chat's own base route, which is the neutral state this
   * product already renders when nothing is selected. There is no "next
   * conversation" convention in this sidebar to follow, and inventing one here
   * would be a product decision disguised as error handling.
   */
  const leaveConversation = useCallback(
    async (target: WSSubscriptionTarget) => {
      const wasReading = openedTargetKind === target.kind && openedTargetId === target.targetId;
      await leaveConversationRequest(target.kind, target.targetId);
      refreshSidebar();
      if (wasReading) navigate("/chat");
    },
    [refreshSidebar, navigate, openedTargetKind, openedTargetId],
  );

  return {
    state,
    retry: load,
    setPinned,
    markRead,
    markUnreadFromMessage,
    reportReadProgress,
    exposureContexts,
    reportExposure,
    renameChannel,
    renameGroup,
    setGroupAvatar,
    setMuted,
    setNotificationMode,
    leaveConversation,
    inAppAlert,
    dismissInAppAlert,
    identityPending,
    confirmingIdentity,
  };
}
