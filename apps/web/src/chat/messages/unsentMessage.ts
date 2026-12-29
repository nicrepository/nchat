import { ApiRequestError } from "../../lib/api";
import type { MessagePriorityIntent } from "../messagePriority";

/**
 * A send that failed, complete enough to be repeated as the same operation
 * (issue #1397): the server answers a repeated key with the message it already
 * made, so a lost answer never becomes a second message.
 */
export interface UnsentMessage {
  key: string;
  body: string;
  parentMessageId?: string;
  referencedMessageId?: string;
  attachmentIds?: string[];
  priority: MessagePriorityIntent;
}

// Kept beside the error, not in it: whoever does not ask sees the same error as ever.
const unsentByError = new WeakMap<object, UnsentMessage>();

export function rememberUnsent(error: unknown, message: UnsentMessage): void {
  if (typeof error === "object" && error !== null) unsentByError.set(error, message);
}

// Its key is that message's alone: the same words written again are another message.
const taken = new Set<string>();

/** The failed send behind `error`, from here on kept by whoever asked. */
export function takeUnsent(error: unknown): UnsentMessage | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const message = unsentByError.get(error);
  if (message) taken.add(message.key);
  return message;
}

export const isTaken = (key: string): boolean => taken.has(key);

/** Refusals that may pass by themselves: too slow, too early, too many. */
const passing = new Set([401, 408, 425, 429]);
/** Final whatever the status: the check finished, and repeating it changes nothing. */
const finalCodes = new Set(["malicious_url", "link_check_inconclusive"]);

/** Whether sending the same thing again could end differently. */
export function canSendAgain(error: unknown): boolean {
  if (!(error instanceof ApiRequestError)) return true;
  if (finalCodes.has(error.code)) return false;
  return error.status < 400 || error.status >= 500 || passing.has(error.status);
}
