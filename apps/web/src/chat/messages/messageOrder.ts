/**
 * The one ordering rule the timeline has: messages are kept in the order the
 * server listed them in. That is (created_at, id) — the order POST …/read
 * resolves a read cursor in (issue #1082) — or message_seq, from a server that
 * lists by it (issue #1221), whose messages then all carry a messageSeq.
 *
 * A loaded window is in one order, its first message's: what arrives later is
 * placed by that one, and only a reload or a catch-up changes it. Two positions
 * are compared by sequence when both have one, and by (created_at, id)
 * otherwise.
 *
 * Delivery is not ordered — a realtime event, a fallback GET and a focused-page
 * read can all produce a message that belongs before the last one drawn — so
 * every path that adds a message goes through here rather than appending.
 *
 * created_at is compared as an instant, never as text: RFC3339Nano drops
 * trailing zeros, so "10:00:00Z" and "10:00:00.1Z" sort the wrong way as
 * strings, and two notations of one instant must compare equal. Ties on the
 * instant fall to the id, as the database's uuid ordering does — and for the
 * lowercase canonical text the API sends, that is plain string order.
 */

import type { Message } from "../chatTypes";
import { compareInstants, parseInstant } from "../instant";

/**
 * A point in the timeline: a message's position, or — with `id` null — the end
 * of an instant, after every message created at it. The second kind is what a
 * read state written before the cursor existed means (see readCursor.ts).
 */
export interface TimelinePosition {
  createdAt: string;
  id: string | null;
  /** The BIGINT as the server sent it: it does not fit a number. */
  messageSeq?: string;
}

/** A message_seq off the wire, or undefined for anything that is not one. */
export function parseMessageSeq(raw: unknown): string | undefined {
  return typeof raw === "string" && /^-?\d{1,19}$/.test(raw) ? raw : undefined;
}

/** Whether a loaded window is in message_seq order. */
export function isOrderedBySequence(window: readonly { messageSeq?: string }[]): boolean {
  return window[0]?.messageSeq !== undefined;
}

/**
 * The message as a window in (created_at, id) order holds it: without the
 * sequence that would place it by another order. Any other window takes it as
 * it is.
 */
export function inOrderOf<T extends { messageSeq?: string }>(window: readonly T[], message: T): T {
  if (window.length === 0 || isOrderedBySequence(window)) return message;
  return message.messageSeq === undefined ? message : { ...message, messageSeq: undefined };
}

/**
 * Ascending by instant; an unparseable timestamp sorts before every parseable
 * one, and among themselves by text, so the order stays total.
 */
function compareCreatedAt(a: string, b: string): number {
  const aInstant = parseInstant(a);
  const bInstant = parseInstant(b);
  if (aInstant && bInstant) return compareInstants(aInstant, bInstant);
  if (aInstant || bInstant) return aInstant ? 1 : -1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Whether two read points are in the same order. A server's point by
 * message_seq (#1221) and one by (created_at, id) cover different messages, so
 * neither is before the other, whatever their timestamps say (#1223).
 */
export function inSameOrder(a: TimelinePosition, b: TimelinePosition): boolean {
  return (a.messageSeq === undefined) === (b.messageSeq === undefined);
}

export function compareSequences(a: string, b: string): number {
  if (a === b) return 0;
  return BigInt(a) < BigInt(b) ? -1 : 1;
}

/** Ascending: negative when `a` comes first in the timeline. */
export function compareTimelinePositions(a: TimelinePosition, b: TimelinePosition): number {
  if (a.messageSeq !== undefined && b.messageSeq !== undefined) {
    return compareSequences(a.messageSeq, b.messageSeq);
  }
  const byInstant = compareCreatedAt(a.createdAt, b.createdAt);
  if (byInstant !== 0) return byInstant;
  if (a.id === b.id) return 0;
  if (a.id === null) return 1;
  if (b.id === null) return -1;
  return a.id < b.id ? -1 : 1;
}

export function insertMessageChronologically(
  messages: Message[],
  received: Message,
): { messages: Message[]; isNewer: boolean } {
  const message = inOrderOf(messages, received);
  // Most messages are newer than everything drawn, so a tail check avoids a
  // full sort in the common case.
  const last = messages.at(-1);
  const isNewer = last === undefined || compareTimelinePositions(message, last) > 0;
  return {
    messages: isNewer
      ? [...messages, message]
      : [...messages, message].sort(compareTimelinePositions),
    isNewer,
  };
}
