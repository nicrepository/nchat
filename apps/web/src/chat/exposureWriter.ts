/**
 * Sends the individual exposures of one auth session (issue #1364, E5).
 *
 * Apart from the read cursor's writer on purpose: exposure is a set, not a
 * position. Nothing here moves the cursor and nothing is derived from it.
 *
 * Every id belongs to the access context in force when its exposure completed,
 * and is only ever sent under it. A sidebar that brings another context, or none,
 * drops what was pending: the server would refuse it, and relabelling it would
 * claim an exposure under an access the reader did not have.
 *
 * Ids leave the queue only when a 204 confirms the batch that carried them, or
 * when the server refused them for good. Repeats are harmless there.
 */

import { ApiRequestError } from "../lib/api";
import { computeBackoffDelay } from "./chatSocket";
import {
  EXPOSURE_PENDING_MAX,
  loadPendingExposures,
  savePendingExposures,
} from "./pendingExposurePersistence";
import { readTargetFromKey, readTargetKey, type ReadTarget } from "./readCursorWriter";

export { EXPOSURE_PENDING_MAX };
/** How often one conversation may send, and how long it gathers before it does. */
export const EXPOSURE_WINDOW_MS = 2_000;
/** The endpoint's own limit (T-9). */
export const EXPOSURE_BATCH_MAX = 100;
/** Pending ids over all conversations: some 200 KB of storage. */
export const EXPOSURE_PENDING_TOTAL_MAX = 5_000;
/** Automatic retries before a batch waits for something new to happen. */
export const EXPOSURE_RETRIES_MAX = 5;
/** Requests a page may leave behind: some 4 KB each, of the 64 KB keepalive allows. */
export const EXPOSURE_FLUSH_MAX = 8;
/** The server's own Retry-After, for an answer that lost it. */
const RATE_LIMIT_MS = 60_000;
const RATE_LIMIT_MAX_MS = 3_600_000;

export interface ExposureBatch {
  target: ReadTarget;
  context: string;
  messageIds: string[];
  keepalive: boolean;
}

export type ExposureContexts = ReadonlyMap<string, string>;

/** What a sidebar answer says: whose it is, and the context of each readTargetKey. */
interface SidebarContexts {
  owner: string;
  contexts: ExposureContexts;
  /** When it was asked for, on the caller's clock. */
  startedAt: number;
}

export interface ExposureWriter {
  adopt: (answer: SidebarContexts) => void;
  /** Sends nothing until a sidebar asked for after `at` has been adopted. */
  hold: (at: number) => void;
  /** Queues ids exposed under `context`; answers with those there was no room for. */
  add: (target: ReadTarget, context: string, messageIds: readonly string[]) => string[];
  /** Sends now what may go now, in requests that outlive the page. */
  flush: () => void;
  dispose: () => void;
}

interface Options {
  /** Resolves on 204. Whether the session is still the same is its to check. */
  send: (batch: ExposureBatch) => Promise<void>;
  /** The contexts exposure may be collected under, when they change. */
  onContexts: (contexts: ExposureContexts) => void;
  requestSidebar: () => void;
}

interface Entry {
  target: ReadTarget;
  /** Undefined while there is none: then nothing is pending either. */
  context: string | undefined;
  pending: Set<string>;
  inFlight: boolean;
  failures: number;
  /** Not before: the window, or the backoff after a failure. */
  sendAt: number;
  retryAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

type Verdict = "refused" | "invalid" | "limited" | "transient";

function verdictOf(error: unknown): Verdict {
  const status = error instanceof ApiRequestError ? error.status : 0;
  if (status === 404 || status === 409) return "refused";
  if (status === 429) return "limited";
  if (status === 401 || status === 408 || status < 400 || status >= 500) return "transient";
  return "invalid";
}

const sameContexts = (a: ExposureContexts, b: ExposureContexts) =>
  a.size === b.size && [...a].every(([key, context]) => b.get(key) === context);

export function createExposureWriter({
  send,
  onContexts,
  requestSidebar,
}: Options): ExposureWriter {
  const entries = new Map<string, Entry>();
  // Contexts the server answered 404 or 409 to. One never becomes valid again.
  const refused = new Set<string>();
  let owner: string | null = null;
  let published: ExposureContexts = new Map();
  let adoptedAt = -Infinity;
  let heldSince: number | null = null;
  let confirmations = 0;
  let blockedUntil = 0;
  let disposed = false;
  let toldFull = false;

  const persist = () => {
    if (owner === null) return;
    const pending = [...entries.values()].filter((entry) => entry.pending.size > 0);
    savePendingExposures(owner, {
      blockedUntil: blockedUntil > Date.now() ? blockedUntil : 0,
      entries: pending.map(({ target, context, pending: ids }) => ({
        target,
        context: context!,
        ids: [...ids],
      })),
    });
  };

  const publish = (contexts: ExposureContexts) => {
    if (sameContexts(published, contexts)) return;
    published = contexts;
    onContexts(contexts);
  };

  const entryOf = (key: string): Entry | undefined => {
    const target = readTargetFromKey(key);
    let entry = entries.get(key);
    if (!entry && target) {
      entry = {
        target,
        context: undefined,
        pending: new Set(),
        inFlight: false,
        failures: 0,
        sendAt: 0,
        retryAt: 0,
        timer: undefined,
      };
      entries.set(key, entry);
    }
    return entry;
  };

  /** Another context, or none. A request already out keeps its place (inFlight). */
  const setContext = (entry: Entry, context: string | undefined) => {
    if (entry.context === context) return;
    clearTimeout(entry.timer);
    Object.assign(entry, { context, pending: new Set(), failures: 0, sendAt: 0, retryAt: 0 });
  };

  const readyAt = (entry: Entry) => Math.max(entry.sendAt, entry.retryAt, blockedUntil);

  /** `renewed`: something happened since the automatic retries ran out. */
  const schedule = (entry: Entry, renewed = false) => {
    clearTimeout(entry.timer);
    if (disposed || entry.inFlight || entry.pending.size === 0) return;
    if (entry.failures > EXPOSURE_RETRIES_MAX && !renewed) return;
    entry.timer = setTimeout(() => due(entry), Math.max(0, readyAt(entry) - Date.now()));
  };

  const due = (entry: Entry) => {
    // A rate limit may have arrived for another conversation meanwhile.
    if (readyAt(entry) > Date.now()) return schedule(entry, true);
    if (heldSince === null) return void dispatch(entry, false);
    if (confirmations > EXPOSURE_RETRIES_MAX) return;
    confirmations += 1;
    entry.retryAt = Date.now() + computeBackoffDelay(confirmations);
    schedule(entry, true);
    requestSidebar();
  };

  const dispatch = async (entry: Entry, keepalive: boolean) => {
    const context = entry.context!;
    const messageIds = [...entry.pending].slice(0, EXPOSURE_BATCH_MAX);
    clearTimeout(entry.timer);
    entry.inFlight = true;
    entry.sendAt = Date.now() + EXPOSURE_WINDOW_MS;
    let error: unknown;
    const confirmed = await send({ target: entry.target, context, messageIds, keepalive }).then(
      () => true,
      (reason: unknown) => {
        error = reason;
        return false;
      },
    );
    if (disposed) return;
    entry.inFlight = false;
    const verdict = confirmed ? "confirmed" : verdictOf(error);
    // The budget is the reader's, whatever context was asking.
    if (verdict === "limited") block(error);
    // An answer about a context that is over says nothing of this one.
    if (entry.context === context) settle(entry, verdict, messageIds);
    persist();
    schedule(entry);
  };

  const block = (error: unknown) => {
    const asked = error instanceof ApiRequestError ? error.retryAfterMs : undefined;
    const wait = Math.min(asked ?? RATE_LIMIT_MS, RATE_LIMIT_MAX_MS) + computeBackoffDelay(1);
    blockedUntil = Math.max(blockedUntil, Date.now() + wait);
  };

  const settle = (entry: Entry, verdict: Verdict | "confirmed", messageIds: string[]) => {
    if (verdict === "refused") {
      refused.add(entry.context!);
      setContext(entry, undefined);
      const key = readTargetKey(entry.target);
      publish(new Map([...published].filter(([other]) => other !== key)));
      requestSidebar();
      return;
    }
    if (verdict === "confirmed" || verdict === "invalid") {
      for (const id of messageIds) entry.pending.delete(id);
      entry.failures = 0;
      if (verdict === "invalid") console.warn("[nchat] exposure batch refused as invalid; dropped");
      return;
    }
    entry.failures += 1;
    entry.retryAt = Date.now() + computeBackoffDelay(entry.failures);
  };

  /** Another user's or workspace's answers: nothing gathered so far is theirs. */
  const startOver = (next: string) => {
    for (const entry of entries.values()) setContext(entry, undefined);
    owner = next;
  };

  const restore = (contexts: ExposureContexts) => {
    const kept = loadPendingExposures(owner!);
    blockedUntil = Math.min(kept.blockedUntil, Date.now() + RATE_LIMIT_MAX_MS);
    for (const { target, context, ids } of kept.entries) {
      if (contexts.get(readTargetKey(target)) === context) add(target, context, ids, 0);
    }
  };

  const adopt = ({ owner: from, contexts, startedAt }: SidebarContexts) => {
    if (disposed || startedAt <= adoptedAt) return;
    if (heldSince !== null && startedAt <= heldSince) return;
    adoptedAt = startedAt;
    const first = owner === null;
    if (from !== owner) startOver(from);
    const valid = new Map([...contexts].filter(([, context]) => !refused.has(context)));
    for (const [key, entry] of entries) if (!valid.has(key)) setContext(entry, undefined);
    for (const [key, context] of valid) {
      const entry = entryOf(key);
      if (entry) setContext(entry, context);
    }
    if (first) restore(valid);
    const resumed = heldSince !== null;
    heldSince = null;
    for (const entry of entries.values()) {
      if (resumed) Object.assign(entry, { failures: 0, retryAt: 0 });
      schedule(entry, true);
    }
    persist();
    publish(valid);
  };

  const add = (
    target: ReadTarget,
    context: string,
    messageIds: readonly string[],
    wait = EXPOSURE_WINDOW_MS,
  ): string[] => {
    const entry = entries.get(readTargetKey(target));
    if (disposed || !entry || entry.context !== context) return [];
    const fresh = messageIds.filter((id) => !entry.pending.has(id));
    if (fresh.length === 0) return [];
    let total = 0;
    for (const { pending } of entries.values()) total += pending.size;
    const room = Math.min(
      EXPOSURE_PENDING_MAX - entry.pending.size,
      EXPOSURE_PENDING_TOTAL_MAX - total,
    );
    const taken = fresh.slice(0, Math.max(0, room));
    if (taken.length < fresh.length && !toldFull) {
      toldFull = true;
      console.warn("[nchat] exposure queue full; collection suspended until it drains");
    }
    if (taken.length > 0) {
      if (entry.pending.size === 0) entry.sendAt = Math.max(entry.sendAt, Date.now() + wait);
      for (const id of taken) entry.pending.add(id);
      persist();
      schedule(entry, true);
    }
    return fresh.slice(taken.length);
  };

  return {
    adopt,
    add,
    hold(at) {
      heldSince = at;
      confirmations = 0;
    },
    flush() {
      if (disposed || heldSince !== null) return;
      let room = EXPOSURE_FLUSH_MAX;
      for (const entry of entries.values()) if (entry.inFlight) room -= 1;
      const now = Date.now();
      for (const entry of entries.values()) {
        const waits = entry.inFlight || entry.pending.size === 0;
        if (room <= 0 || waits || Math.max(entry.retryAt, blockedUntil) > now) continue;
        room -= 1;
        void dispatch(entry, true);
      }
    },
    dispose() {
      disposed = true;
      for (const entry of entries.values()) clearTimeout(entry.timer);
    },
  };
}
