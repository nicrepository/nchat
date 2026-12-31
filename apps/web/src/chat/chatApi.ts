import { parseOwnership } from "./ownershipApi";
/**
 * Chat API client.
 *
 * Fetches sidebar data from GET /api/chat/sidebar using authenticatedFetch.
 * Tokens are never stored or passed via URL; auth is handled by the existing
 * session/cookie mechanism in authenticatedFetch.
 *
 * chatFixtures.ts is TEST-ONLY and must never be imported here.
 * User-scoped data is never cached across calls. The immutable, non-sensitive
 * reaction allowlist is the sole exception and is deduplicated for the app lifetime.
 */

import { authenticatedFetch, type RequestSender } from "../lib/authClient";
import { safeAvatarUrl } from "./avatarUrl";
import { parseMessageLinks } from "./messageLinks";
import { parseWebhookAttachments } from "./webhookAttachments";
import { parseWebhookMentions } from "./webhookMentions";
import { parseMessageSeq } from "./messages/messageOrder";
import { isOpaqueToken } from "./pendingExposurePersistence";
import { isUnreadEpoch, parseReadThrough } from "./readCursor";
import { readTargetKey } from "./readCursorWriter";
import { ApiRequestError, apiFetch } from "../lib/api";
import { onAuthChange } from "../lib/authSession";
import {
  normalizeAcknowledgementState,
  normalizeBodyFormat,
  normalizeLinkSafety,
  normalizeMessagePriority,
  parseDMConversationType,
  parseMessageAttachments,
  parseQuoteAuthorDisplayName,
  parseReactionUsers,
  type AddMembersResult,
  type Channel,
  type ChannelCategory,
  type ChannelDetails,
  type ChannelMemberProfile,
  type ChannelRoster,
  type ChannelRosterMember,
  type ConversationNotificationLevel,
  type ConversationNotificationMode,
  type GroupDetails,
  type GroupParticipantProfile,
  type DMCandidate,
  type DirectDetails,
  type DirectDMResult,
  type MessageBodyFormat,
  type LinkSafetyRecheck,
  type MentionCandidate,
  type MentionTarget,
  type DMConversation,
  type DMType,
  type FavoriteItem,
  type FavoritesPage,
  type Message,
  type MessageAcknowledgement,
  type MessageAcknowledgementRecipient,
  type MessageEditHistoryEntry,
  type MessagePage,
  type MessagePriority,
  type MessageSecuritySnapshot,
  type PinnedItem,
  type ConversationEventPayload,
  type ConversationEventTargetUser,
  type ConversationEventType,
  type ConversationReadState,
} from "./chatTypes";

const CHAT_BASE = import.meta.env.VITE_CHAT_API_BASE_URL ?? "/api/chat";

// Temporary compatibility export for callers and tests that imported the
// normalizer from this module before it became a shared boundary.
export { safeAvatarUrl } from "./avatarUrl";

// ── API response shapes ───────────────────────────────────────────────────────

interface SidebarChannelResponse {
  id: string;
  slug: string;
  display_name: string;
  type: "public" | "private";
  is_general: boolean;
  /** Optional only while pre-RF-08 sidebar responses remain in rolling deploys. */
  can_write?: unknown;
  /**
   * Whether the server would accept a rename from this caller (issue #527).
   * Absent on a server that predates the field, which is read as "no": hiding
   * an action is the safe failure, offering one that 403s is not.
   */
  can_rename?: unknown;
  /** This viewer's own notification preference (issue #527). */
  muted?: unknown;
  /** The level half of that preference (issue #136); absent on older servers. */
  notification_level?: unknown;
  /** Validated as `unknown`: absent on pre-#414 responses, null when empty. */
  created_at?: unknown;
  last_message_at?: unknown;
  pinned_at?: unknown;
  unread_count?: unknown;
  /** Issue #1393: see ReadStateResponse. */
  unread_mention_count?: unknown;
  /** Issue #1082: the point unread_count is counted from; absent on older servers. */
  read_through?: unknown;
  /** Issue #1364: what individual exposure is recorded under; absent while it is off. */
  exposure_context?: unknown;
}

interface SidebarDMCounterpartResponse {
  user_id?: unknown;
  display_name?: unknown;
  avatar_url?: unknown;
}

interface SidebarDMResponse {
  id: string;
  /** Declared as the two documented values; validated as `unknown` anyway. */
  type?: unknown;
  name: string;
  /** Absent on group DMs and on pre-counterpart server responses. */
  counterpart?: SidebarDMCounterpartResponse;
  /** A group's emoji identity (issue #1026); absent when Automático. */
  avatar_emoji?: unknown;
  /** Validated as `unknown`: absent on pre-#414 responses, null when empty. */
  created_at?: unknown;
  last_message_at?: unknown;
  pinned_at?: unknown;
  unread_count?: unknown;
  /** Issue #1393: see ReadStateResponse. */
  unread_mention_count?: unknown;
  /** Issue #1082: see SidebarChannelResponse.read_through. */
  read_through?: unknown;
  /** Issue #1364: see SidebarChannelResponse. */
  exposure_context?: unknown;
  /** This viewer's own notification preference (issue #527). */
  muted?: unknown;
  /** The level half of that preference (issue #136); absent on older servers. */
  notification_level?: unknown;
}

interface SidebarResponse {
  current_user_id: string;
  workspace: {
    id: string;
    name: string;
    slug: string;
    max_upload_bytes?: number;
    max_message_attachments?: number;
    max_message_attachment_bytes?: number;
  };
  channels: SidebarChannelResponse[];
  dm_conversations: SidebarDMResponse[];
  /**
   * The issue #136 rollout gate, as the server reports it. Absent on a server
   * that predates the field, which is read as "off" — the compatible answer.
   */
  conversation_notification_levels_enabled?: unknown;
  /** Issue #1082: the server implements the precise read cursor. */
  precise_read_cursor?: unknown;
  /** Issue #1221: unread, its read points and the timelines are by message_seq. */
  message_seq_unread?: unknown;
  /** Issue #1316: the server implements POST .../unread and unread_epoch. */
  mark_unread?: unknown;
}

interface SidebarEnvelope {
  data: SidebarResponse;
}

interface ChannelCategoryGroupResponse {
  kind: "category" | "uncategorized";
  id?: string;
  name: string;
  position?: number;
  channels: SidebarChannelResponse[];
}

interface ChannelCategoriesEnvelope {
  data: {
    groups: ChannelCategoryGroupResponse[];
  };
}

interface DMCandidateEnvelope {
  data: { candidates: Array<{ user_id: string; display_name: string }> };
}

interface DirectDMEnvelope {
  data: { conversation_id: string; created: boolean };
}

interface GroupDMEnvelope {
  data: { conversation_id: string };
}

interface CreateChannelEnvelope {
  data: {
    id: string;
    slug: string;
    display_name: string;
    type: "public" | "private";
    category_id?: string;
  };
}

/**
 * The rename response (issue #527): the unchanged id and the persisted name.
 * Deliberately narrower than the creation envelope — a rename says nothing about
 * the slug, the type or the category, because it changes none of them.
 */
interface RenameChannelEnvelope {
  data: { id: string; display_name: string };
}

/** The group rename response: the unchanged id and the persisted title. */
interface RenameGroupEnvelope {
  data: { id: string; title: string };
}

interface AllowedReactionEmojisEnvelope {
  data: { emojis: unknown };
}

let allowedReactionEmojisRequest: Promise<string[]> | null = null;

export function resetAllowedReactionEmojisCache(): void {
  allowedReactionEmojisRequest = null;
}

// ponytail: authSession already owns session-change notifications; reuse it
// instead of adding chat-specific logout plumbing.
onAuthChange(resetAllowedReactionEmojisCache);

// ── Internal fetch (no cross-request caching) ─────────────────────────────────

async function fetchSidebar(): Promise<SidebarResponse> {
  const res = await authenticatedFetch<SidebarEnvelope>(`${CHAT_BASE}/sidebar`, {
    method: "GET",
  });
  return res.data;
}

async function fetchChannelCategories(): Promise<{ groups: ChannelCategoryGroupResponse[] }> {
  const res = await authenticatedFetch<ChannelCategoriesEnvelope>(
    `${CHAT_BASE}/channel-categories`,
    { method: "GET" },
  );
  return res.data;
}

/**
 * Keeps a sidebar ordering timestamp only when the server really sent one
 * (issue #414).
 *
 * Anything that is not a non-empty string — null, absent, a number, an object —
 * becomes `null`, which the comparator reads as "no such instant". The value is
 * not parsed here: `Date.parse` is applied at comparison time, where an
 * unparseable string is handled by the same rule as a missing one. Substituting
 * a client-side clock for a value the server did not send is exactly what this
 * field must never do.
 */
function sidebarTimestamp(raw: unknown): string | null {
  return typeof raw === "string" && raw !== "" ? raw : null;
}

function mapSidebarChannel(ch: SidebarChannelResponse): Channel {
  const pinnedAt = sidebarTimestamp(ch.pinned_at);
  return {
    id: ch.id,
    name: ch.display_name || ch.slug,
    type: ch.type,
    canWrite: ch.can_write === true,
    // Strict equality, like can_write: anything that is not an explicit `true`
    // — absent, null, a truthy string from a proxy that rewrote the payload —
    // is "no". The PATCH re-derives the decision regardless.
    canRename: ch.can_rename === true,
    // Structural identity, from the server's own column. Strict equality like
    // the capabilities above: anything that is not an explicit `true` is "no".
    isGeneral: ch.is_general === true,
    muted: ch.muted === true,
    notificationLevel: parseNotificationLevel(ch.notification_level),
    createdAt: sidebarTimestamp(ch.created_at),
    lastMessageAt: sidebarTimestamp(ch.last_message_at),
    ...(pinnedAt ? { pinnedAt } : {}),
    ...(isUnreadCount(ch.unread_count) ? { unreadCount: ch.unread_count } : {}),
    ...readStateFieldOf(ch),
  };
}

/**
 * Reads the conversation notification level off the wire (issue #136).
 *
 * Only the one non-default value is recognised; everything else — absent, null,
 * a level a newer server added, a string a proxy rewrote — becomes "all". That
 * is the same strictness `muted` and `can_write` are parsed with, and it fails
 * in the direction that keeps a conversation audible: a level this build cannot
 * interpret must not silence anything.
 */
function parseNotificationLevel(value: unknown): ConversationNotificationLevel {
  return value === "mentions_replies" ? "mentions_replies" : "all";
}

function isUnreadCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** The read-state fields every server answer about a conversation shares. */
interface ReadStateResponse {
  unread_count?: unknown;
  /** Issue #1393: how many of them mention the viewer; absent on older servers. */
  unread_mention_count?: unknown;
  read_through?: unknown;
  unread_epoch?: unknown;
  first_unread_seq?: unknown;
}

function parseUnreadEpoch(value: unknown): number | null | undefined {
  if (value === undefined) return null;
  return isUnreadEpoch(value) ? value : undefined;
}

/**
 * The read state a server answer carries (issue #1082), or undefined from a
 * server that sends none — its count is then all there is, and a malformed
 * point is never taken for one.
 */
function readStateOf(raw: ReadStateResponse): ConversationReadState | undefined {
  const readThrough = parseReadThrough(raw.read_through);
  const unreadEpoch = parseUnreadEpoch(raw.unread_epoch);
  if (readThrough === undefined || unreadEpoch === undefined || !isUnreadCount(raw.unread_count)) {
    return undefined;
  }
  const firstUnreadSeq = parseMessageSeq(raw.first_unread_seq);
  return {
    unreadCount: raw.unread_count,
    readThrough,
    ...(unreadEpoch === null ? {} : { unreadEpoch }),
    ...(firstUnreadSeq === undefined ? {} : { firstUnreadSeq }),
    ...(isUnreadCount(raw.unread_mention_count)
      ? { unreadMentionCount: raw.unread_mention_count }
      : {}),
  };
}

/** Spread into a sidebar row: present only when this server sent a read state. */
function readStateFieldOf(raw: ReadStateResponse): { readState?: ConversationReadState } {
  const readState = readStateOf(raw);
  return readState ? { readState } : {};
}

/**
 * A counterpart is only usable when the server sent both an ID and a name;
 * anything partial is dropped so the UI falls back to `name` + initials rather
 * than rendering a half-built identity. Servers that predate the counterpart
 * field simply yield undefined.
 */
function mapSidebarCounterpart(raw: SidebarDMCounterpartResponse | undefined) {
  if (!raw || typeof raw.user_id !== "string" || typeof raw.display_name !== "string") {
    return undefined;
  }
  if (raw.user_id === "" || raw.display_name === "") return undefined;
  return {
    userId: raw.user_id,
    displayName: raw.display_name,
    avatarUrl: safeAvatarUrl(raw.avatar_url),
  };
}

/**
 * Maps one sidebar conversation, or drops it.
 *
 * A conversation whose `type` this build does not recognise is not rendered at
 * all. The alternative — treating "anything that is not a group" as a 1:1 — is
 * what a `?:` here would mean, and it is actively unsafe: a 1:1 is the variant
 * that gets a profile control and a request for a counterpart, so an unknown
 * type would be handed a panel describing a person the conversation may not
 * have.
 *
 * Dropping the single row rather than failing the whole payload matches the
 * other list parsers in this file (channel members, group participants): the
 * sidebar is a list of independent items, and one unrecognised conversation is
 * no reason to leave the user without the rest of theirs.
 */
function mapSidebarDM(dm: SidebarDMResponse): DMConversation | undefined {
  const type = parseDMConversationType(dm.type);
  if (type === undefined) return undefined;
  const pinnedAt = sidebarTimestamp(dm.pinned_at);
  return {
    id: dm.id,
    type,
    name: dm.name,
    participants: [],
    counterpart: type === "group" ? undefined : mapSidebarCounterpart(dm.counterpart),
    ...groupAvatarEmoji(type, dm.avatar_emoji),
    createdAt: sidebarTimestamp(dm.created_at),
    lastMessageAt: sidebarTimestamp(dm.last_message_at),
    muted: dm.muted === true,
    notificationLevel: parseNotificationLevel(dm.notification_level),
    ...(pinnedAt ? { pinnedAt } : {}),
    ...(isUnreadCount(dm.unread_count) ? { unreadCount: dm.unread_count } : {}),
    ...readStateFieldOf(dm),
  };
}

/**
 * A group's emoji, when the server sent one. Only groups have an identity, and
 * anything that is not a non-empty string reads as Automático. It is rendered
 * as a text node, never markup; the server's catalog check is the boundary.
 */
function groupAvatarEmoji(type: DMType, raw: unknown): { avatarEmoji?: string } {
  return type === "group" && typeof raw === "string" && raw !== "" ? { avatarEmoji: raw } : {};
}

function mapSidebarDMs(raw: SidebarDMResponse[] | undefined): DMConversation[] {
  return (raw ?? []).map(mapSidebarDM).filter((dm): dm is DMConversation => dm !== undefined);
}

// ── Exported API ──────────────────────────────────────────────────────────────

export async function fetchChannels(): Promise<Channel[]> {
  const [sidebar, categoriesRes] = await Promise.all([fetchSidebar(), fetchChannelCategories()]);

  const channels: Channel[] = [];
  for (const group of categoriesRes.groups ?? []) {
    const groupChannels = (group.channels ?? []).map((ch) => ({
      ...mapSidebarChannel(ch),
      categoryId: group.id,
      categoryName: group.name,
    }));
    channels.push(...groupChannels);
  }

  const groupedChannelIds = new Set(channels.map((ch) => ch.id));
  const flatChannels = (sidebar.channels ?? []).map(mapSidebarChannel);
  for (const ch of flatChannels) {
    if (!groupedChannelIds.has(ch.id)) {
      channels.push({
        ...ch,
        categoryId: undefined,
        categoryName: "Geral",
      });
    }
  }

  return channels;
}

export async function fetchDMs(): Promise<DMConversation[]> {
  const sidebar = await fetchSidebar();
  return mapSidebarDMs(sidebar.dm_conversations);
}

/**
 * Files one channel of the grouped listing under its category, on top of the
 * canonical sidebar entry for the same channel.
 *
 * The base is deliberately the flat /api/chat/sidebar entry and never the
 * grouped copy. Both endpoints project the same channel from the same
 * visibility query, but the grouped one is a strictly narrower view — it drops
 * the unread count, which is not authoritative there — so building the result
 * from it silently loses whatever it does not carry. That is exactly how
 * can_rename went missing for categorized channels (issue #527): a
 * server-derived capability existed on the sidebar payload and never reached
 * the rows that came through a category.
 *
 * Taking the canonical entry as the base makes that class of loss structural
 * rather than a thing to remember: a field added to the sidebar payload reaches
 * categorized channels without anyone editing this function.
 *
 * The group is authoritative for exactly one thing, and it is the only thing
 * read from it: where the channel is filed. Nothing else is merged, so this is
 * not a blind spread of two arbitrary objects.
 *
 * The grouped mapping is still the fallback for a channel the sidebar response
 * does not carry — a rolling deploy or a race between the two requests — so an
 * unmatched channel is placed rather than dropped.
 */
function placeInCategory(
  grouped: Channel,
  canonical: Map<string, Channel>,
  group: { id?: string; name: string },
): Channel {
  return {
    ...(canonical.get(grouped.id) ?? grouped),
    categoryId: group.id,
    categoryName: group.name,
  };
}

function exposureContextsOf(sidebar: SidebarResponse): ReadonlyMap<string, string> {
  const rows = [
    ...(sidebar.channels ?? []).map((row) => ({ kind: "channel" as const, row })),
    ...(sidebar.dm_conversations ?? []).map((row) => ({ kind: "dm" as const, row })),
  ];
  const contexts = new Map<string, string>();
  for (const { kind, row } of rows) {
    const context = row.exposure_context;
    if (isOpaqueToken(context)) contexts.set(readTargetKey({ kind, targetId: row.id }), context);
  }
  return contexts;
}

/**
 * Fetches the full sidebar in a single request and returns channels (with category context), DMs, and categories list.
 */
export async function fetchSidebarData(): Promise<{
  currentUserId: string;
  workspaceId: string;
  maxUploadBytes?: number | null;
  maxFiles?: number;
  maxBytes?: number;
  // Optional in the signature for the same reason the limits above are: a
  // caller with a partial fixture reads it as absent, and absent is "off".
  notificationLevelsEnabled?: boolean;
  /**
   * Issue #1082: whether this server implements the precise read cursor. Only
   * then does the client persist reading progressively; absent is "no".
   */
  preciseReadCursor?: boolean;
  /** Issue #1221: whether POST …/read takes positions in message_seq order. */
  messageSeqUnread?: boolean;
  /**
   * Issue #1316: whether this server implements POST .../unread and
   * unread_epoch ordering. Absent is "no".
   */
  markUnread?: boolean;
  /**
   * Issue #1364: the access context of each conversation (readTargetKey) whose
   * individual exposures this server takes. Absent or missing is "none".
   */
  exposureContexts?: ReadonlyMap<string, string>;
  channels: Channel[];
  dms: DMConversation[];
  categories: ChannelCategory[];
}> {
  const [sidebar, categoriesRes] = await Promise.all([fetchSidebar(), fetchChannelCategories()]);

  const categories: ChannelCategory[] = (categoriesRes.groups ?? []).map((group) => ({
    id: group.id,
    name: group.name,
    kind: group.kind,
  }));

  const flatChannels = (sidebar.channels ?? []).map(mapSidebarChannel);
  const canonicalChannels = new Map(flatChannels.map((channel) => [channel.id, channel]));
  const channels: Channel[] = [];
  for (const group of categoriesRes.groups ?? []) {
    const groupChannels = (group.channels ?? []).map((ch) =>
      placeInCategory(mapSidebarChannel(ch), canonicalChannels, group),
    );
    channels.push(...groupChannels);
  }

  const groupedChannelIds = new Set(channels.map((ch) => ch.id));
  for (const ch of flatChannels) {
    if (!groupedChannelIds.has(ch.id)) {
      channels.push({
        ...ch,
        categoryId: undefined,
        categoryName: "Geral",
      });
    }
  }

  const dms = mapSidebarDMs(sidebar.dm_conversations);
  const rawMaxUploadBytes = sidebar.workspace?.max_upload_bytes;
  const rawMaxFiles = sidebar.workspace?.max_message_attachments;
  const rawMaxBytes = sidebar.workspace?.max_message_attachment_bytes;
  return {
    currentUserId: sidebar.current_user_id ?? "",
    workspaceId: sidebar.workspace?.id ?? "",
    maxUploadBytes:
      typeof rawMaxUploadBytes === "number" &&
      Number.isSafeInteger(rawMaxUploadBytes) &&
      rawMaxUploadBytes > 0
        ? rawMaxUploadBytes
        : null,
    maxFiles:
      typeof rawMaxFiles === "number" &&
      Number.isSafeInteger(rawMaxFiles) &&
      rawMaxFiles >= 1 &&
      rawMaxFiles <= 10
        ? rawMaxFiles
        : 1,
    maxBytes:
      typeof rawMaxBytes === "number" && Number.isSafeInteger(rawMaxBytes) && rawMaxBytes > 0
        ? rawMaxBytes
        : Number.MAX_SAFE_INTEGER,
    // Strict equality, like every other capability on this payload: anything
    // that is not an explicit `true` — absent, null, a truthy string from a
    // proxy that rewrote the response — is "off". The server re-derives the
    // same answer on every write, so a client that got this wrong would only
    // change which error it receives (issue #136).
    notificationLevelsEnabled: sidebar.conversation_notification_levels_enabled === true,
    preciseReadCursor: sidebar.precise_read_cursor === true,
    messageSeqUnread: sidebar.message_seq_unread === true,
    markUnread: sidebar.mark_unread === true,
    exposureContexts: exposureContextsOf(sidebar),
    channels,
    dms,
    categories,
  };
}

export async function setSidebarConversationPinned(
  targetType: "channel" | "dm",
  targetId: string,
  pinned: boolean,
): Promise<void> {
  const target =
    targetType === "channel"
      ? `${CHAT_BASE}/channels/${encodeURIComponent(targetId)}/sidebar-pin`
      : `${CHAT_BASE}/dm/${encodeURIComponent(targetId)}/sidebar-pin`;
  await authenticatedFetch(target, { method: pinned ? "POST" : "DELETE" });
}

export type { ConversationReadState } from "./chatTypes";

/**
 * Advances the read cursor to `lastReadMessageId`, or marks the whole
 * conversation read without one. Resolves to the server's read state after the
 * write, or undefined from a server that predates that answer (204).
 *
 * A cursor travels with `read_cursor: "message"`, which a server without the
 * cursor refuses (400) instead of reading the request as "everything is read".
 *
 * `keepalive` lets the request outlive the page (issue #1082): a cursor read
 * just before the tab closes still reaches the server, authenticated like any
 * other call — which is why this is a keepalive fetch and not a beacon.
 *
 * Each call goes out once (CQ-17). On a 401 the client refreshes the token and
 * would send the request again under whatever token the refresh installed —
 * the cookie's account, possibly another user's — and after the caller may
 * have stopped caring. A position belongs to the identity that read it, so
 * that second dispatch is refused here, where every attempt goes out, and
 * rejects with a 401: the caller decides whether to ask again, once it knows
 * whose token is installed. The refresh itself still happens.
 */
function singleAttemptFetch(url: string, init: RequestInit) {
  let dispatched = false;
  const once: RequestSender = (reqUrl, reqInit, reqParse) => {
    if (dispatched) {
      return Promise.reject(new ApiRequestError(401, "replay_refused", "Read cursor not replayed"));
    }
    dispatched = true;
    return apiFetch(reqUrl, reqInit, reqParse);
  };
  return authenticatedFetch<{ data?: ReadStateResponse }>(url, init, undefined, once);
}

export async function markConversationRead(
  targetType: "channel" | "dm",
  targetId: string,
  lastReadMessageId?: string,
  options: { keepalive?: boolean; unreadEpoch?: number; sequenceOrder?: boolean } = {},
): Promise<ConversationReadState | undefined> {
  const target =
    targetType === "channel"
      ? `${CHAT_BASE}/channels/${encodeURIComponent(targetId)}/read`
      : `${CHAT_BASE}/dm/${encodeURIComponent(targetId)}/read`;
  const payload: Record<string, unknown> = {};
  if (lastReadMessageId) {
    payload.last_read_message_id = lastReadMessageId;
    payload.read_cursor = "message";
    // Issue #1221: without it the server reads the position in (created_at, id)
    // order. Only for a server that said it takes it: an older one answers 400.
    if (options.sequenceOrder) payload.read_order = "message_seq";
  }
  if (options.unreadEpoch !== undefined) {
    payload.unread_epoch = options.unreadEpoch;
  }
  const hasBody = Object.keys(payload).length > 0;
  const res = await singleAttemptFetch(target, {
    method: "POST",
    ...(options.keepalive ? { keepalive: true } : {}),
    ...(hasBody
      ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      : {}),
  });
  return res?.data ? readStateOf(res.data) : undefined;
}

/**
 * Records that these messages were individually shown to the caller (issue
 * #1364), under the access context the sidebar gave for the conversation.
 * Resolves on 204, which never says which ids counted. Goes out once per call,
 * for the reason singleAttemptFetch gives.
 */
export async function recordExposures(
  targetType: "channel" | "dm",
  targetId: string,
  context: string,
  messageIds: readonly string[],
  options: { keepalive?: boolean } = {},
): Promise<void> {
  const segment = targetType === "channel" ? "channels" : "dm";
  await singleAttemptFetch(`${CHAT_BASE}/${segment}/${encodeURIComponent(targetId)}/exposures`, {
    method: "POST",
    ...(options.keepalive ? { keepalive: true } : {}),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ exposure_context: context, message_ids: messageIds }),
  });
}

/**
 * Rewinds the read cursor to just before `messageId` (issue #1316). Uses the
 * same single-attempt sender as markConversationRead so a 401 refresh cannot
 * replay the mutation under another account's token.
 */
export async function markConversationUnread(
  targetType: "channel" | "dm",
  targetId: string,
  messageId: string,
): Promise<ConversationReadState | undefined> {
  const target =
    targetType === "channel"
      ? `${CHAT_BASE}/channels/${encodeURIComponent(targetId)}/unread`
      : `${CHAT_BASE}/dm/${encodeURIComponent(targetId)}/unread`;
  const res = await singleAttemptFetch(target, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message_id: messageId }),
  });
  return res?.data ? readStateOf(res.data) : undefined;
}

/**
 * The workspace's effective attachment size limit, in bytes, or null when the
 * server did not publish one (RF-32, issue #458).
 *
 * It rides on the sidebar payload the app already loads rather than on a
 * dedicated request: the value is workspace-scoped policy, and the sidebar —
 * which resolves the workspace from the caller's own session — is where the
 * workspace itself comes from. The limit therefore always belongs to the
 * workspace the session is in, and there is no path by which one workspace's
 * policy can be read for another.
 *
 * A missing, non-integer, zero or negative value returns null rather than a
 * compiled-in default. Substituting one would restate the administrative policy
 * as a number this client invented, and a workspace whose limit is not 250 MiB
 * would then be shown the wrong figure. Null means "unknown", the caller skips
 * its pre-flight check, and file-service — which re-reads the policy on every
 * upload — remains the only thing that decides.
 */
export interface WorkspaceAttachmentLimits {
  maxUploadBytes: number | null;
  maxFiles: number;
  maxBytes: number;
}

export async function searchDMCandidates(
  query: string,
  signal?: AbortSignal,
): Promise<DMCandidate[]> {
  const params = new URLSearchParams({ query: query.trim(), limit: "20" });
  const response = await authenticatedFetch<DMCandidateEnvelope>(
    `${CHAT_BASE}/dm-candidates?${params}`,
    { method: "GET", signal },
  );
  return response.data.candidates.map((candidate) => ({
    userId: candidate.user_id,
    displayName: candidate.display_name,
  }));
}

/**
 * Searches people who can still be added to a channel (issue #398).
 *
 * Contextual on purpose. The workspace-wide search cannot know who is already
 * in this channel, and the details panel's member list is a presence-filtered,
 * capped preview — an offline member is simply not in it. Deciding eligibility
 * from that made existing members show up as selectable. The server excludes
 * current members in SQL, so the answer is complete regardless of what the
 * panel happens to be showing.
 *
 * Only the query and an optional limit are sent; the workspace and the actor
 * come from the session, and the channel is the path.
 */
export async function searchChannelMemberCandidates(
  channelId: string,
  query: string,
  signal?: AbortSignal,
): Promise<DMCandidate[]> {
  const params = new URLSearchParams({ query: query.trim(), limit: "20" });
  const response = await authenticatedFetch<DMCandidateEnvelope>(
    `${CHAT_BASE}/channels/${encodeURIComponent(channelId)}/member-candidates?${params}`,
    { method: "GET", signal },
  );
  return response.data.candidates.map((candidate) => ({
    userId: candidate.user_id,
    displayName: candidate.display_name,
  }));
}

/**
 * Searches people who can still be added to a group (issue #398).
 *
 * The group counterpart, and needed for the same reason with a sharper edge:
 * the group panel shows at most 30 participants, so in a larger group everyone
 * past the 30th was invisible to the client-side exclusion and came back as
 * selectable.
 */
export async function searchGroupParticipantCandidates(
  conversationId: string,
  query: string,
  signal?: AbortSignal,
): Promise<DMCandidate[]> {
  const params = new URLSearchParams({ query: query.trim(), limit: "20" });
  const response = await authenticatedFetch<DMCandidateEnvelope>(
    `${CHAT_BASE}/dm/${encodeURIComponent(conversationId)}/member-candidates?${params}`,
    { method: "GET", signal },
  );
  return response.data.candidates.map((candidate) => ({
    userId: candidate.user_id,
    displayName: candidate.display_name,
  }));
}

export async function getOrCreateDirectDM(
  otherUserId: string,
  signal?: AbortSignal,
): Promise<DirectDMResult> {
  const response = await authenticatedFetch<DirectDMEnvelope>(`${CHAT_BASE}/dms`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ other_user_id: otherUserId }),
    signal,
  });
  return {
    conversationId: response.data.conversation_id,
    created: response.data.created,
  };
}

/**
 * Creates an ad-hoc group DM (RF-02) and returns its conversation ID.
 *
 * Only the other participants are sent: the caller, the workspace and every
 * membership field are derived from the session server-side, and the endpoint
 * rejects them outright. The title is omitted — not sent as an empty string —
 * when it is blank, so the server stores NULL and applies its own fallback name.
 * De-duplication, participant eligibility and the count limits are enforced by
 * chat-service; the shaping done here is for the request body, never a check.
 */
export async function createGroupDM(
  participantUserIds: string[],
  title: string,
  avatarEmoji: string | undefined,
  signal?: AbortSignal,
): Promise<string> {
  const trimmedTitle = title.trim();
  const response = await authenticatedFetch<GroupDMEnvelope>(`${CHAT_BASE}/dms/group`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // Automático sends no identity at all (issue #1026): initials are derived
    // from the name on render, so there is nothing of theirs to persist.
    body: JSON.stringify({
      participant_user_ids: participantUserIds,
      ...(trimmedTitle ? { title: trimmedTitle } : {}),
      ...(avatarEmoji ? { avatar_emoji: avatarEmoji } : {}),
    }),
    signal,
  });
  return response.data.conversation_id;
}

export interface CreateChannelInput {
  slug: string;
  displayName: string;
  type: "public" | "private";
  categoryId?: string;
  /**
   * The invitees of a private channel (issue #1025): people, never roles. The
   * creator is implicit and the server decides every role. Sent only when
   * present, so a public creation carries no list the server would refuse.
   */
  initialMemberIds?: string[];
  /**
   * One key per creation intent, reused by every retry of that same intent so
   * the server returns the channel it already created instead of a second one.
   */
  idempotencyKey?: string;
}

/**
 * Creates a channel (RF-01) and returns it as the sidebar models one.
 *
 * Only caller-owned fields are sent — the channel fields and, for a private
 * channel, the invitees: the workspace, the creator, the
 * general flag and the position are derived from the session server-side, and
 * the endpoint rejects a body that carries them. No role, actor or workspace is
 * ever sent from the browser. The slug is trimmed and lowercased here because
 * the server does the same before matching it against its pattern — this is
 * shaping, never a check. Authorization is not consulted on this side at all: a
 * caller the server refuses gets a 403, which the dialog surfaces as such rather
 * than as a generic failure.
 */
export async function createChannel(
  input: CreateChannelInput,
  signal?: AbortSignal,
): Promise<Channel> {
  const response = await authenticatedFetch<CreateChannelEnvelope>(`${CHAT_BASE}/channels`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : {}),
    },
    body: JSON.stringify({
      slug: input.slug.trim().toLowerCase(),
      display_name: input.displayName.trim(),
      type: input.type,
      category_id: input.categoryId || undefined,
      initial_member_ids: input.initialMemberIds,
    }),
    signal,
  });
  const created = response.data;
  return {
    id: created.id,
    name: created.display_name || created.slug,
    type: created.type,
    // The creator of a channel can write to it, but the sidebar refetch is what
    // makes this authoritative; nothing here is trusted for a write decision.
    canWrite: true,
    categoryId: created.category_id,
  };
}

/**
 * Renames a channel (issue #527).
 *
 * The channel ID and the new name are the whole request. No workspace, no
 * actor, no role, no type and no slug — the endpoint's strict decoder rejects a
 * body that carries any of them, so there is nothing here through which a
 * browser could claim a privilege or aim the write elsewhere.
 *
 * The name is trimmed because the server trims it too; that is shaping, never a
 * check. Authorization is not consulted on this side at all: a caller the
 * server refuses gets a 403, which the dialog surfaces as a refusal rather than
 * as a generic failure.
 *
 * The response's id is returned so the caller can assert what the contract
 * guarantees — a rename keeps the same channel.
 */
export async function renameChannel(
  channelId: string,
  displayName: string,
  signal?: AbortSignal,
): Promise<{ id: string; name: string }> {
  const response = await authenticatedFetch<RenameChannelEnvelope>(
    `${CHAT_BASE}/channels/${encodeURIComponent(channelId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ display_name: displayName.trim() }),
      signal,
    },
  );
  return { id: response.data.id, name: response.data.display_name };
}

/**
 * Silences or restores notifications for one conversation (issue #527).
 *
 * A per-user preference, so the request carries no user: the actor is the
 * session. POST to silence and DELETE to restore, with no body at all — the
 * same shape the sidebar pin uses, and for the same reason. The general channel
 * is refused by the server in SQL; this client never decides that.
 */
export async function setConversationMuted(
  targetType: "channel" | "dm",
  targetId: string,
  muted: boolean,
): Promise<void> {
  const target =
    targetType === "channel"
      ? `${CHAT_BASE}/channels/${encodeURIComponent(targetId)}/mute`
      : `${CHAT_BASE}/dm/${encodeURIComponent(targetId)}/mute`;
  await authenticatedFetch(target, { method: muted ? "POST" : "DELETE" });
}

/**
 * Sets the whole notification preference of one conversation (issue #136).
 *
 * The canonical surface, where the two `/mute` calls above are the sidebar's
 * shortcut for one dimension of it. A per-user preference, so the request
 * carries no user: the actor is the session and the workspace is resolved
 * server-side.
 *
 * PUT with the complete desired state, so sending the same mode twice is the
 * same preference — what a settings select needs when somebody clicks around.
 * The server owns the translation into storage: this client never sends a level
 * and a mute separately, and never learns that a mute is a timestamp.
 *
 * The general channel refuses `muted` server-side, in SQL; this client never
 * decides that.
 */
export async function setConversationNotificationMode(
  targetType: "channel" | "dm",
  targetId: string,
  mode: ConversationNotificationMode,
): Promise<void> {
  const target =
    targetType === "channel"
      ? `${CHAT_BASE}/channels/${encodeURIComponent(targetId)}/notification-preference`
      : `${CHAT_BASE}/dm/${encodeURIComponent(targetId)}/notification-preference`;
  await authenticatedFetch(target, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode }),
  });
}

/**
 * Renames a group conversation (issue #527).
 *
 * Groups only. A 1:1 conversation reaches nothing on the server — the statement
 * behind this requires type = 'group' — so this is never a path by which a DM
 * could be renamed. Authorization is participation, re-derived server-side.
 */
export async function renameGroup(
  conversationId: string,
  title: string,
  signal?: AbortSignal,
): Promise<{ id: string; name: string }> {
  const response = await authenticatedFetch<RenameGroupEnvelope>(
    `${CHAT_BASE}/dm/${encodeURIComponent(conversationId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: title.trim() }),
      signal,
    },
  );
  return { id: response.data.id, name: response.data.title };
}

/**
 * Sets a group's emoji identity, or — with no emoji — returns it to Automático
 * by removing the persisted one (issue #1026). Groups only; authority is the
 * rename's, re-derived server-side, and the emoji is re-validated there.
 */
export async function setGroupAvatarEmoji(
  conversationId: string,
  emoji: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const target = `${CHAT_BASE}/dm/${encodeURIComponent(conversationId)}/avatar`;
  await authenticatedFetch(
    target,
    emoji
      ? {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ emoji }),
          signal,
        }
      : { method: "DELETE", signal },
  );
}

/**
 * Removes the caller's own membership from a channel or a group (issue #527).
 *
 * Self-leave: there is no user in the path and no body, so nothing here can
 * affect anyone else's membership. A 1:1 conversation has no membership to
 * leave and the server refuses it structurally, which is why this client never
 * offers the action for one.
 */
export async function leaveConversation(
  targetType: "channel" | "dm",
  targetId: string,
): Promise<void> {
  const target =
    targetType === "channel"
      ? `${CHAT_BASE}/channels/${encodeURIComponent(targetId)}/membership`
      : `${CHAT_BASE}/dm/${encodeURIComponent(targetId)}/membership`;
  await authenticatedFetch(target, { method: "DELETE" });
}

export async function createChannelCategory(
  name: string,
  signal?: AbortSignal,
): Promise<ChannelCategory> {
  const response = await authenticatedFetch<{ data: { id: string; name: string } }>(
    `${CHAT_BASE}/channel-categories`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name.trim() }),
      signal,
    },
  );
  return {
    id: response.data.id,
    name: response.data.name,
    kind: "category",
  };
}

export function fetchAllowedReactionEmojis(): Promise<string[]> {
  if (!allowedReactionEmojisRequest) {
    const request = authenticatedFetch<AllowedReactionEmojisEnvelope>(
      `${CHAT_BASE}/reactions/allowed-emojis`,
      { method: "GET" },
    ).then((response) => {
      const emojis = response.data.emojis;
      return Array.isArray(emojis)
        ? emojis.filter((emoji): emoji is string => typeof emoji === "string")
        : [];
    });
    allowedReactionEmojisRequest = request;
    void request.catch(() => {
      if (allowedReactionEmojisRequest === request) allowedReactionEmojisRequest = null;
    });
  }
  return allowedReactionEmojisRequest;
}

// ── Message API response shapes ───────────────────────────────────────────────

interface MessageResponse {
  message_seq?: unknown;
  id: string;
  /** Event atomically created as a side effect of this message, on create responses only. */
  created_conversation_event_id?: unknown;
  sender_id: string;
  sender_display_name?: string;
  sender_email?: string;
  /** RF-495. Absent on a pre-#495 server and on a sender with none set. */
  sender_avatar_url?: unknown;
  is_integration?: unknown;
  kind: string;
  /** Structured conversation event, on system messages only (issue #527). */
  event_type?: unknown;
  event_payload?: unknown;
  body_text?: string;
  body_format?: string;
  is_removed?: boolean;
  status: string;
  /** RF-21 link safety (issue #135). Absent on a pre-#135 server. */
  link_safety_state?: unknown;
  /** Issue #807 per-link entities. Absent on a message without links. */
  links?: unknown;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
  edited_at?: string | null;
  edit_count?: number;
  is_edited?: boolean;
  reactions?: Array<{
    emoji: string;
    count: number;
    reacted_by_me: boolean;
    /** Absent on a pre-#496 server; the tooltip then names only the reader. */
    users?: Array<{ user_id?: unknown; display_name?: unknown }>;
  }>;
  is_favorited?: boolean;
  /** Current servers always send this; optionality accepts pre-RF-08 responses. */
  is_forwarded?: unknown;
  quoted?: QuoteResponse;
  reference?: ReferenceResponse;
  /** RF-32. Absent on a text-only message and on any pre-RF-32 server. */
  attachments?: unknown;
  /** Issue #1322 rich cards sent by an incoming webhook. */
  webhook_attachments?: unknown;
  /** Issue #1341 server-validated mentions sent by an incoming webhook. */
  webhook_mentions?: unknown;
  /** Issue #824. Absent on a pre-#824 server, which asked nobody to confirm. */
  acknowledgement_required?: unknown;
  /** Issue #825. Absent on a pre-#825 server, which never reminded anybody. */
  persistent_notifications?: unknown;
  /**
   * Issue #821. Typed unknown because it is classified rather than trusted:
   * normalizeMessagePriority narrows it, and a pre-#821 server sends nothing —
   * which is `standard`, the behaviour every message had before the axis.
   */
  priority?: unknown;
}

interface QuoteResponse {
  id: string;
  author_id: string;
  body?: string;
  body_format?: MessageBodyFormat;
  is_removed?: boolean;
  deleted_at?: string;
  created_at: string;
  updated_at?: string;
  link_safety_state?: string;
  /** Issue #1099. Absent on a pre-#1099 server; parsed, never trusted. */
  author_display_name?: unknown;
}

export interface ReferenceResponse {
  available: boolean;
  message_id?: string;
  target_type?: "channel" | "dm";
  target_id?: string;
  target_label?: string;
  author_display_name?: string;
  body?: string;
  body_format?: MessageBodyFormat;
  created_at?: string;
  updated_at?: string;
  link_safety_state?: string;
}

interface MessageReferenceResolutionsEnvelope {
  data: {
    references: Array<{ message_id: string; reference: ReferenceResponse }>;
  };
}

interface MessageSecuritySnapshotsEnvelope {
  data: {
    snapshots?: Array<{
      message_id?: unknown;
      available?: unknown;
      status?: unknown;
      link_safety_state?: unknown;
      updated_at?: unknown;
      links?: unknown;
      quoted?: {
        message_id?: unknown;
        status?: unknown;
        link_safety_state?: unknown;
        updated_at?: unknown;
      };
    }>;
  };
}

interface FavoriteResponse {
  message: MessageResponse;
  channel_id?: string;
  dm_conversation_id?: string;
  favorited_at: string;
}

interface FavoritesEnvelope {
  data: { favorites: FavoriteResponse[]; next_cursor?: string };
}

interface PinResponse {
  message: MessageResponse;
  pinned_by_user_id: string;
  pinned_at: string;
}

interface PinsEnvelope {
  data: { pins: PinResponse[]; total_count?: number };
}

export type PinTarget = { kind: "channel" | "dm"; id: string };

interface MessageListData {
  messages: MessageResponse[];
  next_cursor?: string;
}

interface MessageListEnvelope {
  data: MessageListData;
}

interface MessageEnvelope {
  data: MessageResponse;
}

interface MessageEditHistoryResponse {
  body: string;
  body_format: string;
  versioned_at: string;
}

interface MessageEditHistoryEnvelope {
  data: { history?: MessageEditHistoryResponse[]; offset?: number };
}

export type MessageEditErrorReason = "forbidden" | "not_found" | "window_expired" | "rate_limited";

export class MessageEditError extends Error {
  readonly status: number;
  readonly reason: MessageEditErrorReason;

  constructor(status: number, reason: MessageEditErrorReason, message: string) {
    super(message);
    this.name = "MessageEditError";
    this.status = status;
    this.reason = reason;
  }
}

interface MentionCandidateResponse {
  type: "user" | "channel";
  id: string;
  label: string;
  will_be_added?: boolean;
}

interface MentionEnvelope {
  data: { users: MentionCandidateResponse[]; channels: MentionCandidateResponse[] };
}

// Fail-safe shape guards for the mentions response: the backend contract can
// drift or return partial data, and a malformed candidate must not crash the
// composer — callers fall back to an empty list instead of throwing.
function isMentionCandidateResponse(value: unknown): value is MentionCandidateResponse {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.type === "user" || candidate.type === "channel") &&
    typeof candidate.id === "string" &&
    typeof candidate.label === "string" &&
    (candidate.will_be_added === undefined || typeof candidate.will_be_added === "boolean")
  );
}

function isMentionEnvelope(value: unknown): value is MentionEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const data = (value as { data?: unknown }).data;
  if (typeof data !== "object" || data === null) return false;
  const { users, channels } = data as Record<string, unknown>;
  return (
    Array.isArray(users) &&
    Array.isArray(channels) &&
    users.every(isMentionCandidateResponse) &&
    channels.every(isMentionCandidateResponse)
  );
}

// ── Internal helpers ──────────────────────────────────────────────────────────

/**
 * Reads a system message's structured event, if it has one (issue #527).
 *
 * An event type this build does not know produces nothing at all rather than an
 * unknown one: the renderer then draws nothing for that row, which is the safe
 * failure for a value written by a newer server. Names are copied as plain
 * strings and rendered as React text — never as markup.
 */
const MEETING_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A meeting card's anchor names its meeting by UUID (issue #1057). Anything
 * else is dropped, so a malformed row renders the generic event line instead of
 * a card that would request an arbitrary path.
 */
function readMeetingId(value: unknown): string | undefined {
  return typeof value === "string" && MEETING_ID_PATTERN.test(value)
    ? value.toLowerCase()
    : undefined;
}

function mapConversationEvent(r: MessageResponse): {
  eventType?: ConversationEventType;
  eventPayload?: ConversationEventPayload;
} {
  const known: ConversationEventType[] = [
    "conversation_renamed",
    "conversation_member_left",
    "conversation_created",
    "conversation_archived",
    "conversation_member_added",
    "conversation_member_removed",
    "call_started",
    "call_ended",
    "meeting_scheduled",
  ];
  const eventType = known.find((candidate) => candidate === r.event_type);
  if (r.kind !== "system" || !eventType) return {};
  const payload =
    typeof r.event_payload === "object" && r.event_payload
      ? (r.event_payload as Record<string, unknown>)
      : {};
  const readString = (value: unknown) => (typeof value === "string" ? value : undefined);
  const readNumber = (value: unknown) => (typeof value === "number" ? value : undefined);
  const readCallType = (value: unknown): "audio" | "video" | undefined =>
    value === "audio" || value === "video" ? value : undefined;
  const readTargetUsers = (value: unknown): ConversationEventTargetUser[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const users: ConversationEventTargetUser[] = [];
    for (const entry of value) {
      if (typeof entry !== "object" || !entry) continue;
      const userId = readString((entry as Record<string, unknown>)["user_id"]);
      if (!userId) continue;
      users.push({
        userId,
        displayName: readString((entry as Record<string, unknown>)["display_name"]),
      });
    }
    return users.length > 0 ? users : undefined;
  };
  return {
    eventType,
    eventPayload: {
      oldName: readString(payload["old_name"]),
      newName: readString(payload["new_name"]),
      targetUsers: readTargetUsers(payload["target_users"]),
      callId: readString(payload["call_id"]),
      callType: readCallType(payload["call_type"]),
      callDurationSeconds: readNumber(payload["call_duration_seconds"]),
      meetingId: readMeetingId(payload["meeting_id"]),
    },
  };
}

/**
 * RF-21: a message the backend is withholding pending a link scan reports itself
 * as such, so the composer can say it is being checked instead of pretending it
 * was delivered. Any other value collapses to "active", so an unknown status can
 * never be rendered as a state this client invented.
 */
function messageStatus(status: unknown, isRemoved: boolean): Message["status"] {
  if (isRemoved) return "deleted";
  return status === "pending_link_scan" ? "pending_link_scan" : "active";
}

/** Who wrote a message, as the list endpoints report them. */
function mapMessageAuthor(
  r: MessageResponse,
): Pick<
  Message,
  "senderId" | "senderDisplayName" | "senderEmail" | "senderAvatarUrl" | "isIntegration"
> {
  return {
    senderId: r.sender_id,
    senderDisplayName: r.sender_display_name ?? "",
    senderEmail: r.sender_email ?? "",
    senderAvatarUrl: safeAvatarUrl(r.sender_avatar_url),
    ...(r.is_integration === true ? { isIntegration: true } : {}),
  };
}

/** Timestamps and the edit counters derived from them. */
function mapMessageTimestamps(
  r: MessageResponse,
): Pick<Message, "createdAt" | "updatedAt" | "deletedAt" | "isEdited" | "editCount" | "editedAt"> {
  const editCount = r.edit_count ?? 0;
  return {
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    deletedAt: r.deleted_at ?? null,
    isEdited: r.is_edited ?? editCount > 0,
    editCount,
    editedAt: r.edited_at ?? undefined,
  };
}

/**
 * The body and the two axes that decide what may be shown of it.
 *
 * RF-21 link safety (issue #135) is a separate axis from `status`: an active
 * message may carry links the provider could not produce a verdict for. A
 * removed message reports neither — it has no body, no verdict, no quote.
 */
function mapMessageBody(
  r: MessageResponse,
  isRemoved: boolean,
): Pick<Message, "bodyText" | "bodyFormat" | "status" | "linkSafetyState" | "links"> {
  return {
    bodyText: isRemoved ? "" : (r.body_text ?? ""),
    bodyFormat: normalizeBodyFormat(r.body_format),
    status: messageStatus(r.status, isRemoved),
    linkSafetyState: isRemoved ? "" : normalizeLinkSafety(r.link_safety_state),
    links: isRemoved ? undefined : parseMessageLinks(r.links),
  };
}

/**
 * Everything a removed message deliberately does not describe: its quote, its
 * cross-target reference and its attachments.
 */
function mapMessageContext(
  r: MessageResponse,
  isRemoved: boolean,
): Pick<
  Message,
  "quoted" | "reference" | "attachments" | "webhookAttachments" | "webhookMentions"
> {
  if (isRemoved) {
    return {
      quoted: undefined,
      reference: undefined,
      attachments: undefined,
      webhookAttachments: undefined,
      webhookMentions: undefined,
    };
  }
  return {
    quoted: r.quoted ? mapQuote(r.quoted) : undefined,
    reference: r.reference ? mapReference(r.reference) : undefined,
    attachments: parseMessageAttachments(r.attachments),
    webhookAttachments:
      r.is_integration === true ? parseWebhookAttachments(r.webhook_attachments) : undefined,
    webhookMentions:
      r.is_integration === true ? parseWebhookMentions(r.webhook_mentions) : undefined,
  };
}

function mapMessage(r: MessageResponse): Message {
  const isRemoved = r.is_removed === true || r.status === "deleted" || Boolean(r.deleted_at);
  return {
    id: r.id,
    messageSeq: parseMessageSeq(r.message_seq),
    createdConversationEventId:
      typeof r.created_conversation_event_id === "string" && r.created_conversation_event_id
        ? r.created_conversation_event_id
        : undefined,
    kind: (r.kind === "system" ? "system" : "user") as Message["kind"],
    ...mapMessageAuthor(r),
    ...mapConversationEvent(r),
    ...mapMessageBody(r, isRemoved),
    ...mapMessageTimestamps(r),
    ...mapMessageContext(r, isRemoved),
    isRemoved,
    reactions: mapReactions(r.reactions),
    isFavorited: r.is_favorited ?? false,
    isForwarded: r.is_forwarded === true,
    // Strict equality, so a server that does not send the field at all — and a
    // value this build does not understand — both read as "asked nobody". The
    // safe direction: an absent flag never invents a confirmation request.
    acknowledgementRequired: r.acknowledgement_required === true,
    persistentNotifications: r.persistent_notifications === true,
    // Issue #823. Narrowed rather than trusted: an unrecognised value reads as
    // `standard` and draws nothing, so a priority this build has not reasoned
    // about can never be the one that raises a reader's attention.
    priority: normalizeMessagePriority(r.priority),
  };
}

function bodyFormatVersion(format: string | undefined): number {
  const normalized = normalizeBodyFormat(format);
  return normalized === "v3" ? 3 : normalized === "v2" ? 2 : 1;
}

function mapMessageEditError(error: unknown): never {
  if (error instanceof ApiRequestError) {
    const reasonByStatus: Partial<Record<number, MessageEditErrorReason>> = {
      403: "forbidden",
      404: "not_found",
      409: "window_expired",
      429: "rate_limited",
    };
    const reason = reasonByStatus[error.status];
    if (reason) throw new MessageEditError(error.status, reason, error.message);
  }
  throw error;
}

/**
 * One aggregate per emoji, with the bounded prefix of names the tooltip renders
 * (issue #496). A server that sends no reactions at all yields an empty list.
 */
function mapReactions(reactions: MessageResponse["reactions"]): Message["reactions"] {
  return (reactions ?? []).map((reaction) => ({
    emoji: reaction.emoji,
    count: reaction.count,
    reactedByMe: reaction.reacted_by_me,
    users: parseReactionUsers(reaction.users),
  }));
}

function mapQuote(r: QuoteResponse): Message["quoted"] {
  return {
    id: r.id,
    authorId: r.author_id,
    bodyText: r.body ?? "",
    bodyFormat: normalizeBodyFormat(r.body_format),
    isRemoved: r.is_removed ?? false,
    deletedAt: r.deleted_at ?? null,
    createdAt: r.created_at ?? "",
    updatedAt: r.updated_at ?? r.created_at ?? "",
    linkSafetyState: normalizeLinkSafety(r.link_safety_state),
    authorDisplayName: parseQuoteAuthorDisplayName(r.author_display_name),
  };
}

export function mapReference(r: ReferenceResponse): NonNullable<Message["reference"]> {
  if (
    !r.available ||
    !r.message_id ||
    (r.target_type !== "channel" && r.target_type !== "dm") ||
    !r.target_id ||
    !r.created_at
  ) {
    return { available: false };
  }
  return {
    available: true,
    messageId: r.message_id,
    targetType: r.target_type,
    targetId: r.target_id,
    targetLabel: r.target_label ?? "",
    authorDisplayName: r.author_display_name ?? "",
    bodyText: r.body ?? "",
    bodyFormat: normalizeBodyFormat(r.body_format),
    createdAt: r.created_at,
    updatedAt: r.updated_at ?? r.created_at,
    linkSafetyState: normalizeLinkSafety(r.link_safety_state),
  };
}

/**
 * Fetches a derived link-preview thumbnail (issue #807). Authenticated like
 * every other asset and wrapped in a blob URL by the caller — there is no
 * `<img src>` to a remote host anywhere in a card.
 */
export async function fetchLinkPreviewImage(
  previewId: string,
  signal?: AbortSignal,
): Promise<Blob> {
  return authenticatedFetch<Blob>(
    `${CHAT_BASE}/link-previews/${encodeURIComponent(previewId)}/image`,
    { method: "GET", signal },
    (response) => response.blob(),
  );
}

/** Returns the base path for the message collection of a channel or DM. */
export function messagesPath(kind: "channel" | "dm", id: string): string {
  const segment = kind === "channel" ? "channels" : "dm";
  return `${CHAT_BASE}/${segment}/${encodeURIComponent(id)}/messages`;
}

function buildMessagesUrl(base: string, beforeCursor?: string): string {
  if (!beforeCursor) return base;
  return `${base}?before=${encodeURIComponent(beforeCursor)}`;
}

// ── Exported message API ──────────────────────────────────────────────────────

export async function fetchChannelMessages(
  channelId: string,
  beforeCursor?: string,
  signal?: AbortSignal,
): Promise<MessagePage> {
  const url = buildMessagesUrl(messagesPath("channel", channelId), beforeCursor);
  const res = await authenticatedFetch<MessageListEnvelope>(url, { method: "GET", signal });
  return {
    messages: (res.data.messages ?? []).map(mapMessage),
    nextCursor: res.data.next_cursor ?? "",
  };
}

/**
 * Everything optional about posting a message, in one object.
 *
 * An object rather than four more positional parameters: the list was already
 * at "two ids and a signal", and a fifth positional would make a misordered
 * call — an AbortSignal where the attachment list goes — a silent bug the type
 * checker could not always see. Every field is optional, so a caller that
 * passes nothing posts exactly the body, as before.
 */
export interface PostMessageOptions {
  parentMessageId?: string;
  referencedMessageId?: string;
  /**
   * Ids of attachments already uploaded to this destination (RF-32). They are
   * references, not content: nothing is re-uploaded here, and the server
   * re-validates each id against the destination before it links anything.
   */
  attachmentIds?: string[];
  idempotencyKey?: string;
  /** DMs default to v2; group composers opt into the existing v3 codec. */
  bodyFormat?: "v2" | "v3";
  /**
   * The author's stated priority (issue #821).
   *
   * Omitted from the request when it is `standard`, which is what an absent
   * priority already means to chat-service. Deliberately not sent as the empty
   * string: the service treats `""` as a stated-but-invalid priority and
   * answers 400, because a client that filled the field in wrongly must not be
   * silently demoted to standard.
   */
  priority?: MessagePriority;
  /**
   * Ask this message's recipients to confirm receipt explicitly (issue #824).
   *
   * Omitted from the request entirely when false, so a send that asks for
   * nothing is byte-for-byte the payload it has always been and a pre-#824
   * server is unaffected.
   */
  acknowledgementRequired?: boolean;
  /**
   * Keep reminding the recipients who neither confirmed nor answered (#825).
   *
   * Omitted when false, on the same terms. The service refuses it on a message
   * that is not urgent rather than ignoring it, so this is only ever sent
   * alongside `priority: "urgent"` — see normalizePriorityIntent, which is what
   * guarantees the pair rather than a check at this layer.
   */
  persistentNotifications?: boolean;
  signal?: AbortSignal;
}

function postMessageBody(bodyText: string, bodyFormat: string, options: PostMessageOptions) {
  return JSON.stringify({
    body_text: bodyText,
    body_format: bodyFormat,
    ...(options.parentMessageId ? { parent_message_id: options.parentMessageId } : {}),
    ...(options.referencedMessageId ? { referenced_message_id: options.referencedMessageId } : {}),
    // Omitted entirely when there is none, so a text-only request is the exact
    // payload it has always been.
    ...(options.attachmentIds?.length ? { attachment_ids: options.attachmentIds } : {}),
    ...(options.priority && options.priority !== "standard" ? { priority: options.priority } : {}),
    ...(options.acknowledgementRequired ? { acknowledgement_required: true } : {}),
    ...(options.persistentNotifications ? { persistent_notifications: true } : {}),
  });
}

function assertConfirmedCreatedMessage(res: unknown): MessageResponse {
  const data =
    typeof res === "object" && res !== null ? (res as { data?: unknown }).data : undefined;
  const id = typeof data === "object" && data !== null ? (data as { id?: unknown }).id : undefined;
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new ApiRequestError(
      502,
      "invalid_send_response",
      "Não foi possível confirmar o envio da mensagem. Tente novamente.",
    );
  }
  return data as MessageResponse;
}

export async function postChannelMessage(
  channelId: string,
  bodyText: string,
  options: PostMessageOptions = {},
): Promise<Message> {
  const res = await authenticatedFetch<MessageEnvelope>(messagesPath("channel", channelId), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}),
    },
    body: postMessageBody(bodyText, "v3", options),
    signal: options.signal,
  });
  return mapMessage(assertConfirmedCreatedMessage(res));
}

export async function forwardChannelMessage(
  destinationChannelId: string,
  sourceMessageId: string,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<Message> {
  const response = await authenticatedFetch<MessageEnvelope>(
    `${messagesPath("channel", destinationChannelId)}/forward`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({ source_message_id: sourceMessageId }),
      signal,
    },
  );
  return mapMessage(response.data);
}

export async function fetchDMMessages(
  conversationId: string,
  beforeCursor?: string,
  signal?: AbortSignal,
): Promise<MessagePage> {
  const url = buildMessagesUrl(messagesPath("dm", conversationId), beforeCursor);
  const res = await authenticatedFetch<MessageListEnvelope>(url, { method: "GET", signal });
  return {
    messages: (res.data.messages ?? []).map(mapMessage),
    nextCursor: res.data.next_cursor ?? "",
  };
}

export async function resolveChannelMessageReferences(
  channelId: string,
  messageIds: string[],
  signal?: AbortSignal,
): Promise<Record<string, NonNullable<Message["reference"]>>> {
  return resolveMessageReferences("channel", channelId, messageIds, signal);
}

export async function resolveDMMessageReferences(
  conversationId: string,
  messageIds: string[],
  signal?: AbortSignal,
): Promise<Record<string, NonNullable<Message["reference"]>>> {
  return resolveMessageReferences("dm", conversationId, messageIds, signal);
}

export async function fetchChannelMessageSecuritySnapshots(
  channelId: string,
  messageIds: string[],
  signal?: AbortSignal,
): Promise<MessageSecuritySnapshot[]> {
  return fetchMessageSecuritySnapshots("channel", channelId, messageIds, signal);
}

export async function fetchDMMessageSecuritySnapshots(
  conversationId: string,
  messageIds: string[],
  signal?: AbortSignal,
): Promise<MessageSecuritySnapshot[]> {
  return fetchMessageSecuritySnapshots("dm", conversationId, messageIds, signal);
}

async function fetchMessageSecuritySnapshots(
  kind: "channel" | "dm",
  targetId: string,
  messageIds: string[],
  signal?: AbortSignal,
): Promise<MessageSecuritySnapshot[]> {
  const targetSegment = kind === "channel" ? "channels" : "dm";
  const res = await authenticatedFetch<MessageSecuritySnapshotsEnvelope>(
    `${CHAT_BASE}/${targetSegment}/${encodeURIComponent(targetId)}/message-security-snapshots`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message_ids: messageIds }),
      signal,
    },
  );
  const validStatus = (status: unknown): status is Message["status"] =>
    status === "active" || status === "deleted" || status === "pending_link_scan";
  return (res.data.snapshots ?? []).flatMap<MessageSecuritySnapshot>((snapshot) => {
    if (typeof snapshot.message_id !== "string") return [];
    if (snapshot.available === false) {
      return [{ messageId: snapshot.message_id, available: false }];
    }
    if (
      snapshot.available !== true ||
      !validStatus(snapshot.status) ||
      typeof snapshot.updated_at !== "string"
    )
      return [];
    const quoted =
      snapshot.quoted &&
      typeof snapshot.quoted.message_id === "string" &&
      validStatus(snapshot.quoted.status) &&
      typeof snapshot.quoted.updated_at === "string"
        ? {
            messageId: snapshot.quoted.message_id,
            status: snapshot.quoted.status,
            linkSafetyState: normalizeLinkSafety(snapshot.quoted.link_safety_state),
            updatedAt: snapshot.quoted.updated_at,
          }
        : undefined;
    return [
      {
        messageId: snapshot.message_id,
        available: true,
        status: snapshot.status,
        linkSafetyState: normalizeLinkSafety(snapshot.link_safety_state),
        updatedAt: snapshot.updated_at,
        ...(quoted ? { quoted } : {}),
        ...(snapshot.links !== undefined ? { links: parseMessageLinks(snapshot.links) } : {}),
      },
    ];
  });
}

async function resolveMessageReferences(
  kind: "channel" | "dm",
  targetId: string,
  messageIds: string[],
  signal?: AbortSignal,
): Promise<Record<string, NonNullable<Message["reference"]>>> {
  const targetSegment = kind === "channel" ? "channels" : "dm";
  const res = await authenticatedFetch<MessageReferenceResolutionsEnvelope>(
    `${CHAT_BASE}/${targetSegment}/${encodeURIComponent(targetId)}/message-references`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message_ids: messageIds }),
      signal,
    },
  );
  return Object.fromEntries(
    (res.data.references ?? []).map((item) => [item.message_id, mapReference(item.reference)]),
  );
}

export async function fetchMentionCandidates(
  target: MentionTarget,
  query: string,
  signal?: AbortSignal,
): Promise<MentionCandidate[]> {
  const segment = target.kind === "channel" ? "channels" : "dm";
  const url = `${CHAT_BASE}/${segment}/${encodeURIComponent(target.id)}/mentions?q=${encodeURIComponent(query)}`;
  const res = await authenticatedFetch<MentionEnvelope>(url, { method: "GET", signal });
  if (!isMentionEnvelope(res)) return [];
  const users = res.data.users
    .filter(({ type }) => type === "user")
    .map((candidate) => ({
      mentionType: "user" as const,
      id: candidate.id,
      label: candidate.label,
      ...(candidate.will_be_added ? { willBeAdded: true } : {}),
    }));
  if (target.kind === "dm") return users;
  return [
    ...users,
    ...res.data.channels
      .filter(({ type }) => type === "channel")
      .map((candidate) => ({
        mentionType: "channel" as const,
        id: candidate.id,
        label: candidate.label,
      })),
  ];
}

export async function postDMMessage(
  conversationId: string,
  bodyText: string,
  options: PostMessageOptions = {},
): Promise<Message> {
  const res = await authenticatedFetch<MessageEnvelope>(messagesPath("dm", conversationId), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}),
    },
    body: postMessageBody(bodyText, options.bodyFormat ?? "v2", options),
    signal: options.signal,
  });
  return mapMessage(assertConfirmedCreatedMessage(res));
}

export async function fetchChannelMessage(
  channelId: string,
  messageId: string,
  signal?: AbortSignal,
): Promise<Message> {
  const url = `${messagesPath("channel", channelId)}/${encodeURIComponent(messageId)}`;
  const res = await authenticatedFetch<MessageEnvelope>(url, { method: "GET", signal });
  return mapMessage(res.data);
}

/**
 * RF-21 reconnect reconciliation.
 *
 * A message withheld for a link scan resolves asynchronously, and the verdict is
 * announced over the websocket. That announcement is best-effort: an author
 * whose connection was down while their message was refused receives nothing,
 * and their client would keep showing "checking links…" for a message that no
 * longer exists. On reconnect it asks here what actually happened.
 *
 * The reply carries a state and, for a refusal, a fixed reason — never a body,
 * a URL or anything the scanner said. Ids the server will not talk about are
 * absent from the reply rather than reported as denied, so an absent id means
 * "no answer", never "gone".
 */
export type LinkSafetyState = "pending" | "active" | "blocked" | "deleted";

export interface LinkSafetyStatus {
  messageId: string;
  state: LinkSafetyState;
  reason?: string;
}

interface LinkSafetyStatusEnvelope {
  data: {
    statuses?: { message_id: string; state: string; reason?: string }[];
  };
}

const linkSafetyStates: LinkSafetyState[] = ["pending", "active", "blocked", "deleted"];

export async function fetchLinkSafetyStatuses(
  messageIds: string[],
  signal?: AbortSignal,
): Promise<LinkSafetyStatus[]> {
  const response = await authenticatedFetch<LinkSafetyStatusEnvelope>(
    `${CHAT_BASE}/messages/link-safety-status`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message_ids: messageIds }),
      signal,
    },
  );
  // A state this client does not know is dropped rather than guessed at. The
  // caller leaves an unanswered message alone, which is the conservative
  // outcome — the same one an absent id produces.
  return (response.data.statuses ?? []).flatMap((status) =>
    linkSafetyStates.includes(status.state as LinkSafetyState)
      ? [
          {
            messageId: status.message_id,
            state: status.state as LinkSafetyState,
            reason: status.reason,
          },
        ]
      : [],
  );
}

/**
 * Asks the server to take a second look at one message's unverified links
 * (issue #135) — the "Verificar novamente" action.
 *
 * # What it is not
 *
 * It does not start a new scan, and the UI must not say it does. The server
 * searches its own scan history for the URLs it recorded for this message and, if
 * it finds one, reads that scan's report. There is deliberately no way to ask for
 * a fresh scan and no "force" variant of this call.
 *
 * # What the client sends
 *
 * A message id, in the path, and an empty body. It does not send a URL and it
 * cannot: the server reads the URLs from its own records. A client that could
 * name one would have turned this into a URL-scanner proxy paid for by the
 * deployment.
 *
 * The reply is the message's authoritative state plus a retry hint. `retryAfter`
 * is the interval to keep the button disabled for; the server applies its own
 * cooldown regardless, so a client that ignored it would only be refused.
 */
export type LinkSafetyReconcileResult = LinkSafetyRecheck;

interface LinkSafetyReconcileEnvelope {
  data: { link_safety_state?: unknown; updated_at?: unknown; retry_after_seconds?: unknown };
}

/** Fallback cooldown when the server does not send one. Matches its own default. */
const defaultReconcileRetrySeconds = 60;

export async function reconcileMessageLinkSafety(
  messageId: string,
  signal?: AbortSignal,
): Promise<LinkSafetyReconcileResult> {
  const response = await authenticatedFetch<LinkSafetyReconcileEnvelope>(
    `${CHAT_BASE}/messages/${encodeURIComponent(messageId)}/link-safety/reconcile`,
    { method: "POST", signal },
  );
  const retryAfter = response.data.retry_after_seconds;
  if (typeof response.data.updated_at !== "string" || !response.data.updated_at) {
    throw new Error("invalid link-safety reconcile response");
  }
  return {
    state: normalizeLinkSafety(response.data.link_safety_state),
    updatedAt: response.data.updated_at,
    retryAfterSeconds:
      typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter
        : defaultReconcileRetrySeconds,
  };
}

export async function editMessage(
  messageId: string,
  body: string,
  bodyFormat: number,
): Promise<Message> {
  const wireFormat = bodyFormat === 3 ? "v3" : bodyFormat === 2 ? "v2" : "v1";
  try {
    const response = await authenticatedFetch<MessageEnvelope>(
      `${CHAT_BASE}/messages/${encodeURIComponent(messageId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body, body_format: wireFormat }),
      },
    );
    return mapMessage(response.data);
  } catch (error) {
    return mapMessageEditError(error);
  }
}

export async function deleteMessage(messageId: string): Promise<Message> {
  const response = await authenticatedFetch<MessageEnvelope>(
    `${CHAT_BASE}/messages/${encodeURIComponent(messageId)}`,
    { method: "DELETE" },
  );
  return mapMessage(response.data);
}

export async function getMessageHistory(
  messageId: string,
  opts: { cursor?: string; limit?: number } = {},
): Promise<{ entries: MessageEditHistoryEntry[]; nextCursor?: string }> {
  const offset = Number.parseInt(opts.cursor ?? "0", 10) || 0;
  const limit = opts.limit ?? 50;
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  try {
    const response = await authenticatedFetch<MessageEditHistoryEnvelope>(
      `${CHAT_BASE}/messages/${encodeURIComponent(messageId)}/history?${params}`,
      { method: "GET" },
    );
    const history = response.data.history ?? [];
    return {
      entries: history.map((entry) => ({
        body: entry.body,
        bodyFormat: bodyFormatVersion(entry.body_format),
        versionedAt: entry.versioned_at,
      })),
      nextCursor: history.length === limit ? String(offset + history.length) : undefined,
    };
  } catch (error) {
    return mapMessageEditError(error);
  }
}

// ── Acknowledgement API (issue #824) ─────────────────────────────────────────

interface AcknowledgementResponse {
  message_id?: unknown;
  required?: unknown;
  total?: unknown;
  pending?: unknown;
  acknowledged?: unknown;
  responded?: unknown;
  expired?: unknown;
  cancelled?: unknown;
  viewer_state?: unknown;
  recipients?: unknown;
}

function acknowledgementPath(messageId: string): string {
  return `${CHAT_BASE}/messages/${encodeURIComponent(messageId)}/acknowledgement`;
}

/** A non-negative integer, or 0 for anything else a server might send. */
function acknowledgementCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/**
 * The per-recipient list, present only when the server chose to send it.
 *
 * A row whose state this build does not recognise is dropped rather than
 * guessed at: the list is rendered, and a state nobody understands has no
 * rendering.
 */
function mapAcknowledgementRecipients(
  value: unknown,
): MessageAcknowledgementRecipient[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const recipients = value.flatMap((entry): MessageAcknowledgementRecipient[] => {
    const row = entry as { recipient_id?: unknown; state?: unknown; resolved_at?: unknown };
    const state = normalizeAcknowledgementState(row.state);
    if (typeof row.recipient_id !== "string" || !state) return [];
    return [
      {
        recipientId: row.recipient_id,
        state,
        resolvedAt: typeof row.resolved_at === "string" ? row.resolved_at : undefined,
      },
    ];
  });
  return recipients;
}

function mapAcknowledgement(messageId: string, r: AcknowledgementResponse): MessageAcknowledgement {
  return {
    messageId: typeof r.message_id === "string" ? r.message_id : messageId,
    required: r.required === true,
    total: acknowledgementCount(r.total),
    pending: acknowledgementCount(r.pending),
    acknowledged: acknowledgementCount(r.acknowledged),
    responded: acknowledgementCount(r.responded),
    expired: acknowledgementCount(r.expired),
    cancelled: acknowledgementCount(r.cancelled),
    viewerState: normalizeAcknowledgementState(r.viewer_state),
    recipients: mapAcknowledgementRecipients(r.recipients),
  };
}

/**
 * Reads how one message's acknowledgement stands (issue #824).
 *
 * A read, and only a read: opening or fetching a message is not confirming it.
 * What comes back is scoped by the server to what this reader may see — the
 * counts and their own state for everybody, the per-recipient list for the
 * sender — so nothing here decides authorisation.
 */
export async function fetchMessageAcknowledgement(
  messageId: string,
  signal?: AbortSignal,
): Promise<MessageAcknowledgement> {
  const res = await authenticatedFetch<{ data: AcknowledgementResponse }>(
    acknowledgementPath(messageId),
    { method: "GET", signal },
  );
  return mapAcknowledgement(messageId, res.data);
}

/**
 * Reads how a page of messages' acknowledgements stand, in one request (issue
 * #824).
 *
 * One call for the screen rather than one per message that asked for
 * confirmation: opening a conversation holding twenty urgent notices used to
 * cost twenty round trips and twenty aggregations, and every reconnect cost
 * them again.
 *
 * POST despite being a read, for the same reason fetchLinkSafetyStatuses is: the
 * request carries a list of ids, and a list does not belong in a query string.
 *
 * The answer holds an entry only for a message the server let this reader see,
 * so a missing key is the same non-enumerating answer the single read gives. It
 * carries summaries only — the per-recipient list stays on the message-scoped
 * read, where the server decides who may have it.
 */
export async function fetchMessageAcknowledgements(
  messageIds: string[],
  signal?: AbortSignal,
): Promise<Record<string, MessageAcknowledgement>> {
  if (messageIds.length === 0) return {};
  const res = await authenticatedFetch<{
    data: { acknowledgements?: Record<string, AcknowledgementResponse> };
  }>(`${CHAT_BASE}/messages/acknowledgements`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message_ids: messageIds }),
    signal,
  });
  const entries = res.data.acknowledgements ?? {};
  const summaries: Record<string, MessageAcknowledgement> = {};
  for (const [messageId, entry] of Object.entries(entries)) {
    summaries[messageId] = mapAcknowledgement(messageId, entry);
  }
  return summaries;
}

/**
 * Confirms receipt of a message that asked this reader to (issue #824).
 *
 * No request body at all: who is confirming is the session and which message is
 * the path, so there is nothing for this client to assert and no recipient id it
 * could get wrong. Idempotent — the server answers a repeat with the state that
 * actually holds — and the resulting summary is returned so the caller renders
 * the authoritative answer without a second request.
 */
export async function acknowledgeMessage(
  messageId: string,
  signal?: AbortSignal,
): Promise<MessageAcknowledgement> {
  const res = await authenticatedFetch<{ data: AcknowledgementResponse }>(
    acknowledgementPath(messageId),
    { method: "POST", signal },
  );
  return mapAcknowledgement(messageId, res.data);
}

// ── Favorites API (RF-06) ─────────────────────────────────────────────────────

function favoritePath(messageId: string): string {
  return `${CHAT_BASE}/messages/${encodeURIComponent(messageId)}/favorite`;
}

/** Favorites a message for the authenticated user. Idempotent (204). */
export async function favoriteMessage(messageId: string, signal?: AbortSignal): Promise<void> {
  await authenticatedFetch<void>(favoritePath(messageId), { method: "POST", signal });
}

/** Removes the authenticated user's favorite. Idempotent (204). */
export async function unfavoriteMessage(messageId: string, signal?: AbortSignal): Promise<void> {
  await authenticatedFetch<void>(favoritePath(messageId), { method: "DELETE", signal });
}

function mapFavorite(r: FavoriteResponse): FavoriteItem {
  return {
    message: mapMessage(r.message),
    channelId: r.channel_id ?? "",
    dmConversationId: r.dm_conversation_id ?? "",
    favoritedAt: r.favorited_at,
  };
}

/** Fetches one page of the authenticated user's own favorites, newest first. */
/** Issue #1398. Everything left out is not filtered by. */
export interface FavoriteFilter {
  query?: string;
  kind?: "channel" | "dm";
  hasAttachment?: true;
}

export async function fetchFavorites(
  beforeCursor?: string,
  signal?: AbortSignal,
  filter: FavoriteFilter = {},
): Promise<FavoritesPage> {
  const params = new URLSearchParams();
  if (beforeCursor) params.set("before", beforeCursor);
  if (filter.query) params.set("q", filter.query);
  if (filter.kind) params.set("kind", filter.kind);
  if (filter.hasAttachment) params.set("has_attachment", "true");
  const url = `${CHAT_BASE}/favorites${params.size > 0 ? `?${params}` : ""}`;
  const res = await authenticatedFetch<FavoritesEnvelope>(url, { method: "GET", signal });
  return {
    favorites: (res.data.favorites ?? []).map(mapFavorite),
    nextCursor: res.data.next_cursor ?? "",
  };
}

export async function fetchDMMessage(
  conversationId: string,
  messageId: string,
  signal?: AbortSignal,
): Promise<Message> {
  const url = `${messagesPath("dm", conversationId)}/${encodeURIComponent(messageId)}`;
  const res = await authenticatedFetch<MessageEnvelope>(url, { method: "GET", signal });
  return mapMessage(res.data);
}

// ── Pins API (RF-05) ──────────────────────────────────────────────────────────

function targetBasePath(target: PinTarget): string {
  const segment = target.kind === "channel" ? "channels" : "dm";
  return `${CHAT_BASE}/${segment}/${encodeURIComponent(target.id)}`;
}

function pinPath(target: PinTarget, messageId: string): string {
  return `${targetBasePath(target)}/messages/${encodeURIComponent(messageId)}/pin`;
}

/** Pins a message for the whole channel/DM. Idempotent (204). */
export async function pinMessage(
  target: PinTarget,
  messageId: string,
  signal?: AbortSignal,
): Promise<void> {
  await authenticatedFetch<void>(pinPath(target, messageId), { method: "POST", signal });
}

/** Unpins a channel/DM message. Idempotent (204). */
export async function unpinMessage(
  target: PinTarget,
  messageId: string,
  signal?: AbortSignal,
): Promise<void> {
  await authenticatedFetch<void>(pinPath(target, messageId), { method: "DELETE", signal });
}

function mapPin(r: PinResponse): PinnedItem {
  return {
    message: mapMessage(r.message),
    pinnedByUserId: r.pinned_by_user_id,
    pinnedAt: r.pinned_at,
  };
}

/** Fetches a target's pinned messages, newest pin first. */
export async function fetchPins(target: PinTarget, signal?: AbortSignal): Promise<PinnedItem[]> {
  const url = `${targetBasePath(target)}/pins`;
  const res = await authenticatedFetch<PinsEnvelope>(url, { method: "GET", signal });
  return (res.data.pins ?? []).map(mapPin);
}

// ── Channel details (issue #435) ─────────────────────────────────────────────

interface ChannelDetailsMemberResponse {
  user_id?: unknown;
  display_name?: unknown;
  avatar_url?: unknown;
  role?: unknown;
  presence?: unknown;
}

interface ChannelDetailsEnvelope {
  data: {
    id?: unknown;
    slug?: unknown;
    display_name?: unknown;
    type?: unknown;
    description?: unknown;
    creator_display_name?: unknown;
    created_at?: unknown;
    member_count?: unknown;
    online_member_count?: unknown;
    online_members?: unknown;
    can_add_members?: unknown;
    can_manage_members?: unknown;
    can_remove_members?: unknown;
    ownership?: unknown;
  };
}

function mapChannelMember(raw: unknown): ChannelMemberProfile | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const member = raw as ChannelDetailsMemberResponse;
  if (typeof member.user_id !== "string" || member.user_id === "") return undefined;
  const displayName = typeof member.display_name === "string" ? member.display_name : "";
  // presence is only accepted as one of the values the domain defines; anything
  // else (including a missing field) leaves it absent rather than "offline",
  // which the UI must not claim on the server's behalf.
  const presence =
    member.presence === "online" || member.presence === "away" || member.presence === "offline"
      ? member.presence
      : undefined;
  return {
    userId: member.user_id,
    displayName,
    avatarUrl: safeAvatarUrl(member.avatar_url),
    role: member.role === "moderator" ? "moderator" : "member",
    presence,
  };
}

function nonNegativeCount(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

/**
 * A conversation's description (issue #894), or "" when the server sent none.
 *
 * Only a string is a description. A number, an object or a null is not coerced
 * into one — `String(value)` here would put "[object Object]" or "null" in the
 * panel under the conversation's name — and a server that predates the field
 * omits it, which is the same outcome as a conversation nobody has described.
 *
 * Nothing is stripped or unescaped: the value reaches the DOM as a React text
 * node, so markup inside it is text and this is not the layer that has to make
 * it safe. Whitespace-only values are absent, but meaningful leading, trailing
 * and line-break whitespace remains part of the stored description.
 */
function conversationDescription(raw: unknown): string {
  return typeof raw === "string" && raw.trim() !== "" ? raw : "";
}

/**
 * The creator's display name (issue #894), or undefined when there is none to
 * show.
 *
 * Absent means absent, and it has exactly one rendering: the panel's neutral
 * state. A blank string is treated as absent for the same reason — a name made
 * of spaces names nobody — and nothing else in the payload is ever promoted
 * into this field. In particular there is no creator id to fall back to,
 * because the server does not send one: a UUID is not a name and must never be
 * shown as one.
 */
function creatorDisplayName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const name = raw.trim();
  return name === "" ? undefined : name;
}

/**
 * Fetches the channel-details payload for the panel.
 *
 * The server is the authority on visibility: a channel the caller cannot read
 * answers 404 and this rejects, so the panel shows its error state instead of a
 * partially-rendered channel.
 */
export async function fetchChannelDetails(
  channelId: string,
  signal?: AbortSignal,
): Promise<ChannelDetails> {
  const res = await authenticatedFetch<ChannelDetailsEnvelope>(
    `${CHAT_BASE}/channels/${encodeURIComponent(channelId)}/details`,
    { method: "GET", signal },
  );
  const data = res.data;
  const onlineMembers = Array.isArray(data.online_members)
    ? data.online_members
        .map(mapChannelMember)
        .filter((member): member is ChannelMemberProfile => member !== undefined)
        // Defence in depth, not the fix: the server already filters by presence
        // before applying its limit, and this only stops a member the server did
        // not vouch for as online from reaching an "online members" list. It can
        // never restore an online member the server left out, which is exactly
        // why the correction itself lives server-side.
        .filter((member) => member.presence === "online")
    : [];
  return {
    id: typeof data.id === "string" ? data.id : channelId,
    slug: typeof data.slug === "string" ? data.slug : "",
    name: typeof data.display_name === "string" ? data.display_name : "",
    type: data.type === "private" ? "private" : "public",
    description: conversationDescription(data.description),
    creatorDisplayName: creatorDisplayName(data.creator_display_name),
    createdAt: typeof data.created_at === "string" ? data.created_at : "",
    // Both totals are the server's. Deriving either from onlineMembers.length
    // would under-report: that array is a capped preview, and the channel's size
    // does not shrink when a member disconnects.
    memberCount: nonNegativeCount(data.member_count),
    onlineCount: nonNegativeCount(data.online_member_count),
    onlineMembers,
    // Independent from administrative management. Strict true makes rolling
    // deploys with an older server fail closed by hiding the action.
    canAddMembers: data.can_add_members === true,
    // Strict `=== true`, exactly like can_write: an absent, null or truthy-ish
    // field must never read as permission. A server that predates issue #398
    // therefore leaves the action hidden, which is the safe direction, and the
    // POST re-checks the real decision regardless of what this says.
    canManageMembers: data.can_manage_members === true,
    // Its own field, read with the same strict `=== true` (issue #469). Never
    // inferred from can_manage_members: the two are different questions, and
    // the DELETE re-derives the real answer on every call.
    canRemoveMembers: data.can_remove_members === true,
    ownership: parseOwnership(data.ownership),
  };
}

// ── Add members (issue #398) ─────────────────────────────────────────────────

interface AddMembersEnvelope {
  data: {
    added?: unknown;
    already_members?: unknown;
    member_count?: unknown;
  };
}

function mapAddMembersResult(envelope: AddMembersEnvelope): AddMembersResult {
  const data = envelope.data;
  return {
    added: nonNegativeCount(data.added),
    alreadyMembers: nonNegativeCount(data.already_members),
    memberCount: nonNegativeCount(data.member_count),
  };
}

/**
 * Adds workspace members to an existing channel.
 *
 * Only the picked user IDs are sent. The workspace, the actor, the membership
 * role and every eligibility verdict are derived from the session server-side,
 * and chat-service rejects a body that carries them — so there is no field here
 * through which the browser could claim a privilege. Nothing is checked on this
 * side: de-duplication, the batch cap, who may add and who may be added are all
 * decided by the server, and a caller it refuses gets a 403 or 404 rather than a
 * locally-invented failure.
 *
 * The returned counts are the server's post-commit truth. The caller updates its
 * member counter from `memberCount` instead of incrementing a local guess, which
 * is what keeps the panel correct when someone else added people concurrently.
 */
export async function addChannelMembers(
  channelId: string,
  userIds: string[],
  signal?: AbortSignal,
): Promise<AddMembersResult> {
  const response = await authenticatedFetch<AddMembersEnvelope>(
    `${CHAT_BASE}/channels/${encodeURIComponent(channelId)}/members`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user_ids: userIds }),
      signal,
    },
  );
  return mapAddMembersResult(response);
}

/**
 * Adds workspace members to an existing group conversation.
 *
 * A separate route from the channel one because a group is a DM conversation,
 * not a channel; the payload and the response are identical by design, so the
 * selector that produces them does not need to know which it is talking to. A
 * 1:1 conversation is answered 404 by the server — adding a third person would
 * convert it into a group, which this flow deliberately does not do.
 */
export async function addGroupParticipants(
  conversationId: string,
  userIds: string[],
  signal?: AbortSignal,
): Promise<AddMembersResult> {
  const response = await authenticatedFetch<AddMembersEnvelope>(
    `${CHAT_BASE}/dm/${encodeURIComponent(conversationId)}/members`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user_ids: userIds }),
      signal,
    },
  );
  return mapAddMembersResult(response);
}

// ── Group details (issues #441, #398) ────────────────────────────────────────

interface GroupParticipantResponse {
  user_id?: unknown;
  display_name?: unknown;
  avatar_url?: unknown;
  presence?: unknown;
}

interface GroupDetailsEnvelope {
  data: {
    id?: unknown;
    type?: unknown;
    name?: unknown;
    description?: unknown;
    creator_display_name?: unknown;
    created_at?: unknown;
    participant_count?: unknown;
    participants?: unknown;
    can_manage_members?: unknown;
    can_remove_members?: unknown;
    ownership?: unknown;
  };
}

function mapGroupParticipant(raw: unknown): GroupParticipantProfile | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const participant = raw as GroupParticipantResponse;
  if (typeof participant.user_id !== "string" || participant.user_id === "") return undefined;
  // Presence is decoration for a group: an unknown or missing value leaves the
  // field absent, and the participant is still rendered. Unlike the channel
  // panel, nothing here filters the list by it.
  const presence =
    participant.presence === "online" ||
    participant.presence === "away" ||
    participant.presence === "offline"
      ? participant.presence
      : undefined;
  return {
    userId: participant.user_id,
    displayName: typeof participant.display_name === "string" ? participant.display_name : "",
    avatarUrl: safeAvatarUrl(participant.avatar_url),
    presence,
  };
}

/**
 * Fetches the group-details payload for the panel.
 *
 * The server is the authority: a conversation the caller does not participate
 * in — and a 1:1 conversation, which has no panel in this release — answers 404
 * and this rejects, so the panel shows its error state rather than a
 * half-rendered group.
 */
export async function fetchGroupDetails(
  conversationId: string,
  signal?: AbortSignal,
): Promise<GroupDetails> {
  const res = await authenticatedFetch<GroupDetailsEnvelope>(
    `${CHAT_BASE}/dm/${encodeURIComponent(conversationId)}/details`,
    { method: "GET", signal },
  );
  const data = res.data;
  const participants = Array.isArray(data.participants)
    ? data.participants
        .map(mapGroupParticipant)
        .filter((participant): participant is GroupParticipantProfile => participant !== undefined)
    : [];
  return {
    id: typeof data.id === "string" ? data.id : conversationId,
    name: typeof data.name === "string" ? data.name : "",
    description: conversationDescription(data.description),
    creatorDisplayName: creatorDisplayName(data.creator_display_name),
    createdAt: typeof data.created_at === "string" ? data.created_at : "",
    // The server's total. Deriving it from the preview would under-report a
    // group with more participants than the cap allows.
    participantCount: nonNegativeCount(data.participant_count),
    participants,
    // Strict `=== true` (issue #398): an absent or malformed field leaves the
    // add action hidden, so a server that predates it does not enable a flow it
    // cannot authorize.
    canManageMembers: data.can_manage_members === true,
    // Genuinely a different answer for a group (issue #469): every participant
    // may add, only the creator may remove.
    canRemoveMembers: data.can_remove_members === true,
    ownership: parseOwnership(data.ownership),
  };
}

// ── Channel roster and member removal (issue #469) ───────────────────────────

interface ChannelRosterMemberResponse {
  user_id?: unknown;
  display_name?: unknown;
  avatar_url?: unknown;
  role?: unknown;
}

interface ChannelRosterEnvelope {
  data: {
    total?: unknown;
    next_cursor?: unknown;
    members?: unknown;
  };
}

function mapChannelRosterMember(raw: unknown): ChannelRosterMember | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const member = raw as ChannelRosterMemberResponse;
  if (typeof member.user_id !== "string" || member.user_id === "") return undefined;
  return {
    userId: member.user_id,
    displayName: typeof member.display_name === "string" ? member.display_name : "",
    avatarUrl: safeAvatarUrl(member.avatar_url),
    role: member.role === "moderator" ? "moderator" : "member",
  };
}

/**
 * Fetches a channel's administrable membership (issue #469).
 *
 * The server answers only a caller who may change that membership — 403
 * otherwise — so this rejects rather than returning an empty roster, and the
 * panel keeps showing the presence preview it already had instead of claiming
 * the channel has nobody in it.
 *
 * `memberCount` is the server's own total and is never `members.length`: the
 * page is capped, and the note under the list is what says so.
 */
export async function fetchChannelMembers(
  channelId: string,
  signal?: AbortSignal,
  cursor?: string,
): Promise<ChannelRoster> {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
  const res = await authenticatedFetch<ChannelRosterEnvelope>(
    `${CHAT_BASE}/channels/${encodeURIComponent(channelId)}/members${query}`,
    { method: "GET", signal },
  );
  const data = res.data;
  const members = Array.isArray(data.members)
    ? data.members
        .map(mapChannelRosterMember)
        .filter((member): member is ChannelRosterMember => member !== undefined)
    : [];
  const nextCursor =
    typeof data.next_cursor === "string" && data.next_cursor ? data.next_cursor : undefined;
  return {
    memberCount: nonNegativeCount(data.total),
    members,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

/**
 * Removes one member from a channel (issue #469, backend issue #685).
 *
 * The request carries the two identifiers the route names and nothing else:
 * no workspace, no actor, no role, no permission flag. All four are derived
 * from the session server-side, which is what makes the authorization
 * un-spoofable from here — this function could not assert them if it wanted
 * to, because the shape has nowhere to put them.
 *
 * The server answers 204 with no body, so there is nothing to parse and
 * nothing to believe: the caller reconciles by refetching, never from a
 * response. A target who is not a member is the same 204 — the removal is
 * idempotent in the database, not in this client.
 */
export async function removeChannelMember(
  channelId: string,
  userId: string,
  signal?: AbortSignal,
): Promise<void> {
  await authenticatedFetch<void>(
    `${CHAT_BASE}/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(userId)}`,
    { method: "DELETE", signal },
  );
}

/**
 * Removes one participant from a group conversation (issue #469, backend
 * issue #685).
 *
 * A separate route because a group is a DM conversation. The server enforces
 * conversation ownership policy when enabled, or the legacy creator policy
 * otherwise. The client supplies no authority. Same empty request and 204 as
 * the channel removal above.
 */
export async function removeGroupParticipant(
  conversationId: string,
  userId: string,
  signal?: AbortSignal,
): Promise<void> {
  await authenticatedFetch<void>(
    `${CHAT_BASE}/dm/${encodeURIComponent(conversationId)}/participants/${encodeURIComponent(userId)}`,
    { method: "DELETE", signal },
  );
}

// ── Call-participant profiles (issue #612) ───────────────────────────────────

export interface CallParticipantProfile {
  userId: string;
  displayName: string;
  /** Absent when unset or when the stored URL is not a safe http(s) target. */
  avatarUrl?: string;
}

interface CallParticipantProfileResponse {
  user_id?: unknown;
  display_name?: unknown;
  avatar_url?: unknown;
}

interface CallParticipantProfilesEnvelope {
  data: { profiles?: unknown };
}

function mapCallParticipantProfile(raw: unknown): CallParticipantProfile | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const profile = raw as CallParticipantProfileResponse;
  if (typeof profile.user_id !== "string" || profile.user_id === "") return undefined;
  return {
    userId: profile.user_id,
    displayName: typeof profile.display_name === "string" ? profile.display_name : "",
    avatarUrl: safeAvatarUrl(profile.avatar_url),
  };
}

function mapCallParticipantProfiles(
  envelope: CallParticipantProfilesEnvelope,
): CallParticipantProfile[] {
  return Array.isArray(envelope.data.profiles)
    ? envelope.data.profiles
        .map(mapCallParticipantProfile)
        .filter((profile): profile is CallParticipantProfile => profile !== undefined)
    : [];
}

/**
 * Resolves presentation identities (name, avatar) for a set of call
 * participants in one round trip, scoped to a channel the caller can see
 * (issue #612). A user ID that is not an active member of the channel is
 * simply absent from the result — the caller degrades that tile to initials,
 * never to the raw UUID.
 */
export async function fetchChannelCallParticipantProfiles(
  channelId: string,
  userIds: string[],
  signal?: AbortSignal,
): Promise<CallParticipantProfile[]> {
  const res = await authenticatedFetch<CallParticipantProfilesEnvelope>(
    `${CHAT_BASE}/channels/${encodeURIComponent(channelId)}/call-participants`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user_ids: userIds }),
      signal,
    },
  );
  return mapCallParticipantProfiles(res);
}

/**
 * Same as fetchChannelCallParticipantProfiles, scoped to a group conversation.
 */
export async function fetchGroupCallParticipantProfiles(
  conversationId: string,
  userIds: string[],
  signal?: AbortSignal,
): Promise<CallParticipantProfile[]> {
  const res = await authenticatedFetch<CallParticipantProfilesEnvelope>(
    `${CHAT_BASE}/dm/${encodeURIComponent(conversationId)}/call-participants`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user_ids: userIds }),
      signal,
    },
  );
  return mapCallParticipantProfiles(res);
}

// ── Direct profile (issue #443) ──────────────────────────────────────────────

interface DirectProfileEnvelope {
  data?: unknown;
}

interface DirectProfileResponse {
  user_id?: unknown;
  display_name?: unknown;
  avatar_url?: unknown;
  presence?: unknown;
  last_seen_at?: unknown;
  email?: unknown;
  job_title?: unknown;
  department?: unknown;
  timezone?: unknown;
}

/** A server instant the panel may show as "visto às"; anything else is absent. */
function lastSeenFrom(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? at : undefined;
}

/** A profile string the panel will render: text, trimmed, or absent. */
function optionalText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  return value === "" ? undefined : value;
}

/**
 * The error code for a 2xx whose body is not the agreed shape.
 *
 * Mirrors adminUsersApi's ERR_INVALID_RESPONSE so the app has one way to say
 * "the transport succeeded and the contract did not", and callers keep handling
 * a single error type.
 */
export const ERR_INVALID_RESPONSE = "invalid_response";

function directProfileContractError(detail: string): ApiRequestError {
  // The status is the one that actually came back — the request was a success,
  // the payload was not, and conflating the two would let a broken contract
  // read as a network failure or a denial.
  return new ApiRequestError(
    200,
    ERR_INVALID_RESPONSE,
    `Invalid direct profile response: ${detail}`,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Fetches the 1:1 profile payload for the panel.
 *
 * The endpoint names only the conversation: which person is described is the
 * server's decision, derived from the caller's own membership, so there is no
 * user ID to tamper with here and none is sent. A conversation the caller does
 * not participate in — and a group, which has its own endpoint — answers 404
 * and this rejects, so the panel shows its error state rather than a
 * half-rendered profile.
 *
 * Everything the response *claims* about itself is checked rather than assumed,
 * and nothing is repaired:
 *  - `kind` must literally be "direct". A missing, null, "group", "channel" or
 *    unrecognised tag is rejected instead of being replaced with "direct" — the
 *    tag is the only thing distinguishing a profile from a conversation
 *    projection, and inventing it would let a group payload be rendered as a
 *    person.
 *  - `conversation_id` must be present and must equal the conversation that was
 *    asked about. Echoing the request argument back would make a misrouted
 *    response — A's request answered with B's profile — indistinguishable from
 *    a correct one, which is exactly the failure this check exists to catch.
 *  - `profile` must carry a real identity. "Não informado" rows must never be
 *    able to stand in for "the server answered with nothing".
 *
 * The returned value is already the discriminated variant, so no caller has to
 * (or gets to) attach the tag afterwards.
 */
export async function fetchDirectProfile(
  conversationId: string,
  signal?: AbortSignal,
): Promise<DirectDetails> {
  const res = await authenticatedFetch<DirectProfileEnvelope>(
    `${CHAT_BASE}/dm/${encodeURIComponent(conversationId)}/profile`,
    { method: "GET", signal },
  );
  const data = res.data;
  if (!isRecord(data)) {
    throw directProfileContractError("data must be an object");
  }
  if (data.kind !== "direct") {
    throw directProfileContractError(`kind must be "direct"`);
  }
  if (typeof data.conversation_id !== "string" || data.conversation_id === "") {
    throw directProfileContractError("conversation_id must be a non-empty string");
  }
  if (data.conversation_id !== conversationId) {
    // Deliberately without either ID in the message: the mismatch is the fact
    // worth reporting, and repeating identifiers into an error string is how
    // they end up in a log or a toast.
    throw directProfileContractError("conversation_id does not match the requested conversation");
  }
  if (!isRecord(data.profile)) {
    throw directProfileContractError("profile must be an object");
  }
  const raw = data.profile as DirectProfileResponse;
  const userId = typeof raw.user_id === "string" ? raw.user_id : "";
  const displayName = optionalText(raw.display_name);
  if (userId === "") {
    throw directProfileContractError("profile.user_id must be a non-empty string");
  }
  if (displayName === undefined) {
    throw directProfileContractError("profile.display_name must be a non-empty string");
  }
  // Presence is only accepted as one of the values the domain defines; anything
  // else — including a missing field — leaves it absent rather than "offline",
  // which the UI must not claim on the server's behalf.
  const presence =
    raw.presence === "online" || raw.presence === "away" || raw.presence === "offline"
      ? raw.presence
      : undefined;
  return {
    kind: "direct",
    conversationId: data.conversation_id,
    profile: {
      userId,
      displayName,
      avatarUrl: safeAvatarUrl(raw.avatar_url),
      presence,
      lastSeenAt: lastSeenFrom(raw.last_seen_at),
      email: optionalText(raw.email),
      // No column stores these yet, so today they are always absent. Reading
      // them costs three lines and is what makes "when available" true rather
      // than a promise for a later change.
      jobTitle: optionalText(raw.job_title),
      department: optionalText(raw.department),
      timezone: optionalText(raw.timezone),
    },
  };
}
