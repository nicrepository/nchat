/**
 * Persisting the read cursor without a request per message (issue #1082).
 *
 * Reading produces a stream of ever-later positions — one per row that comes
 * into view — and the server only needs the latest. So, per conversation:
 *
 *  - a short debounce gathers a burst into one write; it is armed by the first
 *    position after a quiet spell and never pushed back by later ones, so a
 *    reader scrolling without pause still gets a write every window;
 *  - at most one write is in flight; whatever arrives meanwhile is held as the
 *    single greatest pending position and sent one window after the write
 *    settles — so however fast the network answers, a reader never causes more
 *    than one write per window plus a round trip, never one per message;
 *  - a position that is not ahead of what is pending, in flight or already
 *    known to the server is dropped, so a duplicate or an older one never
 *    writes.
 *
 * "Mark the whole conversation read" is not a position and is not ordered
 * against one. It means "through whatever the server holds when it resolves
 * the request", which says nothing about a message that arrives while it is in
 * flight — so it is its own flag beside the explicit cursor, and a cursor
 * observed meanwhile is kept and sent after it, measured against the point the
 * server answered with.
 *
 * A write the server refuses for good is not retried: nothing is acknowledged,
 * so the next advance goes out, and the sidebar's next refetch reconciles with
 * the server either way. The server is the last line of monotonicity — this
 * only saves it work.
 *
 * A write that failed for a passing reason — no network, a server error — keeps
 * its position, the greatest pending (#1220). It goes out again by itself a
 * bounded number of times, ever further apart; new reading raises the position
 * but never shortens the wait. Once those are spent it waits for the reader's
 * next trigger or for `resume`, the owner's word that the server is back. A
 * mark-all is not kept: it may have landed, and sent again later it would read
 * messages that arrived since.
 *
 * A write the server refuses for now (rate limited) is different: the position
 * is kept — the greatest pending — and nothing is sent for that conversation
 * until the server's window has passed. Then it goes out once by itself, so a
 * reader who stopped reading still gets it saved. If that retry is refused
 * too, nothing more goes out by itself until a write succeeds: the next read,
 * mark-all or flush sends it, so a server that keeps refusing meets no retry
 * loop, only the reader's own activity.
 *
 * One writer serves one session — one user in one workspace. Its owner
 * disposes it when that identity ends; nothing pending survives into the next
 * session, and a write still in flight finishes without effect.
 *
 * The writer itself only remembers. What a page still owed when it went away
 * is told to the owner as it changes (`onPendingChange`) and taken back with
 * `restore` (#1220); whether any of it may still be sent is the owner's to say.
 *
 * Whether the server takes explicit positions at all can change while a write
 * waits — a rollback reaches an open tab as a refetch. So it is asked when the
 * write is sent, not only when it is queued: a position the server no longer
 * understands is dropped there and never leaves.
 */

import type { ConversationReadState } from "./chatApi";
import { inSameOrder, type TimelinePosition } from "./messages/messageOrder";
import { isBehind, isReadThrough, readEpochOf, type ReadPosition } from "./readCursor";

export interface ReadTarget {
  kind: "channel" | "dm";
  targetId: string;
}

/** Short enough to feel immediate in the sidebar, long enough to absorb a scroll. */
export const READ_CURSOR_DEBOUNCE_MS = 400;

/** How many times a transient failure is retried with nobody asking (#1220). */
export const READ_TRANSIENT_RETRIES = 5;

export type ReadWriteSender<S extends ConversationReadState = ConversationReadState> = (
  target: ReadTarget,
  lastReadMessageId: string | undefined,
  options: { keepalive: boolean; unreadEpoch?: number; sequenceOrder?: boolean },
  /** Whether this write still stands; for a sender that waits before sending. */
  current: () => boolean,
) => Promise<S | undefined>;

/**
 * How one write ended, as the owner needs to know it. `state` is the server's
 * read state after the write — absent when the write failed, when the server
 * predates that answer, or when the answer is older than one already
 * acknowledged and so carries nothing new.
 */
export interface ReadWriteOutcome<S extends ConversationReadState = ConversationReadState> {
  request: ReadPosition | "all";
  ok: boolean;
  state?: S;
}

export interface ReadCursorWriterOptions {
  debounceMs?: number;
  /** Whether the server takes explicit positions right now; asked at send time. */
  acceptsPositions?: () => boolean;
  /**
   * How long (ms) the server asked to wait after a failed write, when the
   * failure is a "not now" — a rate limit — rather than a refusal. Undefined
   * for every other failure.
   */
  backoffAfter?: (error: unknown) => number | undefined;
  /**
   * How long (ms) to wait before sending a position again, when the failure is
   * a passing one; `failures` counts those before it since the last success.
   * Undefined for a failure that would only repeat itself.
   */
  transientBackoffAfter?: (error: unknown, failures: number) => number | undefined;
  /** Everything a later page would need to carry on, each time it changes. */
  onPendingChange?: (pending: PendingRead[]) => void;
}

/** What one conversation still owes the server, or must wait for (#1220). */
export interface PendingRead {
  target: ReadTarget;
  /** The greatest position not known to be saved; null when only a backoff stands. */
  position: ReadPosition | null;
  epoch: number;
  blockedUntil: number;
  retryAt: number;
  failures: number;
  retried: boolean;
}

interface Entry {
  target: ReadTarget;
  /** The greatest explicit position waiting to be sent. */
  pending: ReadPosition | null;
  /**
   * The greatest position the server is not known to hold: what is pending, or
   * on the wire. Null again once it is saved, refused for good or dropped.
   */
  unsaved: ReadPosition | null;
  /** A mark-all waiting to be sent. */
  markAllPending: boolean;
  /** The request on the wire: a position, "all", or nothing. */
  inFlight: ReadPosition | "all" | null;
  /**
   * The furthest point the server is known to hold. It only moves forward,
   * whichever request's answer brought it — a normal write's or one sent as
   * the page went away — so a late answer from an older request is ignored.
   */
  acknowledged: TimelinePosition | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** Until when (epoch ms) the server asked for no more writes here. */
  blockedUntil: number;
  /** Until when (epoch ms) a transient failure holds this entry back. */
  retryAt: number;
  /** Transient failures since the last success or reconnect. */
  failures: number;
  /** Moves when pending work is dropped, so a late failure cannot requeue it. */
  revision: number;
  /** The same for positions alone, which can be dropped beside a mark-all. */
  positionRevision: number;
  /** The manual mark-as-unread epoch this entry writes under (issue #1316). */
  epoch: number;
  /** A failed write is pending, and waits for the next trigger or `resume`. */
  held: boolean;
  /** The automatic retry after a refusal is spent until a write succeeds. */
  retried: boolean;
}

export interface ReadCursorWriter {
  /** A position the reader was observed to read through. */
  advance: (target: ReadTarget, position: ReadPosition) => void;
  /** Everything the server holds in this conversation, as of the request. */
  markAll: (target: ReadTarget) => void;
  /** Drops any queued timer or pending write for target (issue #1316). */
  cancelPending: (target: ReadTarget) => void;
  /**
   * Takes in a read point the server confirmed, here or on another device. A
   * newer epoch — a manual mark-as-unread (issue #1316) — cancels every pending
   * write of the older ones. Within the epoch, a later point drops the
   * positions it covers (#1223); it never causes a write.
   */
  syncEpoch: (
    target: ReadTarget,
    unreadEpoch: number,
    readThrough: TimelinePosition | null,
  ) => void;
  /** The server stopped taking positions: forgets every one still waiting. */
  dropPositions: () => void;
  /**
   * The server is reachable again (#1220): positions that ran out of retries
   * go out once more, still no sooner than their backoff allows. Calling it
   * twice sends nothing twice. A refused mark-all is left to the reader.
   */
  resume: () => void;
  /**
   * Takes back what an earlier page left (#1220), each position to be sent once
   * its backoff passes. One of another epoch than the entry's is ignored.
   */
  restore: (saved: readonly PendingRead[]) => void;
  /**
   * Sends every debounced write now, as keepalive, still one in flight per
   * conversation — for a tab going to the background, which may never return.
   */
  flush: () => void;
  /**
   * The page is being hidden away (pagehide): send every pending write now, as
   * keepalive, even beside a write already in flight — the one exception to
   * "one in flight", safe because the server never moves a cursor backwards
   * whatever order the two arrive in. Their answers are acknowledged like any
   * other, so if the page lives on (back/forward cache) nothing older than what
   * they brought is ever taken. The writer stays usable. A conversation still
   * inside a backoff is skipped, and keeps what it has for after it.
   */
  flushOnUnload: () => void;
  /** Ends the session: timers cancelled, pending dropped, late answers ignored. */
  dispose: () => void;
}

export function readTargetKey(target: ReadTarget): string {
  return `${target.kind}:${target.targetId}`;
}

/** The inverse of readTargetKey; undefined for anything it did not produce. */
export function readTargetFromKey(key: string): ReadTarget | undefined {
  const separator = key.indexOf(":");
  const kind = key.slice(0, separator);
  const targetId = key.slice(separator + 1);
  if ((kind !== "channel" && kind !== "dm") || !targetId) return undefined;
  return { kind, targetId };
}

/**
 * Whether `candidate` is beyond every known point ("all" is not one).
 *
 * ponytail: one slot, two orders. While a position in (created_at, id) order —
 * restored from before the server changed order (#1221) — waits here, one by
 * message_seq is compared with it by (created_at, id), and the earlier of the
 * two is not sent. What it covered stays unread until read again; nothing is
 * hidden. A slot per order if that is ever seen.
 */
function isAhead(candidate: ReadPosition, ...known: (TimelinePosition | "all" | null)[]) {
  return known.every(
    (point) => point === null || point === "all" || !isReadThrough(point, candidate),
  );
}

function newEntry(target: ReadTarget): Entry {
  return {
    target,
    pending: null,
    unsaved: null,
    markAllPending: false,
    inFlight: null,
    acknowledged: null,
    timer: null,
    blockedUntil: 0,
    retryAt: 0,
    failures: 0,
    revision: 0,
    positionRevision: 0,
    epoch: 0,
    held: false,
    retried: false,
  };
}

/** Drops the entry's positions for good, on the wire included; not a mark-all. */
function discardPositions(entry: Entry) {
  entry.pending = null;
  entry.unsaved = null;
  entry.positionRevision += 1;
}

/** Drops everything this entry has waiting, for good. */
function discard(entry: Entry) {
  if (entry.timer !== null) clearTimeout(entry.timer);
  entry.timer = null;
  discardPositions(entry);
  entry.markAllPending = false;
  entry.held = false;
  entry.revision += 1;
}

/** How much longer (ms) this entry may send nothing; not positive when free. */
function backoffLeft(entry: Entry): number {
  return Math.max(entry.blockedUntil, entry.retryAt) - Date.now();
}

/** Forgets the positions `point` covers: they are not worth a request. */
function dropCovered(entry: Entry, point: TimelinePosition) {
  if (entry.pending && !isAhead(entry.pending, point)) entry.pending = null;
  if (entry.unsaved && !isAhead(entry.unsaved, point)) entry.unsaved = null;
}

/** What a later page would need of this entry. */
function toPendingRead(entry: Entry): PendingRead {
  const { target, unsaved, epoch, blockedUntil, retryAt, failures, retried } = entry;
  return { target, position: unsaved, epoch, blockedUntil, retryAt, failures, retried };
}

/**
 * The next request this entry owes the server, taken off its queue. A position
 * the server no longer takes is dropped rather than sent.
 */
function takeNext(entry: Entry, acceptsPositions: () => boolean): ReadPosition | "all" | null {
  if (entry.markAllPending) {
    entry.markAllPending = false;
    return "all";
  }
  const next = entry.pending;
  entry.pending = null;
  if (next && acceptsPositions()) return next;
  if (next) entry.unsaved = null;
  return null;
}

export function createReadCursorWriter<S extends ConversationReadState = ConversationReadState>(
  send: ReadWriteSender<S>,
  /** Every write's ending, failures included, while the session lasts. */
  onSettled: (target: ReadTarget, outcome: ReadWriteOutcome<S>) => void,
  {
    debounceMs = READ_CURSOR_DEBOUNCE_MS,
    acceptsPositions = () => true,
    backoffAfter = () => undefined,
    transientBackoffAfter = () => undefined,
    onPendingChange = () => {},
  }: ReadCursorWriterOptions = {},
): ReadCursorWriter {
  const entries = new Map<string, Entry>();
  let disposed = false;

  /** Tells the owner what is still owed. A disposed writer has no say. */
  const changed = () => {
    if (disposed) return;
    const owed = [...entries.values()].filter((e) => e.unsaved !== null || backoffLeft(e) > 0);
    onPendingChange(owed.map(toPendingRead));
  };

  const request = (entry: Entry, through: ReadPosition | "all", keepalive: boolean) => {
    const requestEpoch = entry.epoch;
    const revisionNow = () => (through === "all" ? entry.revision : entry.positionRevision);
    const revision = revisionNow();
    const current = () => !disposed && revisionNow() === revision;
    // Started from a resolved promise so that a `send` throwing synchronously
    // becomes a rejection like any other: a write always settles exactly once.
    return Promise.resolve()
      .then(() => {
        if (disposed) return undefined;
        const options = { keepalive, unreadEpoch: requestEpoch };
        if (through === "all") return send(entry.target, undefined, options, current);
        const order = through.messageSeq === undefined ? {} : { sequenceOrder: true };
        return send(entry.target, through.id, { ...options, ...order }, current);
      })
      .then(
        (state) => {
          if (disposed) return;
          if (current()) settle(entry, through);
          const fresh = acknowledge(entry, state);
          changed();
          onSettled(entry.target, { request: through, ok: true, state: fresh });
        },
        (error: unknown) => {
          if (disposed) return;
          // Not acknowledged: a later advance is free to try again.
          if (current()) {
            hold(entry, through, error);
            settle(entry, through);
          }
          changed();
          onSettled(entry.target, { request: through, ok: false });
        },
      );
  };

  /** A write ended: its position is owed no more, unless it was queued again. */
  const settle = (entry: Entry, through: ReadPosition | "all") => {
    if (through !== "all" && entry.pending !== through) {
      if (entry.unsaved && !isAhead(entry.unsaved, through)) entry.unsaved = null;
    }
  };

  const hold = (entry: Entry, through: ReadPosition | "all", error: unknown) => {
    const backoff = backoffAfter(error);
    if (backoff !== undefined) holdRefused(entry, through, backoff);
    else holdFailed(entry, through, transientBackoffAfter(error, entry.failures));
  };

  const requeue = (entry: Entry, position: ReadPosition) => {
    if (acceptsPositions() && isAhead(position, entry.pending, entry.acknowledged)) {
      entry.pending = position;
      if (isAhead(position, entry.unsaved)) entry.unsaved = position;
    }
  };

  /**
   * A write refused for now: kept, and nothing more sent until the window
   * passes — then once by itself, unless that once was already this.
   */
  const holdRefused = (entry: Entry, through: ReadPosition | "all", backoffMs: number) => {
    entry.blockedUntil = Date.now() + backoffMs;
    entry.held = entry.retried;
    entry.retried = true;
    if (through === "all") entry.markAllPending = true;
    else requeue(entry, through);
  };

  /** A transient failure: the position is kept, a mark-all is not (#1220). */
  const holdFailed = (
    entry: Entry,
    through: ReadPosition | "all",
    backoffMs: number | undefined,
  ) => {
    if (backoffMs === undefined) return;
    entry.retryAt = Date.now() + backoffMs;
    // A mark-all asked for meanwhile has not been tried yet: it still goes out.
    entry.held = entry.failures >= READ_TRANSIENT_RETRIES && !entry.markAllPending;
    entry.failures += 1;
    if (through !== "all") requeue(entry, through);
  };

  /** Takes a write's answer in; returns it when it says something new. */
  const acknowledge = (entry: Entry, state: S | undefined): S | undefined => {
    entry.retried = false;
    entry.failures = 0;
    entry.retryAt = 0;
    const stateEpoch = readEpochOf(state);
    if (state && stateEpoch > entry.epoch) {
      discard(entry);
      entry.epoch = stateEpoch;
      entry.acknowledged = state.readThrough;
      return state;
    }
    if (state && stateEpoch < entry.epoch) return undefined;
    const fresh = state && !isBehind(state.readThrough, entry.acknowledged) ? state : undefined;
    if (fresh?.readThrough) entry.acknowledged = fresh.readThrough;
    if (entry.acknowledged) dropCovered(entry, entry.acknowledged);
    return fresh;
  };

  const write = (entry: Entry, keepalive = false) => {
    entry.timer = null;
    if (disposed || entry.inFlight !== null) return;
    const through = takeNext(entry, acceptsPositions);
    if (through === null) return changed();
    entry.inFlight = through;
    void request(entry, through, keepalive).finally(() => {
      entry.inFlight = null;
      scheduleOwed(entry);
    });
  };

  /** Sees to whatever a settled write left waiting. */
  const scheduleOwed = (entry: Entry) => {
    if (!entry.held && (entry.pending !== null || entry.markAllPending)) schedule(entry);
  };

  /** A write for this entry, one window from now — or once its backoff passes. */
  const schedule = (entry: Entry) => {
    if (!disposed && entry.inFlight === null && entry.timer === null) {
      const delay = Math.max(debounceMs, backoffLeft(entry));
      entry.timer = setTimeout(() => write(entry), delay);
    }
  };

  /** The reader did something: a held write may go out again, once allowed. */
  const trigger = (entry: Entry) => {
    entry.held = false;
    schedule(entry);
  };

  /** A point known to be saved in this epoch; one in the other order replaces it. */
  const confirmPoint = (entry: Entry, point: TimelinePosition | null) => {
    const known = entry.acknowledged;
    if (!point || (known && inSameOrder(known, point) && !isBehind(known, point))) return;
    entry.acknowledged = point;
    const { unsaved } = entry;
    dropCovered(entry, point);
    if (entry.unsaved !== unsaved) changed();
  };

  const entryFor = (target: ReadTarget): Entry => {
    const key = readTargetKey(target);
    const existing = entries.get(key);
    if (existing) return existing;
    const entry = newEntry(target);
    entries.set(key, entry);
    return entry;
  };

  return {
    advance: (target, position) => {
      if (disposed) return;
      const entry = entryFor(target);
      if (!isAhead(position, entry.pending, entry.inFlight, entry.acknowledged)) return;
      entry.pending = position;
      if (isAhead(position, entry.unsaved)) entry.unsaved = position;
      trigger(entry);
      changed();
    },
    markAll: (target) => {
      if (disposed) return;
      const entry = entryFor(target);
      entry.markAllPending = true;
      // Said now, about now: waiting out a position's failed retries would read
      // whatever arrives meanwhile. The server's own rate limit still stands.
      if (entry.retryAt > Date.now()) {
        entry.retryAt = 0;
        if (entry.timer !== null) clearTimeout(entry.timer);
        entry.timer = null;
      }
      trigger(entry);
      changed();
    },
    cancelPending: (target) => {
      const entry = entries.get(readTargetKey(target));
      if (!entry) return;
      discard(entry);
      changed();
    },
    syncEpoch: (target, unreadEpoch, readThrough) => {
      if (disposed) return;
      const entry = entryFor(target);
      if (unreadEpoch < entry.epoch) return;
      if (unreadEpoch === entry.epoch) return confirmPoint(entry, readThrough);
      discard(entry);
      entry.epoch = unreadEpoch;
      entry.acknowledged = readThrough;
      changed();
    },
    dropPositions: () => {
      for (const entry of entries.values()) discardPositions(entry);
      changed();
    },
    resume: () => {
      for (const entry of entries.values()) {
        // The attempt still out may be the last one, sent before the reconnect.
        if (entry.held || entry.inFlight !== null) entry.failures = 0;
        if (!entry.held || entry.markAllPending) continue;
        entry.held = false;
        scheduleOwed(entry);
      }
      changed();
    },
    restore: (saved) => {
      if (disposed) return;
      for (const read of saved) {
        const entry = entryFor(read.target);
        entry.blockedUntil = read.blockedUntil;
        entry.retryAt = read.retryAt;
        entry.failures = read.failures;
        entry.retried = read.retried;
        if (read.position && read.epoch === entry.epoch) requeue(entry, read.position);
        scheduleOwed(entry);
      }
      changed();
    },
    flush: () => {
      for (const entry of entries.values()) {
        const waiting = entry.timer !== null || entry.held;
        if (!waiting || backoffLeft(entry) > 0) continue;
        if (entry.timer !== null) clearTimeout(entry.timer);
        entry.held = false;
        write(entry, true);
      }
    },
    flushOnUnload: () => {
      if (disposed) return;
      for (const entry of entries.values()) {
        if (backoffLeft(entry) > 0) continue;
        if (entry.timer !== null) clearTimeout(entry.timer);
        entry.timer = null;
        // Mark-all first, then the explicit cursor: the server keeps the
        // greater of the two whichever lands last, and so does `acknowledged`.
        for (
          let through = takeNext(entry, acceptsPositions);
          through !== null;
          through = takeNext(entry, acceptsPositions)
        ) {
          void request(entry, through, true).finally(() => scheduleOwed(entry));
        }
      }
      changed();
    },
    dispose: () => {
      disposed = true;
      for (const entry of entries.values()) {
        if (entry.timer !== null) clearTimeout(entry.timer);
      }
      entries.clear();
    },
  };
}
