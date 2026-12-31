/**
 * Exposures recorded here and not confirmed by the server yet (issue #1364, E5),
 * kept in sessionStorage so a reload does not lose them. The rules of
 * pendingReadPersistence hold: this tab only, one owner (user and workspace),
 * validated on the way back, never throws, and no content or token.
 *
 * What is restored is not sent on its own word: the writer drops every entry
 * whose access context is not the one the server's sidebar gives now.
 */

import type { ReadTarget } from "./readCursorWriter";

const KEY = "nchat.chat.pending-exposures.v1";
const maxLength = 256;
/** Pending ids one conversation may hold. */
export const EXPOSURE_PENDING_MAX = 1_000;

export interface PendingExposures {
  /** Until when the server's rate limit asked for silence. */
  blockedUntil: number;
  entries: { target: ReadTarget; context: string; ids: string[] }[];
}

const isRecord = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === "object" && raw !== null;

/** What ids and contexts have in common: opaque, not empty, of bounded length. */
export const isOpaqueToken = (raw: unknown): raw is string =>
  typeof raw === "string" && raw.length > 0 && raw.length <= maxLength;

function isEntry(raw: unknown): raw is PendingExposures["entries"][number] {
  return (
    isRecord(raw) &&
    isRecord(raw.target) &&
    (raw.target.kind === "channel" || raw.target.kind === "dm") &&
    isOpaqueToken(raw.target.targetId) &&
    isOpaqueToken(raw.context) &&
    Array.isArray(raw.ids) &&
    raw.ids.length > 0 &&
    raw.ids.length <= EXPOSURE_PENDING_MAX &&
    raw.ids.every(isOpaqueToken)
  );
}

/** The fields that are stored and restored, by name: nothing else passes. */
const knownFields = ({ target, context, ids }: PendingExposures["entries"][number]) => ({
  target: { kind: target.kind, targetId: target.targetId },
  context,
  ids,
});

/** Nothing for missing, corrupt or invalid data, and for another owner's. */
export function loadPendingExposures(owner: string): PendingExposures {
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
    if (isRecord(parsed) && parsed.owner === owner && Array.isArray(parsed.entries)) {
      return {
        blockedUntil: Number.isFinite(parsed.blockedUntil) ? (parsed.blockedUntil as number) : 0,
        entries: parsed.entries.filter(isEntry).map(knownFields),
      };
    }
  } catch {
    // Unreadable is the same as absent.
  }
  return { blockedUntil: 0, entries: [] };
}

/** Replaces the record, whoever it belonged to; nothing pending leaves none. */
export function savePendingExposures(owner: string, pending: PendingExposures): void {
  if (pending.entries.length === 0 && pending.blockedUntil === 0) return clearPendingExposures();
  try {
    const { blockedUntil, entries } = pending;
    sessionStorage.setItem(
      KEY,
      JSON.stringify({ owner, blockedUntil, entries: entries.map(knownFields) }),
    );
  } catch {
    // Unavailable or full: the writer still holds them while the page lives.
  }
}

export function clearPendingExposures(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Storage is unavailable, so nothing was kept there either.
  }
}
