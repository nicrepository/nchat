/**
 * meetingRealtime — every view of a meeting converges to what the server
 * committed, without F5 (issue #1056).
 *
 * The server never sends meeting state over the socket. `meeting.updated` names
 * a meeting and nothing else, and this store answers it by re-reading the
 * meeting through GET /api/chat/meetings/{id}, which re-authorizes for this
 * reader. The read is therefore the only source of what is shown, and every
 * signal below is just a reason to perform it:
 *
 *   - meeting.updated for a tracked meeting;
 *   - `subscribed` or conversation.sync_required (#947) for the conversation a
 *     tracked meeting belongs to: the subscription is new or a delivery was
 *     withheld, so a hint may have been missed;
 *   - the shared socket reopening (reconnect, account switch);
 *   - the page becoming visible again, and a slow periodic pass while it is.
 *     These bound how long a hint lost on the bus (Valkey pub/sub is
 *     fire-and-forget) can leave a reader stale.
 *
 * Coalescing makes every signal idempotent: one read in flight per meeting,
 * and a signal arriving during it schedules exactly one more read after it, so
 * a burst, a duplicate or a reordered hint costs at most one extra request and
 * a change committed during a read is never lost. A version never regresses.
 *
 * No socket of its own: it joins the tab's shared connection (issue #449) and
 * declares the meetings' conversations as subscription interest there, as one
 * more owner beside the timeline and the sidebar.
 *
 * A meeting nobody shows any more keeps its last confirmed view for a while
 * (issue #1057): a card scrolled out of the virtualized timeline and back
 * renders at once and revalidates, instead of flashing back to loading. That
 * memory is bounded and belongs to the session that read it.
 */

import { ApiRequestError } from "../lib/api";
import { getSessionGeneration, onAuthChange } from "../lib/authSession";
import {
  acquireChatSocket,
  chatSubscriptionKey,
  computeBackoffDelay,
  releaseConsumerSubscriptions,
  setConsumerSubscriptions,
  type ChatSocketHandle,
  type ChatSubscriptionTarget,
} from "../chat/chatSocket";
import { getMeeting } from "./meetingApi";
import type { MeetingSnapshot } from "./meetingTypes";

/**
 * - loading: nothing confirmed yet for this reader.
 * - ready: `meeting` is the last committed state read.
 * - unavailable: the server answered 404/403 — removed participant, revoked
 *   access or a meeting that never existed. Indistinguishable on purpose.
 * - error: the last read failed; `meeting` keeps the last confirmed state.
 */
export type MeetingViewState = "loading" | "ready" | "unavailable" | "error";

export interface MeetingView {
  readonly state: MeetingViewState;
  readonly meeting: MeetingSnapshot | null;
}

/** Periodic pass while visible: a ceiling on staleness, not a polling loop. */
export const MEETING_REVALIDATE_INTERVAL_MS = 5 * 60_000;
/** The server's Retry-After for the read budget. */
export const MEETING_RATE_LIMIT_RETRY_MS = 60_000;
/** Transient failures retried with backoff before waiting for the next signal. */
export const MEETING_MAX_RETRIES = 5;

/** Released meetings whose last confirmed view is kept for a remount. */
export const MEETING_VIEW_MEMORY_LIMIT = 200;

const CONSUMER_ID = "meeting-realtime";
const LOADING: MeetingView = Object.freeze({ state: "loading", meeting: null });

interface Entry {
  readonly id: string;
  refs: number;
  view: MeetingView;
  conversation: ChatSubscriptionTarget | null;
  readonly listeners: Set<() => void>;
  controller: AbortController | null;
  dirty: boolean;
  attempts: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

const entries = new Map<string, Entry>();
/** Insertion-ordered, so the first key is the one released longest ago. */
const remembered = new Map<string, { view: MeetingView; generation: number }>();
let socket: ChatSocketHandle | null = null;
let hasOpened = false;
let periodicTimer: ReturnType<typeof setInterval> | null = null;
let unsubscribeAuth: (() => void) | null = null;
let sessionGeneration = 0;

function normalizeMeetingId(meetingId: string): string {
  return meetingId.trim().toLowerCase();
}

/** The current view; a stable reference until it changes. */
export function getMeetingView(meetingId: string): MeetingView {
  return entries.get(normalizeMeetingId(meetingId))?.view ?? LOADING;
}

/**
 * Tracks a meeting for as long as the returned function is not called, and
 * calls `listener` whenever its view changes. Shaped for useSyncExternalStore.
 */
export function subscribeMeeting(meetingId: string, listener: () => void): () => void {
  const id = normalizeMeetingId(meetingId);
  if (!id) return () => {};
  const entry = retainEntry(id);
  entry.listeners.add(listener);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.listeners.delete(listener);
    releaseEntry(entry);
  };
}

function retainEntry(id: string): Entry {
  const existing = entries.get(id);
  if (existing) {
    existing.refs += 1;
    return existing;
  }
  const entry: Entry = {
    id,
    refs: 1,
    view: recallView(id),
    conversation: null,
    listeners: new Set(),
    controller: null,
    dirty: false,
    attempts: 0,
    retryTimer: null,
  };
  entries.set(id, entry);
  if (entries.size === 1) startSignals();
  invalidate(entry);
  return entry;
}

function releaseEntry(entry: Entry): void {
  entry.refs -= 1;
  if (entry.refs > 0 || entries.get(entry.id) !== entry) return;
  stopReading(entry);
  entries.delete(entry.id);
  rememberView(entry);
  if (entries.size === 0) {
    stopSignals();
    return;
  }
  declareSubscriptions();
}

/**
 * Keeps what the server last confirmed, never a loading or a failed read with
 * nothing behind it: a remount must not show something this reader was not
 * given.
 */
function rememberView(entry: Entry): void {
  if (!entry.view.meeting && entry.view.state !== "unavailable") return;
  remembered.delete(entry.id);
  remembered.set(entry.id, { view: entry.view, generation: getSessionGeneration() });
  const oldest = remembered.keys().next().value;
  if (remembered.size > MEETING_VIEW_MEMORY_LIMIT && oldest !== undefined)
    remembered.delete(oldest);
}

/** A remembered view read under the session still installed, or loading. */
function recallView(id: string): MeetingView {
  const memory = remembered.get(id);
  remembered.delete(id);
  return memory && memory.generation === getSessionGeneration() ? memory.view : LOADING;
}

function stopReading(entry: Entry): void {
  entry.controller?.abort();
  entry.controller = null;
  entry.dirty = false;
  if (entry.retryTimer !== null) clearTimeout(entry.retryTimer);
  entry.retryTimer = null;
}

// ── Reads ─────────────────────────────────────────────────────────────────────

function invalidate(entry: Entry): void {
  if (entry.controller) {
    entry.dirty = true;
    return;
  }
  read(entry);
}

function read(entry: Entry): void {
  if (entry.retryTimer !== null) clearTimeout(entry.retryTimer);
  entry.retryTimer = null;
  entry.dirty = false;
  const controller = new AbortController();
  const generation = getSessionGeneration();
  entry.controller = controller;
  getMeeting(entry.id, controller.signal).then(
    (meeting) => settle(entry, controller, generation, () => applySnapshot(entry, meeting)),
    (error: unknown) => settle(entry, controller, generation, () => applyFailure(entry, error)),
  );
}

/**
 * Applies a read only if it is still the entry's current one and was made
 * under the session that is still installed: an answer for another identity
 * is never shown.
 */
function settle(
  entry: Entry,
  controller: AbortController,
  generation: number,
  apply: () => void,
): void {
  if (entry.controller !== controller) return;
  entry.controller = null;
  if (generation !== getSessionGeneration()) return;
  apply();
  if (entry.dirty && entries.get(entry.id) === entry) read(entry);
}

function applySnapshot(entry: Entry, meeting: MeetingSnapshot): void {
  entry.attempts = 0;
  const current = entry.view.meeting;
  const next = current && meeting.version < current.version ? current : meeting;
  setView(entry, { state: "ready", meeting: next });
  if (next.conversation && !entry.conversation) {
    entry.conversation = { kind: next.conversation.kind, targetId: next.conversation.id };
    declareSubscriptions();
  }
}

function applyFailure(entry: Entry, error: unknown): void {
  const status = error instanceof ApiRequestError ? error.status : 0;
  if (status === 404 || status === 403) {
    entry.attempts = 0;
    setView(entry, { state: "unavailable", meeting: null });
    return;
  }
  setView(entry, { state: "error", meeting: entry.view.meeting });
  scheduleRetry(entry, status);
}

/**
 * Transient failures retry with the socket's own jittered backoff, a 429 after
 * the server's window. 401 is the session's business, not this store's; and
 * after the retry budget the next signal (visibility, reconnect, hint) reads.
 */
function scheduleRetry(entry: Entry, status: number): void {
  if (status === 401 || entry.attempts >= MEETING_MAX_RETRIES) return;
  const delay = status === 429 ? MEETING_RATE_LIMIT_RETRY_MS : computeBackoffDelay(entry.attempts);
  entry.attempts += 1;
  entry.retryTimer = setTimeout(() => {
    entry.retryTimer = null;
    invalidate(entry);
  }, delay);
}

function setView(entry: Entry, view: MeetingView): void {
  entry.view = view;
  for (const listener of [...entry.listeners]) listener();
}

function invalidateAll(): void {
  for (const entry of entries.values()) invalidate(entry);
}

// ── Signals ───────────────────────────────────────────────────────────────────

function declareSubscriptions(): void {
  const targets = new Map<string, ChatSubscriptionTarget>();
  for (const { conversation } of entries.values()) {
    if (conversation) targets.set(chatSubscriptionKey(conversation), conversation);
  }
  setConsumerSubscriptions(CONSUMER_ID, [...targets.values()]);
}

function handleFrame(frame: Record<string, unknown>): void {
  const type = frame["type"];
  if (type === "meeting.updated") {
    invalidateMeeting(frame["meeting_id"]);
  } else if (type === "subscribed" || type === "conversation.sync_required") {
    invalidateConversation(frame["target_type"], frame["target_id"]);
  }
}

/**
 * Reads a tracked meeting again now (issue #1058): after this tab's own edit or
 * cancellation, or a 412 that says the shown version is stale. Coalesced like
 * every other signal; a meeting nobody shows is not read.
 */
export function refreshMeeting(meetingId: string): void {
  invalidateMeeting(meetingId);
}

function invalidateMeeting(meetingId: unknown): void {
  if (typeof meetingId !== "string") return;
  const entry = entries.get(normalizeMeetingId(meetingId));
  if (entry) invalidate(entry);
}

function invalidateConversation(kind: unknown, targetId: unknown): void {
  if ((kind !== "channel" && kind !== "dm") || typeof targetId !== "string") return;
  const key = chatSubscriptionKey({ kind, targetId });
  for (const entry of entries.values()) {
    if (entry.conversation && chatSubscriptionKey(entry.conversation) === key) invalidate(entry);
  }
}

/**
 * Every open after the first is a reconnect, or the same tab under another
 * identity: subscriptions are declared again and every meeting is re-read.
 */
function handleOpen(): void {
  declareSubscriptions();
  if (hasOpened) invalidateAll();
  hasOpened = true;
}

function handleVisibilityChange(): void {
  if (document.visibilityState === "visible") invalidateAll();
}

function handlePeriodicPass(): void {
  if (document.visibilityState === "visible") invalidateAll();
}

/**
 * Another identity must never see what the previous one read. Views go back to
 * loading, conversations are forgotten, and each meeting is read again.
 */
function handleAuthChange(): void {
  const next = getSessionGeneration();
  if (next === sessionGeneration) return;
  sessionGeneration = next;
  remembered.clear();
  for (const entry of entries.values()) {
    stopReading(entry);
    entry.attempts = 0;
    entry.conversation = null;
    setView(entry, LOADING);
  }
  declareSubscriptions();
  invalidateAll();
}

function startSignals(): void {
  sessionGeneration = getSessionGeneration();
  hasOpened = false;
  unsubscribeAuth = onAuthChange(handleAuthChange);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  periodicTimer = setInterval(handlePeriodicPass, MEETING_REVALIDATE_INTERVAL_MS);
  socket = acquireChatSocket({ onOpen: handleOpen, onMessage: handleFrame });
}

function stopSignals(): void {
  releaseConsumerSubscriptions(CONSUMER_ID);
  socket?.release();
  socket = null;
  unsubscribeAuth?.();
  unsubscribeAuth = null;
  document.removeEventListener("visibilitychange", handleVisibilityChange);
  if (periodicTimer !== null) clearInterval(periodicTimer);
  periodicTimer = null;
}

/** Test-only: forget every tracked meeting and release the shared socket. */
export function _resetMeetingRealtime(): void {
  for (const entry of entries.values()) stopReading(entry);
  entries.clear();
  remembered.clear();
  stopSignals();
}
