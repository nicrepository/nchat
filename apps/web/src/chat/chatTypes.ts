import type { OwnershipDetails } from "./ownershipApi";
import type { TimelinePosition } from "./messages/messageOrder";
import type { ConfirmedRead, ReadPosition } from "./readCursor";
// ── Chat domain types ────────────────────────────────────────────────────────

export type ChannelType = "public" | "private";

/**
 * The two ordering keys the sidebar sorts a section by (issue #414).
 *
 * `lastMessageAt` is when the newest message of this conversation was
 * persisted, as the server states it, and `null` when there is none. Null is
 * not "unknown" and not "very old": it is what puts a conversation nobody has
 * written in behind every conversation somebody has, however recently it was
 * created. The two fields therefore stay separate instead of collapsing into
 * one `lastMessageAt ?? createdAt`, which would let a brand-new empty
 * conversation outrank an active one.
 *
 * Both are optional so a payload from a server that predates the fields parses
 * unchanged: such items simply order by name and id, which is what they did
 * before. Neither is ever produced by this client — a browser clock has no
 * standing here.
 */
export interface ConversationActivity {
  /** Server timestamp of the newest persisted message; null when there is none. */
  lastMessageAt?: string | null;
  /** Server creation timestamp; the fallback key for conversations without messages. */
  createdAt?: string | null;
  /** Server-side preference timestamp; null when this user has not pinned the conversation. */
  pinnedAt?: string | null;
}

export interface Channel extends ConversationActivity, ConversationReadProjection {
  id: string;
  name: string;
  type: ChannelType;
  /** Server-derived permission. The forwarding endpoint remains authoritative. */
  canWrite: boolean;
  /**
   * Whether the server would accept a rename of this channel from the current
   * viewer (issue #527). Presentation only: it decides whether the row's action
   * menu offers "Renomear canal", and PATCH /api/chat/channels/{id} re-derives
   * the same decision from the session on every call. Optional so a payload
   * from a server that predates the field parses unchanged, and absent is read
   * as "no".
   */
  canRename?: boolean;
  /**
   * Whether this channel is the workspace's structural general channel
   * (issue #527). It is the server's `is_general`, never a comparison against
   * the visible name: a channel called "Geral" that is not the general one is
   * ordinary, and the general one renamed to anything else is still structural.
   *
   * The row menu reads it to omit rename, mute and leave. The backend refuses
   * all three for it regardless, in SQL.
   */
  isGeneral?: boolean;
  /** This viewer's own notification preference (issue #527). */
  muted?: boolean;
  /**
   * The other, independent half of that preference (issue #136): which events
   * this viewer wants alerts for here. Optional so a payload from a server that
   * predates the field parses unchanged, and anything unrecognised is read as
   * the product default — see {@link conversationNotificationMode}.
   */
  notificationLevel?: ConversationNotificationLevel;
  unreadCount?: number;
  /** True once the unread count includes a message that mentions the current user. */
  hasMentionUnread?: boolean;
  /** How many unread messages mention this user (#1393); absent when the server does not say. */
  unreadMentionCount?: number;
  categoryId?: string;
  categoryName?: string;
}

export interface ChannelCategory {
  id?: string;
  name: string;
  kind: "category" | "uncategorized";
}

export type DMType = "1:1" | "group";

/**
 * The wire values `chat.dm_conversations.type` is allowed to hold.
 *
 * The column is closed by CHECK to exactly these two, so anything else is not a
 * conversation type this build knows how to render — a newer server, a proxy
 * rewriting the payload, or a corrupted response. It is deliberately a lookup
 * and not a default: `value === "group" ? "group" : "1:1"` turns every unknown
 * value into a 1:1, which would hand an unrecognised conversation a profile
 * panel and a request for a counterpart that may not exist.
 */
export function parseDMConversationType(value: unknown): DMType | undefined {
  switch (value) {
    case "direct":
      return "1:1";
    case "group":
      return "group";
    default:
      return undefined;
  }
}

export type AvatarColor = "purple" | "green" | "blue" | "rose" | "amber" | "teal";

export type OnlineStatus = "online" | "away" | "offline";

export interface DMParticipant {
  id: string;
  displayName: string;
  initials: string;
  color: AvatarColor;
  status: OnlineStatus;
}

/**
 * The other participant of a 1:1 DM, as resolved by the server for the current
 * viewer. Present only for `type: "1:1"` conversations whose counterpart could
 * be resolved; groups never carry one. Presence/status is deliberately absent —
 * the backend does not track it, so the UI must not invent it.
 */
export interface DMCounterpart {
  userId: string;
  /** Already resolved server-side: full_name, else display_name, else fallback. */
  displayName: string;
  /** Absent when unset or when the stored URL is not a safe http(s) target. */
  avatarUrl?: string;
}

export interface DMConversation extends ConversationActivity, ConversationReadProjection {
  id: string;
  type: DMType;
  name: string;
  participants: DMParticipant[];
  counterpart?: DMCounterpart;
  /**
   * A group's emoji identity (issue #1026). Absent is Automático: GroupAvatar
   * derives initials from `name`, so nothing derived is ever held here.
   */
  avatarEmoji?: string;
  unreadCount?: number;
  /** True once the unread count includes a message that mentions the current user. */
  hasMentionUnread?: boolean;
  /** How many unread messages mention this user (#1393); absent when the server does not say. */
  unreadMentionCount?: number;
  /** This viewer's own notification preference (issue #527). */
  muted?: boolean;
  /** The level half of that preference (issue #136). Same contract as Channel's. */
  notificationLevel?: ConversationNotificationLevel;
}

/**
 * The level a conversation's alerts are narrowed to, as the server stores it
 * (issue #136). Orthogonal to `muted`.
 */
export type ConversationNotificationLevel = "all" | "mentions_replies";

/**
 * The single state a settings control shows, and the value the canonical
 * endpoint accepts (issue #136).
 *
 * Three modes over two stored dimensions, which is why it is a separate type:
 * `muted` is not a level, and a level is not a mute.
 */
export type ConversationNotificationMode = ConversationNotificationLevel | "muted";

/**
 * Renders one conversation's stored preference as the mode to display.
 *
 * The precedence is the product rule and the server documents it the same way:
 * a mute silences everything, so it wins over whatever level it is hiding.
 *
 * It lives here, in one exported function, because both surfaces need it and
 * the server deliberately does not send the derived value. The sidebar's mute
 * shortcut updates `muted` optimistically and must leave `notificationLevel`
 * alone — that non-destructiveness is the whole point of the issue — so a
 * server-sent mode would be stale the instant a row was toggled, while
 * recomputing it locally on top of one the server also sent would be two
 * authorities for one value.
 *
 * Anything unrecognised, including a missing level from an older server, reads
 * as "all": a level nobody can interpret must not silence a conversation.
 */
export function conversationNotificationMode(conversation: {
  muted?: boolean;
  notificationLevel?: string;
}): ConversationNotificationMode {
  if (conversation.muted) return "muted";
  return conversation.notificationLevel === "mentions_replies" ? "mentions_replies" : "all";
}

/**
 * Splits the canonical DM list into the two sidebar sections it feeds.
 *
 * The only input is `type`, the server-derived discriminator persisted as
 * `chat.dm_conversations.type` (CHECK IN ('direct','group')) — never the title,
 * the avatar, the initials or how many participants happen to be visible.
 *
 * Each known type is matched explicitly and anything else is dropped. The
 * `default` is unreachable for a value that really is a `DMType`, but this
 * function is reachable from JSON that was cast rather than parsed, and an
 * `else` branch would silently file every unknown type under "Mensagens
 * diretas" — the one bucket whose entries get a profile panel. Losing a row the
 * UI cannot classify is the safe failure; misfiling it is not.
 */
export function partitionDMs(dms: DMConversation[]): {
  directs: DMConversation[];
  groups: DMConversation[];
} {
  const directs: DMConversation[] = [];
  const groups: DMConversation[] = [];
  for (const dm of dms) {
    switch (dm.type) {
      case "1:1":
        directs.push(dm);
        break;
      case "group":
        groups.push(dm);
        break;
      default:
        break;
    }
  }
  return { directs, groups };
}

export interface DMCandidate {
  userId: string;
  displayName: string;
}

export interface DirectDMResult {
  conversationId: string;
  created: boolean;
}

// ── Sidebar active selection ─────────────────────────────────────────────────

export type ActiveItem = { kind: "channel"; id: string } | { kind: "dm"; id: string } | null;

// ── Messages ─────────────────────────────────────────────────────────────────

export type MessageKind = "user" | "system";
/**
 * RF-21 adds a third state. `pending_link_scan` is a message the backend
 * accepted and is withholding while Cloudflare URL Scanner decides about the
 * links in it: only its own sender ever receives one, in the create response,
 * and nobody else is shown it until the backend promotes it.
 *
 * It is not a client-side decision. The frontend renders this state; it never
 * infers it, and it cannot clear it.
 */
export type MessageStatus = "active" | "deleted" | "pending_link_scan";

/**
 * How urgently a message asks to be attended to (issue #821), as the author
 * stated it and the server persisted it.
 *
 * It is the author's claim and nothing else: `urgent` grants no authority, and
 * no rule here may read it as one. The client renders and classifies this
 * value; it never infers it and never raises it.
 */
export type MessagePriority = "standard" | "important" | "urgent";

/** The three values the server persists; anything else is not one of them. */
const persistedMessagePriorities = ["standard", "important", "urgent"] as const;

/**
 * Narrows an unknown server value to a MessagePriority.
 *
 * Absent means a chat-service that predates the axis, which is `standard` —
 * the behaviour every message had before it existed.
 *
 * An unrecognised value becomes `standard` too, and that is the fail-closed
 * direction here rather than a separate `unknown` state: the only thing this
 * axis can do is escalate an alert, so a value this build does not understand
 * must never be the one that escalates it. A future server that adds a fourth
 * priority is then heard as an ordinary message by this build, never as an
 * alarm nobody here has reasoned about.
 */
export function normalizeMessagePriority(raw?: unknown): MessagePriority {
  return persistedMessagePriorities.find((priority) => priority === raw) ?? "standard";
}

/**
 * RF-21 link-safety axis, independent of MessageStatus (issue #135).
 *
 * `status` answers "does this message exist for readers". This answers "what is
 * known about the links it carries", and the two are deliberately separate: a
 * published message may carry links the provider could not produce a verdict for,
 * and refusing the message on that was the bug this replaced.
 *
 * - `""` — nothing to say. The message carries no links, or predates the axis.
 * - `"safe"` — every link holds a current clearance.
 * - `"inconclusive"` — at least one scan finished without a usable verdict, and
 *   none was malicious. The message is published normally and its content is
 *   rendered exactly as any other; a notice above it says the automatic preview
 *   could not be loaded. It does **not** mean the link is dangerous, and the copy
 *   must never say so.
 * - `"malicious"` — at least one link was condemned. Reachable on a message that
 *   is already on screen, because a later reconciliation may prove a link
 *   malicious after it was delivered.
 *
 * Nothing in the client decides this value; it is rendered, never inferred. In
 * particular the client never fetches a link to find out — see MessageBubble.
 */
export type MessageLinkSafety = "" | "safe" | "inconclusive" | "malicious" | "unknown";

/**
 * The states the server actually persists. `unknown` is not one of them — it is a
 * local reading, produced by the decoder when the server said something this
 * build does not understand.
 */
const persistedLinkSafetyStates = ["", "safe", "inconclusive", "malicious"] as const;

/**
 * Narrows an unknown server value to a MessageLinkSafety.
 *
 * An unrecognised value becomes `"unknown"`, which authorises nothing — **not**
 * `"inconclusive"`, which would authorise an anchor.
 *
 * That distinction is the whole of CQ-004. "The provider ran a scan and produced
 * no usable verdict" and "this build does not recognise what the server said" are
 * different facts with different safe answers. Collapsing the second into the
 * first meant a future server state — a rollout of a build that knows more than
 * this one — would silently grant clickable links on a state nobody here has
 * reasoned about.
 *
 * The fail-closed direction is a distinct value that no rendering rule admits.
 */
export function normalizeLinkSafety(raw?: unknown): MessageLinkSafety {
  if (raw === undefined || raw === null || raw === "") return "";
  return (persistedLinkSafetyStates as readonly string[]).includes(raw as string)
    ? (raw as MessageLinkSafety)
    : "unknown";
}

/**
 * A quote's `author_display_name` (issue #1099), as HTTP and realtime both send
 * it. Two different absences are kept apart: "" (blank included) is the server
 * saying the author's account no longer exists; undefined is a field that was
 * never sent — a pre-#1099 server, or malformed — which says nothing about
 * the author at all.
 */
export function parseQuoteAuthorDisplayName(raw: unknown): string | undefined {
  return typeof raw === "string" ? raw.trim() : undefined;
}

/**
 * The one place that decides whether a message's links may be drawn as anchors.
 *
 * An allowlist of exactly two states, and it is exported so the bubble, the tests
 * and any future surface all ask the same question rather than each re-deriving
 * it:
 *
 *	safe          checked, cleared            -> anchor
 *	inconclusive  checked, no usable verdict  -> anchor, with the notice
 *	malicious     checked, condemned          -> no anchor
 *	"" (legacy)   never checked               -> no anchor
 *	unknown       not understood by this build -> no anchor
 *
 * Nothing derived from `status` belongs here: a published message is not a
 * verified one.
 */
export function linkSafetyAllowsAnchors(state: MessageLinkSafety | undefined): boolean {
  return state === "safe" || state === "inconclusive";
}

/**
 * What a "Verificar novamente" attempt reports back to the UI (issue #135).
 *
 * `state` is the message's authoritative link-safety state afterwards, and
 * `retryAfterSeconds` is how long the server's own cooldown runs — the UI
 * disables the button for that long rather than offering an action it knows will
 * be refused. A failed attempt rejects rather than resolving to this, so both
 * fields are always present.
 */
export interface LinkSafetyRecheck {
  state: MessageLinkSafety;
  updatedAt: string;
  retryAfterSeconds: number;
}

import type { MessageLink } from "./messageLinks";
import type { WebhookMention } from "./webhookMentions";

export type { LinkPreview, LinkSafety, LinkClick, MessageLink } from "./messageLinks";

export type MessageBodyFormat = "v1" | "v2" | "v3";

export function normalizeBodyFormat(raw?: string): MessageBodyFormat {
  return raw === "v3" ? "v3" : raw === "v2" ? "v2" : "v1";
}

export interface MentionCandidate {
  /** "all" is synthesized client-side (see mentionExtension.tsx) — never fetched from the server. */
  mentionType: "user" | "channel" | "all";
  id: string;
  label: string;
  /** The server has authorized adding this workspace member when the message is sent. */
  willBeAdded?: boolean;
}

export interface MentionTarget {
  kind: "channel" | "dm";
  id: string;
}

/**
 * The server-generated conversation events a system message can describe
 * (issue #527, extended by issue #685). A closed set: an event this build
 * does not know is rendered as nothing rather than guessed at.
 */
export type ConversationEventType =
  | "conversation_renamed"
  | "conversation_member_left"
  | "conversation_created"
  | "conversation_archived"
  | "conversation_member_added"
  | "conversation_member_removed"
  | "call_started"
  | "call_ended"
  | "meeting_scheduled";

/**
 * The minimal portrait of a member.added/member.removed target: an id (the
 * authority — "is this me?") and a display name resolved once, server-side,
 * at write time. Unlike the actor (always the message's own sender), a
 * target has no other field to be resolved from, and this client never
 * fetches a profile by id on its own — so the name travels here, purely
 * informational, never used to decide anything.
 */
export interface ConversationEventTargetUser {
  userId: string;
  displayName?: string;
}

/**
 * The structured facts a system message carries. Deliberately no actor name —
 * the actor is the message's own sender, resolved through the same authorized
 * projection every other message's sender goes through, so nothing a client
 * sends can put a name here. Every field is present only for the event type
 * it belongs to.
 */
export interface ConversationEventPayload {
  oldName?: string;
  newName?: string;
  targetUsers?: ConversationEventTargetUser[];
  callId?: string;
  callType?: "audio" | "video";
  callDurationSeconds?: number;
  /**
   * meeting_scheduled (issue #1057): the meeting this row anchors a card for.
   * Only the id — the card reads everything else through the authorized
   * meeting read, so the row never becomes a second source of truth.
   */
  meetingId?: string;
}

/**
 * A server answer about one conversation's read state (issue #1082): the
 * unread count, and the read point it is counted from.
 */
export interface ConversationReadState {
  unreadCount: number;
  readThrough: TimelinePosition | null;
  /** Manual mark-as-unread epoch (issue #1316); defaults to 0 when absent. */
  unreadEpoch?: number;
  /**
   * Where the unread messages begin, from a server that derives them from
   * message_seq (issue #1221). Exact whatever the count, which is capped.
   */
  firstUnreadSeq?: string;
  /** How many of the unread mention this user (#1393); absent on older servers. */
  unreadMentionCount?: number;
}

/**
 * Client-only (#1082): the server read state a sidebar row is based on, and
 * when — on this session's request clock — the request that brought it
 * started and its answer arrived.
 */
export interface ServerReadSnapshot extends ConversationReadState {
  startedAt: number;
  receivedAt: number;
}

/** Client-only (#1082): a message announced in realtime, at the tick it arrived. */
export interface RealtimeArrival extends ReadPosition {
  at: number;
  /** It mentions this user (#1393). */
  isMention?: boolean;
}

/** The read state a sidebar row carries (#1082); shared by channels and DMs. */
export interface ConversationReadProjection {
  /**
   * The read state this very payload reported, as the server sent it. Absent
   * from a server without the read cursor.
   */
  readState?: ConversationReadState;
  /**
   * Client-only: the server read state this row is based on. Its read point is
   * the confirmed read frontier — unless `confirmed` is — and never moves back.
   */
  serverRead?: ServerReadSnapshot;
  /**
   * Client-only (#1223): a read point read_cursor.updated confirmed past
   * `serverRead`'s, and is then the confirmed frontier. It came without a
   * count, so the row still counts from `serverRead` until an answer catches up.
   */
  confirmed?: ConfirmedRead;
  /**
   * Client-only (#1223): the greatest read_seq an event stated. Never moves
   * back, whatever the epoch; not evidence that any one message was seen.
   */
  readSeq?: string;
  /** Client-only: when what last moved that frontier arrived. */
  confirmedAt?: number;
  /** Client-only: realtime messages the base may not account for. */
  arrivals?: RealtimeArrival[];
  /**
   * Client-only: the tick from which the row holds an answer it could not
   * settle — refused, or taken as a conservative upper bound. Only an answer
   * to a request started later settles it.
   */
  reconcileAfter?: number;
  /** Client-only: "Marcar como lida" asked for at this tick, not yet answered. */
  markAllSince?: number;
  /**
   * Client-only: the furthest this session has read here, in the timeline's
   * canonical order.
   */
  readThrough?: TimelinePosition;
  /**
   * Client-only: the newest unread message known to mention this user, so that
   * mention can clear once the cursor passes it.
   */
  unreadMention?: ReadPosition;
  /**
   * Client-only: a mention is unread somewhere this client cannot place —
   * restored from the local cache, or reported without a position. Only
   * "nothing unread at all" can clear it.
   */
  unknownMention?: boolean;
}

export type WebhookCardSeverity = "info" | "success" | "warning" | "error";

export interface WebhookAttachmentField {
  label: string;
  value: string;
}

export interface WebhookAttachmentAction {
  type: "link";
  label: string;
  url: string;
}

export interface WebhookAttachment {
  type: "card";
  title?: string;
  severity: WebhookCardSeverity;
  description?: string;
  fields?: WebhookAttachmentField[];
  actions?: WebhookAttachmentAction[];
  footer?: string;
}

export interface Message {
  id: string;
  /** Issue #1221: its place in a timeline ordered by message_seq; else absent. */
  messageSeq?: string;
  /** Server-created side-effect event to reconcile after this message is posted. */
  createdConversationEventId?: string;
  senderId: string;
  senderDisplayName: string;
  senderEmail: string;
  /**
   * The sender's avatar (issue #495). Absent when unset or when the stored
   * URL is not a safe same-origin target — same policy as every other
   * avatarUrl in this module (sidebar counterpart, channel members, group
   * participants, direct profile), applied by the same safeAvatarUrl.
   */
  senderAvatarUrl?: string;
  /** True only when the backend created this message via an incoming webhook (#499). */
  isIntegration?: boolean;
  kind: MessageKind;
  /**
   * Set only on `kind: "system"` (issue #527). The database enforces that
   * pairing, so a user message can never carry one.
   */
  eventType?: ConversationEventType;
  eventPayload?: ConversationEventPayload;
  /** Only present when status is "active". Empty for removed messages. */
  bodyText: string;
  bodyFormat: MessageBodyFormat;
  isRemoved: boolean;
  status: MessageStatus;
  /**
   * RF-21 link-safety state (issue #135). Independent of `status`: an
   * `active` message may be `"inconclusive"`, which is what draws the notice.
   *
   * Optional, and absent means exactly what `""` means — nothing to say about
   * links. That is safe in the only direction that matters: no state, and no
   * state this client does not understand, ever authorises anything. See
   * normalizeLinkSafety, which resolves an unrecognised server value to
   * `"unknown"` — a state that authorises nothing.
   */
  linkSafetyState?: MessageLinkSafety;
  /**
   * Per-link entities (issue #807): what in the body is a link, where it
   * points, what is known about it and what the reader may do with it. The
   * server is the authority; the renderer matches rendered spans against
   * `links[].text` and draws an anchor only where an `href` was sent. Absent
   * means the body has no links this server described, and every URL-looking
   * span renders as literal text.
   */
  links?: MessageLink[];
  deletedAt?: string | null;
  createdAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
  isEdited: boolean;
  editCount: number;
  editedAt?: string;
  reactions: MessageReaction[];
  /** True when the current user favorited this message (RF-06, private per user). */
  isFavorited: boolean;
  /** Server-derived RF-08 snapshot marker; source provenance is intentionally hidden. */
  isForwarded: boolean;
  /**
   * The author asked this message's recipients to confirm receipt (issue #824).
   *
   * Only the flag. Who was asked, who answered and what this reader's own state
   * is are a separate authorised read — see MessageAcknowledgement — so a
   * timeline of a hundred messages does not carry a hundred recipient sets it
   * will never draw.
   *
   * Optional, and absent means exactly what `false` means — this message asked
   * nobody. Same reasoning as linkSafetyState above: the decoder always fills
   * it, and absence is safe in the only direction that matters, since a missing
   * flag can never invent a confirmation request that was never made.
   */
  acknowledgementRequired?: boolean;
  /**
   * The author asked this urgent message to keep reminding its recipients
   * until they confirm, answer, or the reminders run out (issue #825), shown
   * as the "Persistente" notice (issue #846).
   *
   * Optional for the same reason acknowledgementRequired is: absent means
   * exactly what `false` means, and a missing flag can never invent a
   * reminder policy that was never set.
   */
  persistentNotifications?: boolean;
  /**
   * The author's stated priority (issue #821), as this message is rendered
   * (issue #823).
   *
   * Optional, and absent means exactly what `"standard"` means — the behaviour
   * every message had before the axis existed. Both decoders fill it through
   * normalizeMessagePriority, so a value this build does not recognise arrives
   * here as `standard` and draws no badge at all: the only thing this axis can
   * do is raise a reader's attention, so an unknown value must never be the one
   * that raises it.
   *
   * It is the author's claim and grants nothing. Nothing may be authorised,
   * shown or hidden on the strength of it.
   */
  priority?: MessagePriority;
  /** Immediate parent preview for RF-07 quote-reply. One level only. */
  quoted?: QuotedMessage;
  /** RF-09 cross-target reference, resolved for the current reader. */
  reference?: MessageReference;
  /**
   * RF-32 files bound to this message. Absent for every message that carries
   * none, and withheld entirely for a removed one.
   *
   * The element type is ChannelAttachment, the same shape the details panel
   * lists, so AttachmentThumbnail, AttachmentVideo and useAttachmentPreview
   * work here unchanged and the scan gates are not written a second time.
   */
  attachments?: ChannelAttachment[];
  /** Structured rich cards sent by an incoming webhook (issue #1322). */
  webhookAttachments?: WebhookAttachment[];
  /** Server-validated mentions carried by an incoming webhook message (issue #1341). */
  webhookMentions?: WebhookMention[];
}

/**
 * One recipient's answer to a message that asked for explicit confirmation
 * (issue #824, policy from #820).
 *
 * `pending` is the only unresolved state; the other four are terminal and none
 * of them returns to it. The server owns every transition — this client renders
 * the state it is given and never infers one.
 *
 * It is deliberately a different axis from reading and from delivery. #820
 * states the separation as DELIVERED != READ != ACKNOWLEDGED, so nothing that
 * marks a conversation read, scrolls it into view or receives it over the socket
 * may produce one of these.
 */
export type MessageAcknowledgementState =
  | "pending"
  | "acknowledged"
  | "responded"
  | "expired"
  | "cancelled";

/** The states the server persists, used to narrow an unknown response value. */
const persistedAcknowledgementStates = [
  "pending",
  "acknowledged",
  "responded",
  "expired",
  "cancelled",
] as const;

/**
 * Narrows a server value to a MessageAcknowledgementState, or to `undefined`
 * for "this message never asked this reader anything" — which is what the
 * server sends as an empty string, and what the sender of a message always gets.
 *
 * An unrecognised value also becomes `undefined`: a state this build does not
 * understand must not be rendered as pending, which is the one state that offers
 * an action.
 */
export function normalizeAcknowledgementState(
  value: unknown,
): MessageAcknowledgementState | undefined {
  return persistedAcknowledgementStates.find((state) => state === value);
}

/**
 * How one message's acknowledgement stands, as the reader asking is allowed to
 * see it.
 *
 * Every terminal state is counted separately because they do not mean the same
 * thing to the person who asked: a reply, a withdrawal and a deadline that
 * passed all stop a request being pending. The counts are the server's; this
 * client never recomputes them from a partial recipient list.
 */
export interface MessageAcknowledgement {
  messageId: string;
  /** The message's own flag. False means nobody was asked and every count is 0. */
  required: boolean;
  total: number;
  pending: number;
  acknowledged: number;
  responded: number;
  expired: number;
  cancelled: number;
  /**
   * The reader's own state, absent when this message never asked them — its
   * sender, or somebody who joined after it was sent. Absent is not a state.
   */
  viewerState?: MessageAcknowledgementState;
  /**
   * Per-recipient detail, present only when the server chose to send it. The
   * server decides that; this client never infers the authorisation, and never
   * hides an unauthorised answer with CSS.
   */
  recipients?: MessageAcknowledgementRecipient[];
}

export interface MessageAcknowledgementRecipient {
  recipientId: string;
  state: MessageAcknowledgementState;
  /** When this recipient stopped being pending; absent while they still are. */
  resolvedAt?: string;
}

export interface MessageEditHistoryEntry {
  body: string;
  bodyFormat: number;
  versionedAt: string;
}

export interface MessageReaction {
  emoji: string;
  count: number;
  reactedByMe: boolean;
  /**
   * A bounded prefix of the people behind `count` (issue #496) — enough to name
   * the two the tooltip spells out, whoever the reader is. The rest are
   * summarised from `count`, so this is never the whole set.
   */
  users: ReactionUser[];
}

/** The only identity a reaction carries: who, and what to call them. */
export interface ReactionUser {
  userId: string;
  displayName: string;
}

/**
 * The named reactors of one aggregate (issue #496), from either transport.
 *
 * Defensive because it renders straight into a tooltip other people read: an
 * entry without both an id and a name is dropped rather than shown as an empty
 * label, and a server that sends no users at all yields an empty list, which the
 * formatter reads as "count only".
 */
export function parseReactionUsers(value: unknown): ReactionUser[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isReactionUserResponse).map((user) => ({
    userId: user.user_id,
    displayName: user.display_name,
  }));
}

function isReactionUserResponse(
  value: unknown,
): value is { user_id: string; display_name: string } {
  if (typeof value !== "object" || value === null) return false;
  const user = value as Record<string, unknown>;
  return (
    typeof user.user_id === "string" &&
    user.user_id !== "" &&
    typeof user.display_name === "string" &&
    user.display_name !== ""
  );
}

export interface QuotedMessage {
  id: string;
  authorId: string;
  /** Empty when the original message is removed or inaccessible. */
  bodyText: string;
  bodyFormat: MessageBodyFormat;
  isRemoved: boolean;
  deletedAt: string | null;
  createdAt: string;
  updatedAt?: string;
  /**
   * The quoted message's own link-safety marker (issue #135, CQ-002). The
   * server already withholds `bodyText` when this is "malicious"; this is what
   * lets the quote say why instead of rendering an empty block.
   */
  linkSafetyState: MessageLinkSafety;
  /**
   * The quoted author's name as the server projects it (issue #1099), so the
   * quote can say who wrote it without the original being loaded. Undefined
   * when the server did not send one.
   */
  authorDisplayName?: string;
}

export type MessageReference =
  | { available: false }
  | {
      available: true;
      messageId: string;
      targetType: "channel" | "dm";
      targetId: string;
      targetLabel: string;
      authorDisplayName: string;
      bodyText: string;
      bodyFormat: MessageBodyFormat;
      createdAt: string;
      updatedAt?: string;
      linkSafetyState: MessageLinkSafety;
    };

export interface MessagePage {
  messages: Message[];
  /** Opaque cursor; non-empty when an older page is available. */
  nextCursor: string;
}

export type MessageSecuritySnapshot =
  | { messageId: string; available: false }
  | {
      messageId: string;
      available: true;
      status: MessageStatus;
      linkSafetyState: MessageLinkSafety;
      updatedAt: string;
      /** The authoritative per-link state (issue #807); absent when the message has no links. */
      links?: MessageLink[];
      quoted?: {
        messageId: string;
        status: MessageStatus;
        linkSafetyState: MessageLinkSafety;
        updatedAt: string;
      };
    };

// ── Favorites (RF-06) ────────────────────────────────────────────────────────

export interface FavoriteItem {
  message: Message;
  /** Non-empty when the message belongs to a channel. */
  channelId: string;
  /** Non-empty when the message belongs to a DM conversation. */
  dmConversationId: string;
  favoritedAt: string; // ISO 8601
}

export interface FavoritesPage {
  favorites: FavoriteItem[];
  /** Opaque cursor; non-empty when an older page is available. */
  nextCursor: string;
}

// ── Pins (RF-05) ─────────────────────────────────────────────────────────────

export interface PinnedItem {
  message: Message;
  /** User who pinned the message. */
  pinnedByUserId: string;
  pinnedAt: string; // ISO 8601
}

// ── Channel details panel (issue #435) ───────────────────────────────────────

export type ChannelMemberRole = "member" | "moderator";

/**
 * One member of a channel, as the details panel renders them.
 *
 * `presence` is what the server asserts about this member. Every entry the
 * server puts in `onlineMembers` carries "online"; the field is kept rather
 * than implied so the client can verify the claim instead of trusting the
 * list's name. It is absent when the server states nothing — never defaulted
 * to a status the backend did not send.
 *
 * `role` is the channel role, the only complementary attribute the domain has:
 * there is no job title or department anywhere in auth.users.
 */
export interface ChannelMemberProfile {
  userId: string;
  displayName: string;
  /** Absent when unset or when the stored URL is not a safe same-origin target. */
  avatarUrl?: string;
  role: ChannelMemberRole;
  presence?: OnlineStatus;
}

/**
 * The channel-details payload.
 *
 * The three member figures are independent and none is derived from another:
 *  - `memberCount` is every active member of the channel, online or not — the
 *    channel's size, which does not change when someone disconnects;
 *  - `onlineCount` is how many of those are online right now, and may exceed
 *    `onlineMembers.length` when more are online than the preview shows;
 *  - `onlineMembers` is the capped preview, filtered by presence server-side
 *    *before* the limit is applied, so an offline member never takes a slot
 *    from an online one.
 *
 * `description` and `creatorDisplayName` are the "Sobre" block's metadata
 * (issue #894) and both can genuinely be absent:
 *  - `description` is "" for a conversation nobody has described, including
 *    every one created before the column existed. The panel renders its empty
 *    state, which is the truth rather than a placeholder;
 *  - `creatorDisplayName` is absent when the server could not resolve a
 *    historically trustworthy identity — no recorded creator, or an account
 *    that is deleted or no longer in this workspace. The panel renders a
 *    neutral state.
 *
 * There is deliberately no creator id. The server does not send one, nothing
 * here navigates to the creator, and a field holding a UUID is how a UUID ends
 * up on screen as a fallback for the name that was missing.
 */
export interface ChannelDetails {
  ownership?: OwnershipDetails;
  id: string;
  slug: string;
  name: string;
  type: ChannelType;
  description: string;
  creatorDisplayName?: string;
  createdAt: string; // ISO 8601
  memberCount: number;
  onlineCount: number;
  onlineMembers: ChannelMemberProfile[];
  /** Access-based add capability; absent from an older server means false. */
  canAddMembers?: boolean;
  /**
   * Legacy administrative channel-membership capability.
   *
   * A rendering hint, never a control: `POST .../members` re-derives the same
   * decision from the session on every call, so hiding the action protects
   * nobody and showing it grants nothing. It is normalized with a strict
   * `=== true`, so an absent or malformed field leaves it false — a server that
   * predates this field hides the action rather than enabling it.
   */
  canManageMembers: boolean;
  /**
   * Whether the server would let this caller remove another member
   * (issue #469).
   *
   * A second field rather than a reading of `canManageMembers`, even though a
   * channel evaluates both from the same predicate today. They answer
   * different questions, the panel asks them separately, and a group already
   * answers them differently — inferring one from the other is how a control
   * ends up offered where the write path refuses it. Normalized with the same
   * strict `=== true`, and the DELETE re-derives the real decision regardless.
   */
  canRemoveMembers: boolean;
}

/**
 * One row of a channel's administrable membership (issue #469).
 *
 * Deliberately without `presence`: this list says who belongs, and whether
 * they are connected is the realtime store's answer — the same store every
 * other surface reads. A presence field here would be a second, staler one.
 */
export interface ChannelRosterMember {
  userId: string;
  displayName: string;
  /** Absent when unset or when the stored URL is not a safe same-origin target. */
  avatarUrl?: string;
  role: ChannelMemberRole;
}

/**
 * A channel's authoritative membership: `chat.channel_members`, which is both
 * the population shown to readers and the population member actions act on.
 *
 * It is not `ChannelDetails.onlineMembers` and cannot be derived from it: that
 * array is filtered by presence inside the query, so it never contains an
 * offline member and would hide exactly the people an administrator most needs
 * to act on. `memberCount` is the whole membership and `members` the capped
 * page of it, the same relationship every other paged surface here has.
 *
 * `nextCursor` continues the stable name/user-id ordering without deriving the
 * total from the current page.
 */
export interface ChannelRoster {
  memberCount: number;
  members: ChannelRosterMember[];
  nextCursor?: string;
}

// ── Add members (issue #398) ─────────────────────────────────────────────────

/**
 * What one add-members call actually changed, as the server reports it.
 *
 * `added` and `alreadyMembers` are separate so a retry stays legible: repeating
 * an identical request reports the same people under `alreadyMembers` and adds
 * nothing, which is neither a fresh success nor a failure.
 *
 * `memberCount` is the authoritative post-commit total. The panel sets its
 * counter from it rather than incrementing a local number, so a concurrent add
 * by someone else does not leave the two views disagreeing.
 */
export interface AddMembersResult {
  added: number;
  alreadyMembers: number;
  memberCount: number;
}

/**
 * One participant of a group conversation, as the details panel renders them.
 *
 * Deliberately without a role: chat.dm_members.role is closed by CHECK to
 * 'member', so a group has no role to show. `presence` is decoration — it says
 * whether this participant is connected and never decides whether they appear.
 */
export interface GroupParticipantProfile {
  userId: string;
  displayName: string;
  /** Absent when unset or when the stored URL is not a safe same-origin target. */
  avatarUrl?: string;
  presence?: OnlineStatus;
}

/**
 * The group-details payload.
 *
 * A group is a `chat.dm_conversations` row of type 'group', not a channel, so
 * this carries no visibility, slug or category — the domain has none of them
 * for conversations and none is invented here.
 *
 * `description` and `creatorDisplayName` mean exactly what ChannelDetails'
 * do, including how each is absent: a conversation is a conversation, and the
 * "Sobre" block asks it the same questions whichever aggregate it lives in.
 *
 * `participantCount` is every active participant and is never
 * `participants.length`: that array is a capped preview.
 */
export interface GroupDetails {
  ownership?: OwnershipDetails;
  id: string;
  name: string;
  description: string;
  creatorDisplayName?: string;
  createdAt: string; // ISO 8601
  participantCount: number;
  participants: GroupParticipantProfile[];
  /** Same meaning and the same strict normalization as ChannelDetails' (issue #398). */
  canManageMembers: boolean;
  /**
   * Whether the server would let this caller remove another participant
   * (issue #469).
   *
   * In a group this is genuinely not `canManageMembers`: adding is open to
   * every participant, while removing is the creator's alone — a group has no
   * role to consult, since chat.dm_members.role is closed to 'member'. Reading
   * the add capability as the removal one would put a control in front of
   * every participant that the server refuses for all but one caller.
   */
  canRemoveMembers: boolean;
}

/**
 * The other participant of a 1:1 DM, as the profile panel renders them
 * (issue #443).
 *
 * Every field beyond `userId` and `displayName` is optional because every one
 * of them can genuinely be missing, and absent means absent:
 *  - `avatarUrl` is dropped when unset or when the stored URL is not a safe
 *    same-origin target, and the initials fallback renders;
 *  - `presence` is absent when the server does not track it, which the panel
 *    must not read as "offline";
 *  - `email` is absent when the server did not send one;
 *  - `jobTitle`, `department` and `timezone` have no column anywhere in the
 *    domain today, so the server never sends them. They are declared because
 *    they are the prototype's rows and the panel renders "Não informado" for
 *    each — the decision of what the row says lives in one place, and the day a
 *    column exists the value flows through with no change here.
 *
 * `timezone` is an IANA name and is validated before use: an unknown or
 * malformed one is treated as missing rather than fed to Intl.
 */
export interface DirectProfile {
  userId: string;
  displayName: string;
  avatarUrl?: string;
  presence?: OnlineStatus;
  /**
   * When the server last published this person as offline, in epoch ms
   * (issue #798). Present only while they are offline.
   */
  lastSeenAt?: number;
  email?: string;
  jobTitle?: string;
  department?: string;
  timezone?: string;
}

/**
 * The 1:1 profile payload.
 *
 * Deliberately not a conversation projection: a direct conversation has no
 * name, no visibility, no participant count and no roster worth showing — it
 * has one other person.
 *
 * `kind` is part of the value rather than a tag the hook adds afterwards. The
 * server states the variant, the client verifies it, and only a verified
 * response can be constructed — so a payload that says "group" can never be
 * relabelled as a profile on its way through. `conversationId` is likewise the
 * value the server sent *after* it was checked against the conversation that
 * was requested, never the request argument echoed back, which is what makes a
 * misrouted response detectable instead of invisible.
 */
export interface DirectDetails {
  kind: "direct";
  conversationId: string;
  profile: DirectProfile;
}

/**
 * What the details panel is describing right now.
 *
 * The three shapes are discriminated by `kind`, mirroring the domain: a
 * channel, a group and a 1:1 conversation are different aggregates with
 * different vocabulary, so the panel switches on the tag rather than on
 * optional fields that only one of them ever populates. In particular the
 * direct variant carries no `participants`, which is what stops a profile
 * panel from ever rendering a two-person roster.
 */
export type ConversationDetails =
  | ({ kind: "channel" } & ChannelDetails)
  | ({ kind: "group" } & GroupDetails)
  // Already tagged by its own client, which validated the tag the server sent
  // instead of asserting one — see DirectDetails.
  | DirectDetails;

/** Scan lifecycle of an attachment. Only "clean" is ever downloadable. */
export type AttachmentStatus = "pending_scan" | "clean" | "rejected";

/**
 * Inline preview lifecycle (RF-31).
 *
 * It is what decides which of three things the UI draws, and the three are
 * deliberately distinguishable:
 *
 * - `pending`: a preview is being produced; show a placeholder and re-read the
 *   metadata later. The upload never waits for this.
 * - `ready`: a preview exists and may be requested. It is still subject to the
 *   attachment's own `status`: nothing that is not `clean` is served.
 * - `unsupported`: there will never be a preview for this content — an expected
 *   absence, not an error.
 * - `failed`: a preview could not be produced. The user sees the same fallback
 *   as `unsupported`; the difference matters to operators, not to the UI.
 *
 * The fallback for the last three is identical and is the whole contract: the
 * file icon and the download action, which never depended on a preview.
 */
export type AttachmentPreviewStatus =
  | "pending"
  | "scanning"
  | "generating"
  | "available"
  | "failed"
  | "blocked"
  | "expired"
  // Transitional aliases accepted in in-memory objects created by an older
  // chat payload during a blue-green rollout. API parsers normalize them.
  | "ready"
  | "unsupported";

export function isPreviewAvailable(status: AttachmentPreviewStatus): boolean {
  return status === "available" || status === "ready";
}

export function isPreviewPending(status: AttachmentPreviewStatus): boolean {
  return status === "pending" || status === "scanning" || status === "generating";
}

/**
 * The explicit, server-authoritative semantic role of an attachment's audio
 * (issue #670). `"voice"` is a composer recording; absent is every other
 * attachment, including an ordinary audio file picked from disk. It is never
 * derived from `filename` or `contentType` anywhere in this codebase — both
 * of those stay exactly what they always were, a rendering hint and nothing
 * more. See parseAudioKind.
 */
export type AudioKind = "voice";

/**
 * Narrows a server value to the one AudioKind this build knows. Anything
 * else — absent, or a value a newer server might one day send — becomes
 * `undefined`, which renders as an ordinary attachment. Under-recognising is
 * the safe direction here: this field only ever selects a presentation, never
 * a permission, so the worst a missed tag costs is a plainer row.
 */
export function parseAudioKind(raw: unknown): AudioKind | undefined {
  return raw === "voice" ? "voice" : undefined;
}

export interface ChannelAttachment {
  id: string;
  filename: string;
  contentType: string;
  /** Plaintext size in bytes. */
  size: number;
  status: AttachmentStatus;
  previewStatus: AttachmentPreviewStatus;
  /**
   * ISO 8601, or empty when the source does not publish one — a message's
   * attachments are dated by the message itself, so chat-service does not
   * repeat the timestamp. Every reader already treats "" as "no date to show".
   */
  createdAt: string;
  /** Present only for a composer recording (issue #670). See AudioKind. */
  audioKind?: AudioKind;
  /**
   * Client-declared recording length in milliseconds, present only alongside
   * `audioKind`. Display only: it is never verified against the decoded
   * audio and must never be used to decide anything beyond what a player
   * shows before the real duration is known from playback.
   */
  durationMs?: number;
}

/**
 * Accepts only the statuses the contract defines. An unknown value degrades to
 * "pending_scan" — the conservative reading, since the UI keys "not
 * downloadable" off anything that is not "clean" and must never promote an
 * unrecognised state to clean.
 *
 * Shared by both clients that parse attachments: file-service's listing
 * (filesApi) and chat-service's message payloads (chatApi). One parser means
 * the two can never disagree about what an unknown status means.
 */
export function parseAttachmentStatus(raw: unknown): AttachmentStatus {
  return raw === "clean" || raw === "rejected" ? raw : "pending_scan";
}

/**
 * Accepts only the four states the preview contract defines. Anything else — an
 * older server that publishes no field at all, or a state this build does not
 * know — degrades to "unsupported", which is the conservative reading: the UI
 * shows the icon and the download action, and never promises a preview that may
 * not exist.
 */
export function parseAttachmentPreviewStatus(raw: unknown): AttachmentPreviewStatus {
  switch (raw) {
    case "pending":
    case "scanning":
    case "generating":
    case "available":
    case "failed":
    case "blocked":
    case "expired":
      return raw;
    case "ready":
      return "available";
    case "unsupported":
      return "blocked";
    default:
      return "blocked";
  }
}

interface MessageAttachmentResponse {
  id?: unknown;
  filename?: unknown;
  content_type?: unknown;
  size?: unknown;
  status?: unknown;
  preview_status?: unknown;
  audio_kind?: unknown;
  duration_ms?: unknown;
}

/**
 * Maps one attachment of a message (RF-32).
 *
 * The wire shape is chat-service's snake_case, and the result is the same
 * ChannelAttachment the details panel renders — which is what lets the timeline
 * reuse AttachmentThumbnail, AttachmentVideo and useAttachmentPreview instead of
 * restating the scan rules. A row without a usable id is dropped rather than
 * rendered as a file nothing can identify.
 *
 * createdAt is empty: a message's attachment is dated by the message.
 */
function parseMessageAttachment(raw: unknown): ChannelAttachment | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const item = raw as MessageAttachmentResponse;
  if (typeof item.id !== "string" || item.id === "") return undefined;
  const audioKind = parseAudioKind(item.audio_kind);
  return {
    id: item.id,
    filename: typeof item.filename === "string" ? item.filename : "",
    contentType: typeof item.content_type === "string" ? item.content_type : "",
    size: typeof item.size === "number" && Number.isFinite(item.size) ? item.size : 0,
    status: parseAttachmentStatus(item.status),
    previewStatus: parseAttachmentPreviewStatus(item.preview_status),
    createdAt: "",
    ...(audioKind ? { audioKind } : {}),
    ...(typeof item.duration_ms === "number" &&
    Number.isFinite(item.duration_ms) &&
    item.duration_ms > 0
      ? { durationMs: item.duration_ms }
      : {}),
  };
}

/**
 * Parses the attachment list of a message payload, from HTTP or from a
 * WebSocket event — one parser, so the two can never describe the same file
 * differently. Anything that is not a usable array yields undefined, which is
 * also what a text-only message and a pre-RF-32 server look like.
 */
export function parseMessageAttachments(raw: unknown): ChannelAttachment[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const attachments = raw
    .map(parseMessageAttachment)
    .filter((attachment): attachment is ChannelAttachment => attachment !== undefined);
  return attachments.length > 0 ? attachments : undefined;
}
