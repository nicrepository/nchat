/**
 * The read positions still to be saved, kept across a reload of this tab
 * (issue #1220, ADR-0006). Same never-throw/validate-on-read discipline as
 * chatViewportPersistence.ts.
 *
 * sessionStorage, never localStorage: it ends with the tab, as the access token
 * beside it does, and authSession clears it with the session. Only ids, a
 * timestamp and the backoff are written — never message content, never a
 * token. The record names whose it is, and is nothing to anyone else.
 *
 * What comes back is a claim about the past, not a permission: useChatSidebar
 * checks it against the server's sidebar before any of it is sent. A position
 * keeps the order it was read in (#1221): one without a message_seq is a
 * (created_at, id) one for good, and is sent as such whatever the server's
 * order is by then.
 */

import { parseMessageSeq } from "./messages/messageOrder";
import type { PendingRead } from "./readCursorWriter";

const KEY = "nchat.chat.pending-reads.v1";
const maxIdLength = 256;

const isId = (raw: unknown) =>
  typeof raw === "string" && raw.length > 0 && raw.length <= maxIdLength;
const isCount = (raw: unknown) => Number.isSafeInteger(raw) && (raw as number) >= 0;
const isTime = (raw: unknown) => Number.isFinite(raw) && (raw as number) >= 0;
const isRecord = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === "object" && raw !== null;

function isTarget(raw: unknown): boolean {
  return isRecord(raw) && (raw.kind === "channel" || raw.kind === "dm") && isId(raw.targetId);
}

function isPosition(raw: unknown): boolean {
  if (raw === null) return true;
  return (
    isRecord(raw) &&
    isId(raw.id) &&
    isId(raw.createdAt) &&
    !isNaN(Date.parse(`${raw.createdAt}`)) &&
    (raw.messageSeq === undefined || parseMessageSeq(raw.messageSeq) !== undefined)
  );
}

function isPendingRead(raw: unknown): raw is PendingRead {
  return (
    isRecord(raw) &&
    isTarget(raw.target) &&
    isPosition(raw.position) &&
    isCount(raw.epoch) &&
    isCount(raw.failures) &&
    isTime(raw.blockedUntil) &&
    isTime(raw.retryAt) &&
    typeof raw.retried === "boolean"
  );
}

/** The fields that are stored and restored, by name: nothing else passes. */
function knownFields({ target, position, ...read }: PendingRead): PendingRead {
  return {
    target: { kind: target.kind, targetId: target.targetId },
    position: position && {
      id: position.id,
      createdAt: position.createdAt,
      ...(position.messageSeq === undefined ? {} : { messageSeq: position.messageSeq }),
    },
    epoch: read.epoch,
    blockedUntil: read.blockedUntil,
    retryAt: read.retryAt,
    failures: read.failures,
    retried: read.retried,
  };
}

/** Never throws. [] for missing, corrupt or invalid data, and for another owner's. */
export function loadPendingReads(owner: string): PendingRead[] {
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
    if (!isRecord(parsed) || parsed.owner !== owner || !Array.isArray(parsed.reads)) return [];
    return parsed.reads.filter(isPendingRead).map(knownFields);
  } catch {
    return [];
  }
}

/** Replaces the record, whoever it belonged to; nothing pending leaves none. Never throws. */
export function savePendingReads(owner: string, pending: readonly PendingRead[]): void {
  if (pending.length === 0) return clearPendingReads();
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ owner, reads: pending.map(knownFields) }));
  } catch {
    // Best-effort: the writer still holds it for as long as the page lives.
  }
}

/** Never throws. */
export function clearPendingReads(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Storage is unavailable, so nothing was kept there either.
  }
}
