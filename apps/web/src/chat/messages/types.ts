/**
 * The shape of a conversation's message state, and every action that changes it.
 *
 * Shared by the pure reducers under this directory and by the hooks that
 * compose them, so both halves agree on one vocabulary. Nothing here imports
 * React or performs I/O.
 */

import type { MessageLink } from "../messageLinks";
import type {
  ChannelAttachment,
  Message,
  MessagePage,
  MessageSecuritySnapshot,
} from "../chatTypes";
import type { WSMessageUpdatedEvent, WSReactionUpdatedEvent } from "../useChatWebSocket";

export type MessagesStatus = "idle" | "loading" | "ready" | "error" | "denied";

/**
 * Explicit record of the most recent messages mutation.
 * Used by MessageList's useLayoutEffect to apply the correct scroll strategy
 * without relying on fragile first/last ID comparisons.
 *
 * "ws_append" — message appended from a WebSocket event; MessageList scrolls
 *               to bottom only when the user is already near the bottom.
 */
export type LastMutation = "initial" | "append" | "prepend" | "ws_append" | "none";

/**
 * One reaction this reader has asked for and is still waiting on: the state
 * they want that `(message, emoji)` to end up in.
 *
 * The pair is the identity of the intent, so it is the key rather than a field —
 * nothing here has to build, parse or escape a composite string.
 */
export type ReactionIntent = "added" | "removed";

export interface PendingReactions {
  /** The last list the server stated for this message. */
  confirmed: Message["reactions"];
  /** Still awaiting confirmation, by emoji. */
  intents: Map<string, ReactionIntent>;
}

/**
 * An edit this reader made that the server has not confirmed yet (issue #947).
 *
 * `editCount` is the version the edit claims — the drawn one plus one — so a
 * server copy can say whether it already carries this edit (or a later one)
 * without any local clock being compared.
 */
export interface PendingEdit {
  body: string;
  bodyFormat: Message["bodyFormat"];
  editedAt: string;
  editCount: number;
}

/** A versioned link-safety verdict this client holds for one message. */
export type LinkSafetyChange = { state: Message["linkSafetyState"]; updatedAt: string };

export type LinkSafetyCorrections = Map<string, LinkSafetyChange>;

export interface MessagesState {
  status: MessagesStatus;
  messages: Message[];
  /** Opaque cursor for loading older messages; empty string when no older page. */
  nextCursor: string;
  sendError: string | null;
  sending: boolean;
  /** True while an older-page fetch is in progress. */
  loadingMore: boolean;
  /**
   * How many older-page fetches have come back — with a page or an error —
   * since the conversation loaded (#1088). The one authoritative "a page
   * arrived" signal: a page of duplicates, an empty page or a failed one can
   * leave both the array and the cursor exactly as they were.
   */
  olderPagesSettled: number;
  /** Describes the most recent change to the messages array for scroll management. */
  lastMutation: LastMutation;
  /** Recoverable realtime fallback error; initial loads and manual retries remain authoritative. */
  realtimeError: string | null;
  /** Feedback for rejected/unsent message actions (reactions, favorites). */
  actionError: string | null;
  /**
   * Reactions this reader has toggled but the server has not confirmed yet,
   * per message (issue #496).
   *
   * `confirmed` is the last list the server stated; `intents` is what this
   * reader has asked for since, one entry per emoji. What is rendered is always
   * `confirmed` with `intents` applied on top — see applyPendingReactions.
   */
  pendingReactions: Map<string, PendingReactions>;
  /** RF-07: message currently selected as the parent quote for the composer. */
  replyTo: Message | null;
  /** Versioned corrections that arrived before their message.created payload. */
  linkSafetyCorrections: LinkSafetyCorrections;
  /** Issue #947: this reader's unconfirmed edits, by message, so a rebase can redraw them. */
  pendingEdits: Map<string, PendingEdit>;
  /**
   * Issue #947: a reconciliation the timeline still owes. Unlike realtimeError
   * no other event clears it — only a catch-up that was actually applied, or a
   * fresh load — so the reader is never told the view is current while it is not.
   */
  syncError: string | null;
}

/**
 * Explicit result returned by sendMessage.
 *
 * "sent"  — the server accepted the message. Authoritative for the draft the
 *            send was issued from, whether or not that conversation is still
 *            the one on screen (issue #929): the timeline is updated only
 *            while it is, but a caller reconciling a draft keys on the
 *            conversation it captured at submit, never on the current one.
 * "stale" — no acknowledgement to act on: nothing was sent, or the request
 *            failed after the target changed; caller must not treat this as
 *            success or failure for the current target.
 *
 * Current-target failures throw instead of returning a result, preserving
 * the existing draft-retention contract in callers.
 */
export type SendResult = { status: "sent" } | { status: "stale" };

export type Action =
  /** keepReply: the same conversation reloading, so the reply survives (#1099). */
  | { type: "loading"; keepReply?: boolean }
  | { type: "loaded"; page: MessagePage }
  | { type: "error" }
  /**
   * Issue #475: the server's non-enumerating 404 for a target this reader is
   * not a member of, or a WebSocket room_access_denied for one that was open
   * when membership was lost. Distinct from "error" so the UI can show a
   * dedicated access-denied state instead of a retry affordance, and clears
   * any messages already in state so a removed member's client stops
   * displaying history it no longer has a right to.
   */
  | { type: "denied" }
  | { type: "sending" }
  /**
   * `parentMessageId` is the reply the send actually carried, so the reducer
   * consumes `replyTo` by identity (issue #929): a reply the reader picked
   * while this send was in flight belongs to the next message and stays.
   */
  | { type: "sent"; message: Message; parentMessageId?: string }
  | { type: "send_error"; error: string }
  /**
   * RF-21: a message this client is showing as pending has reached a terminal
   * state. `malicious_link` and `link_check_inconclusive` are the two refusal
   * reasons the server distinguishes; `unavailable` is a message that is simply
   * gone, which must not be reported as either.
   */
  | {
      type: "message_blocked";
      messageId: string;
      reason?: "malicious_link" | "link_check_inconclusive" | "unavailable";
    }
  /**
   * RF-21: what is known about a *published* message's links changed (issue
   * #135). Applied to a message this view already holds, never inserting one, so
   * a repeated delivery is idempotent.
   */
  | {
      type: "link_safety_changed";
      messageId: string;
      state: Message["linkSafetyState"];
      updatedAt: string;
    }
  /**
   * Issue #807: one link of a message this view holds changed state. The
   * payload is the target-level entity; every occurrence of that URL in the
   * message is patched, a stale update is ignored, and a message that no longer
   * names the URL is untouched.
   */
  | { type: "link_updated"; messageId: string; link: MessageLink }
  | { type: "security_snapshots_refreshed"; snapshots: MessageSecuritySnapshot[] }
  /**
   * `cursor` is the one the page was requested with. A request or a page whose
   * cursor is no longer the timeline's belongs to a timeline that has since
   * moved on (issue #947) and is ignored, whatever the transport did with the
   * abort.
   */
  | { type: "prepending"; cursor: string }
  | { type: "prepended"; page: MessagePage; cursor: string }
  | { type: "prepend_error"; cursor: string }
  | { type: "ws_received"; message: Message }
  | {
      type: "edit_optimistic";
      messageId: string;
      body: string;
      bodyFormat: Message["bodyFormat"];
      editedAt: string;
    }
  | { type: "edit_confirmed"; message: Message }
  | { type: "edit_revert"; message: Message; optimisticEditedAt: string }
  | { type: "message_updated"; event: WSMessageUpdatedEvent }
  | { type: "message_snapshot"; message: Message; insertIfMissing: boolean }
  | {
      type: "references_refreshed";
      references: Record<string, NonNullable<Message["reference"]>>;
    }
  | { type: "delete_error"; error: string }
  | { type: "reaction_updated"; event: WSReactionUpdatedEvent; actorIsMe: boolean }
  | { type: "reaction_snapshot"; messageId: string; reactions: Message["reactions"] }
  | { type: "reaction_error"; error: string }
  | { type: "reaction_error_clear" }
  | { type: "reply_set"; message: Message }
  | { type: "reply_clear" }
  | { type: "favorite_set"; messageId: string; isFavorited: boolean }
  | { type: "favorite_error"; error: string }
  | { type: "reaction_optimistic"; messageId: string; emoji: string }
  | { type: "reaction_revert"; messageId: string; emoji: string; error: string }
  | { type: "ws_fetch_error"; error: string }
  | { type: "attachment_status"; attachmentId: string; status: ChannelAttachment["status"] }
  | { type: "attachments_reconciled"; attachments: ChannelAttachment[] }
  | { type: "ws_subscription_ready" }
  /**
   * Issue #947: a catch-up read landed. Stitched onto what is held, or —
   * `replace`, for a gap too long to stitch — the timeline becomes what was
   * read. `journal` is what the server said while the read was in flight, to be
   * rebased on top of it (see catchUpReducer.ts).
   */
  | { type: "caught_up"; page: MessagePage; replace: boolean; journal: Action[] }
  /** A catch-up attempt failed; the reconciliation is still owed. */
  | { type: "catch_up_failed"; error: string };

/** The action of one specific type, narrowed out of the union. */
export type ActionOf<T extends Action["type"]> = Extract<Action, { type: T }>;

/**
 * A sub-reducer: answers for the actions it owns and returns undefined for
 * every other, which is what lets the dispatcher keep the groups disjoint.
 */
export type SubReducer = (state: MessagesState, action: Action) => MessagesState | undefined;

export const initialState: MessagesState = {
  status: "idle",
  messages: [],
  nextCursor: "",
  sendError: null,
  sending: false,
  loadingMore: false,
  olderPagesSettled: 0,
  lastMutation: "none",
  realtimeError: null,
  actionError: null,
  pendingReactions: new Map(),
  replyTo: null,
  linkSafetyCorrections: new Map(),
  pendingEdits: new Map(),
  syncError: null,
};

/** Which conversation a piece of message work belongs to. */
export interface ConversationTarget {
  kind: "channel" | "dm";
  targetId: string;
}

/** The key that names a conversation for the whole lifetime of one target. */
export function conversationKey(target: ConversationTarget): string {
  return `${target.kind}:${target.targetId}`;
}
