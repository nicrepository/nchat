/**
 * Pure viewport/read-boundary logic for #492 — no React, no DOM, unit-testable
 * in isolation. Eligibility mirrors
 * services/chat-service/internal/storage/conversation_read_state_store.go's
 * UnreadCounts SQL exactly: active, non-own, no kind exclusion (system
 * messages count too). Never infer order from UUID — callers must already
 * pass messages in the backend's own ascending order (see messageOrder.ts).
 */

import { compareSequences } from "./messages/messageOrder";

export type ViewportPhase =
  | "AT_BOTTOM"
  | "AT_FIRST_UNREAD"
  | "READING_HISTORY"
  | "RESTORING_POSITION"
  | "SCROLLING_TO_BOTTOM";

/** Matches the pre-existing ws_append near-bottom threshold this file already used. */
export const BOTTOM_THRESHOLD_PX = 150;

/**
 * #788: "at the real tail", as opposed to BOTTOM_THRESHOLD_PX's 150px
 * courtesy threshold. Sub-pixel layout rounding makes an exact
 * scrollHeight - scrollTop - clientHeight === 0 comparison unreliable, so the
 * real tail gets its own (tiny) tolerance rather than an equality check.
 */
export const TAIL_EPSILON_PX = 2;

// ponytail: bounded backward search instead of a real read-cursor endpoint.
// Upgrade path: a #687 boundary/cursor endpoint removes the need to search.
export const MAX_BOUNDARY_SEARCH_PAGES = 10;

export function isNearBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  thresholdPx: number = BOTTOM_THRESHOLD_PX,
): boolean {
  return scrollHeight - scrollTop - clientHeight <= thresholdPx;
}

export function isEligibleUnreadMessage(
  message: { status: string; senderId: string },
  currentUserId: string,
): boolean {
  return message.status === "active" && message.senderId !== currentUserId;
}

export function countEligibleUnread(
  messages: readonly { status: string; senderId: string }[],
  currentUserId: string,
): number {
  let count = 0;
  for (const message of messages) if (isEligibleUnreadMessage(message, currentUserId)) count++;
  return count;
}

export interface UnreadBoundary {
  messageId: string;
  index: number;
}

/** Whether the window reaches back to where the unread messages begin. */
export function reachesSequence(
  messages: readonly { messageSeq?: string }[],
  seq: string | undefined,
): seq is string {
  const oldest = messages[0]?.messageSeq;
  return seq !== undefined && oldest !== undefined && compareSequences(oldest, seq) <= 0;
}

/**
 * The first unread message of the window, or null when it is not in it.
 *
 * In a window ordered by message_seq whose unread messages are known to begin
 * at `firstUnreadSeq` (issue #1221), it is the first eligible message from there
 * on: exact however many there are. Otherwise it is counted back from the
 * newest message, which a capped count puts too far down (#1374).
 */
export function findFirstUnreadBoundary(
  messages: readonly { id: string; status: string; senderId: string; messageSeq?: string }[],
  currentUserId: string,
  unreadCount: number,
  firstUnreadSeq?: string,
): UnreadBoundary | null {
  if (unreadCount <= 0) return null;
  if (firstUnreadSeq !== undefined && messages[0]?.messageSeq !== undefined) {
    if (!reachesSequence(messages, firstUnreadSeq)) return null;
    const index = messages.findIndex(
      (message) =>
        message.messageSeq !== undefined &&
        compareSequences(message.messageSeq, firstUnreadSeq) >= 0 &&
        isEligibleUnreadMessage(message, currentUserId),
    );
    return index < 0 ? null : { messageId: messages[index].id, index };
  }
  let remaining = unreadCount;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!isEligibleUnreadMessage(message, currentUserId)) continue;
    remaining--;
    if (remaining === 0) return { messageId: message.id, index: i };
  }
  return null;
}

export function formatPendingCount(n: number): string {
  return n > 99 ? "99+" : String(n);
}

export function goToBottomAccessibleName(pendingCount: number): string {
  if (pendingCount <= 0) return "Ir para o final da conversa";
  return `Ir para o final da conversa, ${formatPendingCount(pendingCount)} novas mensagens`;
}

/**
 * The same control, when what it offers is the unread boundary (#880 item 10).
 *
 * A different destination deserves a different name: pressing it does not take
 * the reader to the end, it takes them to the first message they have not read
 * — and a screen reader announcing "ir para o final" for that would be wrong.
 */
export function goToFirstUnreadAccessibleName(unreadCount: number): string {
  return `Começar pelas ${formatPendingCount(unreadCount)} novas mensagens`;
}
