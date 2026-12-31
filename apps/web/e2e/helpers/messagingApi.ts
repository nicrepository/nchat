import { expect, type Locator, type Page, type Route, type TestInfo } from "@playwright/test";

export const CURRENT_USER_ID = "e2e-author";
export const CURRENT_USER_NAME = "E2E Autor";
export const OTHER_USER_ID = "e2e-participant";
export const OTHER_USER_NAME = "E2E Participante";
export const GROUP_DM_ID = "e2e-dm-group";
export const GROUP_DM_NAME = "E2E Grupo";
export const OTHER_CHANNEL_ID = "e2e-channel-other";
export const OTHER_CHANNEL_NAME = "Canal E2E";
// Extra fixture candidates so a new ad-hoc group (which needs the caller plus
// at least two others) can be created without inventing IDs per spec file.
export const SECOND_CANDIDATE_ID = "e2e-candidate-two";
export const SECOND_CANDIDATE_NAME = "E2E Candidata Dois";
export const THIRD_CANDIDATE_ID = "e2e-candidate-three";
export const THIRD_CANDIDATE_NAME = "E2E Candidata Três";

type TargetKind = "channel" | "dm";
type ConversationAccessGuard = (targetId: string) => boolean;

/**
 * The two ordering keys the real sidebar sorts each section by (issue #414).
 * Optional here because most specs do not care where a row lands, and the app
 * must render a payload that carries neither.
 */
interface SidebarActivityFixture {
  created_at?: string;
  last_message_at?: string | null;
  pinned_at?: string | null;
}

type ReadPositionFixture = {
  created_at: string;
  message_id: string | null;
  message_seq?: string;
} | null;

/**
 * Issue #1082: what POST …/read answers with, and what a sidebar row with a
 * server-side cursor carries — the count, and the point it is counted from.
 */
interface ReadStateFixture {
  unread_count: number;
  read_through: ReadPositionFixture;
  unread_epoch?: number;
  first_unread_seq?: string;
  /** Issue #1393: absent while the scenario plays a server that does not count them. */
  unread_mention_count?: number;
}

interface SidebarChannelFixture extends SidebarActivityFixture {
  id: string;
  slug: string;
  display_name: string;
  type: "public" | "private";
  can_write: boolean;
  unread_count: number;
  /**
   * The server's rename capability (issue #527). Absent by default, exactly as a
   * member's real payload would be, so a spec has to opt a channel in before the
   * menu offers "Renomear canal".
   */
  can_rename?: boolean;
  /** Issue #527: this viewer's own notification preference. */
  muted?: boolean;
  /**
   * Issue #527: the workspace's structural general channel. The menu omits
   * rename, mute and leave for it, and the mocks refuse all three — exactly as
   * the server does in SQL.
   */
  is_general?: boolean;
}

interface SidebarDMFixture extends SidebarActivityFixture {
  id: string;
  type: "direct" | "group";
  name: string;
  unread_count: number;
  /**
   * The other participant of a 1:1, as the real sidebar resolves it. Absent on
   * groups and on legacy conversations whose counterpart could not be resolved
   * — both are shapes the UI must cope with, so neither is defaulted here.
   */
  counterpart?: { user_id: string; display_name: string; avatar_url?: string };
  /** Issue #527: this viewer's own notification preference. */
  muted?: boolean;
  /** Issue #1026: a group's emoji identity; absent is Automático. */
  avatar_emoji?: string;
}

export interface DMCandidateFixture {
  userId: string;
  displayName: string;
}

/**
 * One attachment of a message, in chat-service's own snake_case (issue #740).
 *
 * Deliberately the wire shape and not the client's ChannelAttachment: a spec
 * that seeds a voice message must seed exactly what the server sends, including
 * `audio_kind`, which is the only thing that makes the timeline draw a voice
 * bubble instead of a file row.
 */
export interface RawMessageAttachment {
  id: string;
  filename: string;
  content_type: string;
  size: number;
  status: "pending_scan" | "clean" | "rejected";
  preview_status?: string;
  audio_kind?: "voice";
  duration_ms?: number;
}

/** One link entity as the server states it (issue #807). */
export interface RawLink {
  ordinal: number;
  /** The target's stable identity; every occurrence and every update carries one. */
  target_key: string;
  text?: string;
  url?: string;
  hostname?: string;
  safety: "pending" | "safe" | "malicious" | "unknown";
  click: "none" | "direct" | "interstitial";
  href?: string;
  updated_at: string;
  preview?: {
    state: "none" | "queued" | "fetching" | "ready" | "unsupported" | "failed";
    hostname: string;
    site_name?: string;
    title?: string;
    description?: string;
    image_id?: string;
    image_width?: number;
    image_height?: number;
  };
}

interface RawMessage {
  id: string;
  /** Issue #1221: only from a server that lists by it; see messageSeqUnread. */
  message_seq?: string;
  sender_id: string;
  sender_display_name: string;
  sender_avatar_url?: string;
  is_integration?: boolean;
  sender_email: string;
  kind: "user" | "system";
  body_text?: string;
  body_format: "v1" | "v2" | "v3";
  status: "active" | "deleted";
  is_removed: boolean;
  /** RF-21 aggregate marker and the issue #807 per-link entities. */
  link_safety_state?: string;
  links?: RawLink[];
  created_at: string;
  updated_at: string;
  edited_at?: string | null;
  edit_count: number;
  is_edited: boolean;
  deleted_at?: string | null;
  reactions: Array<{
    emoji: string;
    count: number;
    reacted_by_me: boolean;
    /** The named prefix the badge tooltip renders (issue #496). */
    users: Array<{ user_id: string; display_name: string }>;
  }>;
  is_favorited: boolean;
  is_forwarded: boolean;
  /** Issue #527: structured conversation event, on system messages only. */
  event_type?: string;
  // unknown, not string: conversation_member_added/removed carry
  // target_users as an array of {user_id, display_name} objects, not a flat
  // string map (issue #835 realtime follow-up's e2e coverage).
  event_payload?: Record<string, unknown>;
  quoted?: RawQuote;
  reference?: RawReference;
  /** RF-32 attachments, as the server embeds them in the message. */
  attachments?: RawMessageAttachment[];
  webhook_attachments?: unknown[];
  webhook_mentions?: unknown[];
}

interface RawReference {
  available: boolean;
  message_id?: string;
  target_type?: TargetKind;
  target_id?: string;
  target_label?: string;
  author_display_name?: string;
  body?: string;
  body_format?: "v1" | "v2" | "v3";
  created_at?: string;
}

interface RawQuote {
  id: string;
  author_id: string;
  body: string;
  body_format: "v1" | "v2" | "v3";
  is_removed: boolean;
  deleted_at?: string | null;
  created_at: string;
  /** Issue #1099: the server's projection of the quoted author's name. */
  author_display_name?: string;
}

interface MessagingScenarioOptions {
  kind: TargetKind;
  conversationType?: SidebarDMFixture["type"];
  targetId: string;
  targetName: string;
  messages: RawMessage[];
  editWindowExpiredIds?: string[];
  /** People returned by GET /dm-candidates, used by "nova conversa" specs. */
  dmCandidates?: DMCandidateFixture[];
  /**
   * Issue #807: the link entities the mocked server attaches to a message the
   * reader posts. Absent means the body has no links the server described.
   */
  postLinks?: (bodyText: string) => RawLink[] | undefined;
}

interface PatchRequest {
  messageId: string;
  method: string;
  endpoint: string;
  body: unknown;
  body_format: unknown;
  raw: Record<string, unknown>;
}

export interface MessagingScenario {
  kind: TargetKind;
  targetId: string;
  targetName: string;
  messagesByTarget: Map<string, RawMessage[]>;
  postLinks?: (bodyText: string) => RawLink[] | undefined;
  requests: {
    channelPosts: Array<{
      body_text?: string;
      parent_message_id?: string;
      referenced_message_id?: string;
      attachment_ids?: string[];
      /** The attention axis a send may state (issues #821, #824, #825). */
      priority?: string;
      acknowledgement_required?: boolean;
      persistent_notifications?: boolean;
    }>;
    dmPosts: Array<{
      body_text?: string;
      parent_message_id?: string;
      referenced_message_id?: string;
      attachment_ids?: string[];
      /** The attention axis a send may state (issues #821, #824, #825). */
      priority?: string;
      acknowledgement_required?: boolean;
      persistent_notifications?: boolean;
    }>;
    forwards: Array<{
      destinationChannelId: string;
      sourceMessageId?: string;
      idempotencyKey?: string;
      raw: Record<string, unknown>;
    }>;
    patches: PatchRequest[];
    deletes: string[];
    favorites: Array<{ messageId: string; action: "add" | "remove" }>;
    pins: Array<{ messageId: string; targetId: string; action: "add" | "remove" }>;
    sidebarPins: Array<{ targetId: string; action: "add" | "remove" }>;
    /** Issue #527: what PATCH /api/chat/channels/{id} actually received. */
    channelRenames: Array<{ channelId: string; displayName: string }>;
    /** Issue #527: group renames, mutes and departures the UI performed. */
    groupRenames: Array<{ conversationId: string; title: string }>;
    mutes: Array<{ targetType: "channel" | "dm"; targetId: string; muted: boolean }>;
    leaves: Array<{ targetType: "channel" | "dm"; targetId: string }>;
    reactions: Array<{ messageId: string; emoji: string; added: boolean }>;
    dmCreates: Array<{ otherUserId: string }>;
    groupCreates: Array<{ participantUserIds: string[]; title: string; avatarEmoji?: string }>;
    /** Issue #1026: identity changes; `null` is the explicit return to Automático. */
    groupAvatars: Array<{ conversationId: string; emoji: string | null }>;
    /**
     * Issue #1025: every POST /api/chat/channels that reached the mock, in
     * order, with its Idempotency-Key — so a spec can prove a retry reused it
     * and a double click sent one request.
     */
    channelCreates: Array<{ idempotencyKey: string | null; body: Record<string, unknown> }>;
    /** Issue #516: what the composer actually uploaded, in order. */
    attachmentUploads: Array<{ targetId: string; filename: string; purpose: string }>;
    /**
     * Issue #740: attachment ids whose *content* was requested, in order.
     * Every byte of every attachment — a download or an inline player — comes
     * through this one authenticated route, so this list is also how a spec
     * proves that merely rendering a timeline requested nothing.
     */
    attachmentContentFetches: string[];
    /** Issue #1360: ids Baixar asked for as MP3. */
    attachmentMP3Fetches: string[];
    /**
     * Issue #897: every attachment listing the browser made, in order — which
     * destination, what page size, and which cursor. It is how a spec proves
     * the panel opened with the compact page only and fetched more on demand.
     */
    attachmentListings: Array<{ targetId: string; limit: number; before: string | null }>;
    /**
     * Issue #1082: every POST …/read, in order, with the message it read
     * through (null for "mark the whole conversation read").
     */
    reads: Array<{ targetId: string; lastReadMessageId: string | null }>;
    /** Issue #1364: every POST …/exposures that reached the server, and its answer. */
    exposures: Array<{ targetId: string; context: string; messageIds: string[]; status: number }>;
    /** Issue #1316: every POST .../unread, in order. */
    unreads: Array<{ targetId: string; messageId: string }>;
  };
  /**
   * Issue #1082: the server-side read cursor per "kind:targetId" — the index of
   * the last message read, which only ever moves forward (-1: nothing read). A
   * conversation with a cursor here reports its read state, computed when the
   * sidebar is served, exactly as the backend does; one without keeps its
   * fixture's static unread_count.
   */
  readCursors: Map<string, number>;
  /**
   * Issue #1221: the mocked server derives unread from message_seq. A target's
   * messages are then listed — and every index here is — in that order, and
   * each carries its message_seq; the count is capped, as the real one is.
   */
  messageSeqUnread: boolean;
  /**
   * Issue #1364: the access context the sidebar gives per "kind:targetId". Empty
   * is the capability off: no context, and the endpoint is a 404.
   */
  exposureContexts: Map<string, string>;
  /** Issue #1364: the messages recorded as exposed, per "kind:targetId". */
  exposures: Map<string, Set<string>>;
  /** Issue #1316: manual mark-as-unread epoch per "kind:targetId". */
  unreadEpochs: Map<string, number>;
  /** Issue #1393: the server counts the mentions among the unread. */
  countsMentions?: boolean;
  /** Issue #1316: optional status override for POST .../unread. */
  markUnreadStatus?: number;
  forwardedByIdempotencyKey: Map<
    string,
    { destinationChannelId: string; sourceMessageId: string; message: RawMessage }
  >;
  // Mutable sidebar fixture. Starts with the same defaults the sidebar route
  // always served; DM/group creation mocks append to it so a post-creation
  // refetch (ChatSidebar's retry()) reflects the new conversation.
  sidebarChannels: SidebarChannelFixture[];
  sidebarDMs: SidebarDMFixture[];
  // Candidates returned by GET /dm-candidates.
  dmCandidates: DMCandidateFixture[];
  // Pinned message IDs per "kind:targetId" key.
  pinnedIds: Map<string, Set<string>>;
  // Channel-details payload per channel id (issue #435).
  channelDetails: Map<string, ChannelDetailsFixture>;
  // Group-details payload per conversation id (issues #441, #398).
  groupDetails: Map<string, GroupDetailsFixture>;
  // The *complete* membership per target (issue #398), which the details
  // fixtures deliberately do not carry: a channel preview shows only online
  // members and a group preview is capped, and the point of the contextual
  // search is that the server knows the rest.
  channelMemberships: Map<string, Set<string>>;
  groupMemberships: Map<string, Set<string>>;
  // Add-members calls the app made, and the status the mock should answer with
  // (issue #398). Recording the body is what lets a spec assert that only user
  // IDs were sent.
  addMembersRequests: Array<{ channelId: string; userIds: string[] }>;
  addMembersStatus: number;
  // The administrable roster per channel id (issue #469). Absent means the
  // server refuses the route, which is what a caller without the capability
  // gets.
  channelRosters: Map<string, ChannelRosterFixture>;
  // Removals the app performed, and the status the mock should answer with
  // (issue #469). Recording each one is what lets a spec assert that a double
  // click sent exactly one request.
  removeMemberRequests: Array<{ kind: TargetKind; targetId: string; userId: string }>;
  removeMemberStatus: number;
  // Issue #1025: how many upcoming channel creations die as a network failure
  // after the server committed them — the case an Idempotency-Key exists for.
  channelCreateLostResponses: number;
  // Channel attachments per channel id, newest first, as the server returns them.
  channelAttachments: Map<string, AttachmentFixture[]>;
  // Group-details payload per conversation id (issue #441).
  groupDetails: Map<string, GroupDetailsFixture>;
  // 1:1 profile payload per conversation id (issue #443).
  directProfiles: Map<string, DirectProfileFixture>;
  // Conversation attachments per conversation id, newest first.
  conversationAttachments: Map<string, AttachmentFixture[]>;
}

export interface GroupParticipantFixture {
  user_id: string;
  display_name: string;
  presence?: "online" | "away" | "offline";
}

/**
 * A group's details. Deliberately without visibility or slug: a
 * chat.dm_conversations row has neither, and the panel must never show a
 * channel's vocabulary for a group.
 *
 * description and creator_display_name are optional here for the same reason
 * the server omits them (issue #894): absence is the contract for "there is
 * none", so a spec that says nothing about them exercises the empty and
 * neutral states rather than a value the backend would have had to invent.
 */
export interface GroupDetailsFixture {
  id: string;
  type: "group";
  name: string;
  description?: string;
  creator_display_name?: string;
  created_at: string;
  /** Every active participant; may exceed participants.length. */
  participant_count: number;
  participants: GroupParticipantFixture[];
  /**
   * Whether the server would let this caller add participants (issue #398).
   * Always sent, so a spec that omits it exercises the safe default: absent
   * reads as false and the action stays hidden.
   */
  can_manage_members: boolean;
  /**
   * Whether the server would let this caller remove another participant
   * (issue #469). A different answer from the one above for a group — adding
   * is open to every participant, removing is the creator's alone — so a
   * spec has to set it deliberately.
   */
  can_remove_members?: boolean;
}

/**
 * A 1:1 conversation's profile payload.
 *
 * Deliberately a profile and not a roster: the server has already decided which
 * of the two participants the caller is looking at, so there is nothing here
 * for a client to choose from. job_title, department and timezone are optional
 * because no column stores them today — a fixture that always sent them would
 * test a contract the server cannot honour.
 */
export interface DirectProfileFixture {
  kind: "direct";
  conversation_id: string;
  profile: {
    user_id: string;
    display_name: string;
    avatar_url?: string;
    email?: string;
    presence?: "online" | "away" | "offline";
    job_title?: string;
    department?: string;
    timezone?: string;
  };
}

export interface ChannelMemberFixture {
  user_id: string;
  display_name: string;
  role: "member" | "moderator";
  presence: "online";
}

export interface ChannelDetailsFixture {
  id: string;
  slug: string;
  display_name: string;
  type: "public" | "private";
  /**
   * Optional exactly as the server's own field is (issue #894): absent means
   * the conversation has no description and the panel says so.
   */
  description?: string;
  /**
   * Absent when the server could resolve no trustworthy creator identity. It is
   * a name and never an id — the real payload carries no creator id at all.
   */
  creator_display_name?: string;
  created_at: string;
  /** Every active member of the channel, online or not. */
  member_count: number;
  /** How many of them are online; may exceed online_members.length. */
  online_member_count: number;
  /** Presence-filtered, capped preview — never a general roster. */
  online_members: ChannelMemberFixture[];
  /**
   * Whether the server would let this caller add members (issue #884).
   * Kept separate from administrative management so fixtures can prove that
   * adding a member does not grant rename, delete or removal capabilities.
   */
  can_add_members: boolean;
  /** Whether this caller may administer the channel (issue #398). */
  can_manage_members: boolean;
  /** Whether this caller may remove a member (issue #469). */
  can_remove_members?: boolean;
}

/**
 * One row of a channel's administrable membership (issue #469).
 *
 * No presence field: this list is membership, and who is connected is the
 * realtime store's answer. That is the difference from ChannelMemberFixture
 * above, which is the presence preview.
 */
export interface ChannelRosterMemberFixture {
  user_id: string;
  display_name: string;
  role: "member" | "moderator";
}

/** GET /api/chat/channels/{id}/members (issue #469). */
export interface ChannelRosterFixture {
  total: number;
  next_cursor?: string;
  members: ChannelRosterMemberFixture[];
}

export interface AttachmentFixture {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  status: "pending_scan" | "clean" | "rejected";
  createdAt: string;
  /** Wire value, as file-service sends it; absent means no preview. */
  previewStatus?: "pending" | "ready" | "failed" | "unsupported";
}

/**
 * `count` clean attachments, newest first as the listing serves them (issue
 * #897), one minute apart. Ids and names are numbered from 1 so a spec can name
 * the exact row that must, or must not, be on screen.
 */
export function attachmentFixtures(prefix: string, count: number): AttachmentFixture[] {
  const newest = Date.parse("2026-07-15T12:00:00Z");
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-file-${index + 1}`,
    filename: `${prefix}-arquivo-${String(index + 1).padStart(2, "0")}.bin`,
    contentType: "application/octet-stream",
    size: 20 * 1024,
    status: "clean" as const,
    createdAt: new Date(newest - index * 60_000).toISOString(),
  }));
}

export function uniqueId(testInfo: TestInfo, suffix: string): string {
  const stable = `${testInfo.project.name}-${testInfo.titlePath.join("-")}-${suffix}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
  return `e2e-${stable}`;
}

export function makeMessage(overrides: Partial<RawMessage> = {}): RawMessage {
  const now = overrides.created_at ?? "2026-07-15T12:00:00.000Z";
  const isRemoved = overrides.is_removed ?? overrides.status === "deleted";
  return {
    id: overrides.id ?? "msg-e2e",
    message_seq: overrides.message_seq,
    sender_id: overrides.sender_id ?? CURRENT_USER_ID,
    sender_display_name: overrides.sender_display_name ?? CURRENT_USER_NAME,
    sender_avatar_url: overrides.sender_avatar_url,
    is_integration: overrides.is_integration,
    sender_email: overrides.sender_email ?? "author@example.test",
    kind: overrides.kind ?? "user",
    body_text: isRemoved ? undefined : (overrides.body_text ?? "Mensagem E2E"),
    body_format: overrides.body_format ?? "v3",
    status: isRemoved ? "deleted" : (overrides.status ?? "active"),
    is_removed: isRemoved,
    created_at: now,
    updated_at: overrides.updated_at ?? now,
    edited_at: overrides.edited_at ?? null,
    edit_count: overrides.edit_count ?? 0,
    is_edited: overrides.is_edited ?? (overrides.edit_count ?? 0) > 0,
    deleted_at: overrides.deleted_at ?? null,
    reactions: overrides.reactions ?? [],
    is_favorited: overrides.is_favorited ?? false,
    is_forwarded: overrides.is_forwarded ?? false,
    quoted: overrides.quoted,
    reference: overrides.reference,
    attachments: overrides.attachments,
    webhook_attachments: overrides.webhook_attachments,
    webhook_mentions: overrides.webhook_mentions,
    // Issue #527: the structured conversation event, on system messages only.
    // The database pairs these with kind='system', so a user message never
    // carries them and neither does a fixture built without them.
    event_type: overrides.event_type,
    event_payload: overrides.event_payload,
    link_safety_state: overrides.link_safety_state,
    links: overrides.links,
  };
}

export function quoteFrom(message: RawMessage): RawQuote {
  return {
    id: message.id,
    author_id: message.sender_id,
    body: message.is_removed ? "" : (message.body_text ?? ""),
    body_format: message.body_format,
    is_removed: message.is_removed,
    deleted_at: message.deleted_at ?? null,
    created_at: message.created_at,
  };
}

export function createScenario(options: MessagingScenarioOptions): MessagingScenario {
  const messagesByTarget = new Map<string, RawMessage[]>();
  messagesByTarget.set(targetKey(options.kind, options.targetId), [...options.messages]);
  // These defaults exist so every scenario has a full three-category sidebar
  // fixture (ISSUE #396) even when the primary target above is the DM/channel
  // under test — guarded so a scenario built *around* one of these ids (e.g. a
  // spec exercising the ad-hoc group directly) never has its own messages
  // clobbered back to empty.
  for (const [kind, id] of [
    ["channel", OTHER_CHANNEL_ID],
    ["dm", "e2e-dm-other"],
    ["dm", GROUP_DM_ID],
  ] as const) {
    const key = targetKey(kind, id);
    if (!messagesByTarget.has(key)) messagesByTarget.set(key, []);
  }

  const sidebarChannels: SidebarChannelFixture[] =
    options.kind === "channel"
      ? [
          {
            id: options.targetId,
            slug: "e2e-canal",
            display_name: options.targetName,
            type: "public",
            can_write: true,
            unread_count: 0,
          },
          {
            id: OTHER_CHANNEL_ID,
            slug: "e2e-canal-secundario",
            display_name: OTHER_CHANNEL_NAME,
            type: "public",
            can_write: true,
            unread_count: 0,
          },
        ]
      : [
          {
            id: OTHER_CHANNEL_ID,
            slug: "e2e-canal",
            display_name: OTHER_CHANNEL_NAME,
            type: "public",
            can_write: true,
            unread_count: 0,
          },
        ];
  const conversationType =
    options.kind === "dm" ? (options.conversationType ?? "direct") : undefined;
  const directDM: SidebarDMFixture =
    options.kind === "dm" && conversationType === "direct"
      ? {
          id: options.targetId,
          type: "direct",
          name: options.targetName,
          unread_count: 0,
          counterpart: { user_id: OTHER_USER_ID, display_name: options.targetName },
        }
      : {
          id: "e2e-dm-other",
          type: "direct",
          name: OTHER_USER_NAME,
          unread_count: 0,
          counterpart: { user_id: OTHER_USER_ID, display_name: OTHER_USER_NAME },
        };
  const groupDM: SidebarDMFixture =
    options.kind === "dm" && conversationType === "group"
      ? { id: options.targetId, type: "group", name: options.targetName, unread_count: 0 }
      : { id: GROUP_DM_ID, type: "group", name: GROUP_DM_NAME, unread_count: 0 };
  const sidebarDMs =
    directDM.id === groupDM.id
      ? [conversationType === "group" ? groupDM : directDM]
      : [directDM, groupDM];

  return {
    kind: options.kind,
    targetId: options.targetId,
    targetName: options.targetName,
    postLinks: options.postLinks,
    messagesByTarget,
    requests: {
      channelPosts: [],
      dmPosts: [],
      forwards: [],
      patches: [],
      deletes: [],
      favorites: [],
      pins: [],
      sidebarPins: [],
      channelRenames: [],
      groupRenames: [],
      mutes: [],
      leaves: [],
      reactions: [],
      dmCreates: [],
      groupCreates: [],
      groupAvatars: [],
      channelCreates: [],
      attachmentUploads: [],
      attachmentContentFetches: [],
      attachmentMP3Fetches: [],
      attachmentListings: [],
      reads: [],
      exposures: [],
      unreads: [],
    },
    readCursors: new Map(),
    exposureContexts: new Map(),
    exposures: new Map(),
    messageSeqUnread: false,
    unreadEpochs: new Map(),
    forwardedByIdempotencyKey: new Map(),
    sidebarChannels,
    sidebarDMs,
    dmCandidates: options.dmCandidates ?? [{ userId: OTHER_USER_ID, displayName: OTHER_USER_NAME }],
    pinnedIds: new Map(),
    channelDetails: new Map(),
    groupDetails: new Map(),
    channelMemberships: new Map(),
    groupMemberships: new Map(),
    channelAttachments: new Map(),
    addMembersRequests: [],
    addMembersStatus: 200,
    channelRosters: new Map(),
    removeMemberRequests: [],
    channelCreateLostResponses: 0,
    removeMemberStatus: 204,
    directProfiles: new Map(),
    conversationAttachments: new Map(),
  };
}

/**
 * Default group-details payload for a conversation in the fixture sidebar.
 *
 * participantCount defaults to the number of participants but is overridable,
 * because the two are independent: the preview is capped and the total is not.
 *
 * canManageMembers defaults to false (issue #398), matching the server's own
 * strict normalization: a spec that says nothing about the permission exercises
 * the safe default, where the add action stays hidden.
 */
export function groupDetailsFixture(
  conversation: { id: string; name: string },
  participants: GroupParticipantFixture[],
  participantCount = participants.length,
  canManageMembers = false,
  canRemoveMembers = false,
): GroupDetailsFixture {
  return {
    id: conversation.id,
    type: "group",
    name: conversation.name,
    created_at: "2024-03-04T15:00:00Z",
    participant_count: participantCount,
    participants,
    can_manage_members: canManageMembers,
    can_remove_members: canRemoveMembers,
  };
}

/**
 * Default administrable roster for a channel (issue #469).
 *
 * memberCount defaults to the page's length and is overridable for the same
 * reason every other total here is: the page is capped and the membership is
 * not.
 */
export function channelRosterFixture(
  members: ChannelRosterMemberFixture[],
  memberCount = members.length,
): ChannelRosterFixture {
  return { total: memberCount, members };
}

/**
 * Default 1:1 profile payload for a conversation in the fixture sidebar.
 *
 * Every field is overridable so a spec can exercise both a fully-populated card
 * and today's real shape, which is an identity and little else.
 */
export function directProfileFixture(
  conversationId: string,
  profile: Partial<DirectProfileFixture["profile"]> & { user_id: string; display_name: string },
): DirectProfileFixture {
  return {
    kind: "direct",
    conversation_id: conversationId,
    profile,
  };
}

/**
 * Default channel-details payload for a channel in the fixture sidebar. Every
 * value is derived from the channel itself, so a spec that switches channels
 * sees genuinely different content without having to script both.
 *
 * memberCount defaults to the number of online members but is overridable,
 * because the two are independent: a channel keeps its size when nobody is
 * connected, and specs need to assert exactly that.
 *
 * canAddMembers defaults to false independently of management and removal,
 * matching the client's fail-closed handling of an absent or malformed field.
 */
export function channelDetailsFixture(
  channel: { id: string; slug: string; display_name: string; type: "public" | "private" },
  onlineMembers: ChannelMemberFixture[],
  memberCount = onlineMembers.length,
  canManageMembers = false,
  canRemoveMembers = false,
  canAddMembers = false,
): ChannelDetailsFixture {
  return {
    id: channel.id,
    slug: channel.slug,
    display_name: channel.display_name,
    type: channel.type,
    created_at: "2024-01-12T09:30:00Z",
    member_count: memberCount,
    online_member_count: onlineMembers.length,
    online_members: onlineMembers,
    can_add_members: canAddMembers,
    can_manage_members: canManageMembers,
    can_remove_members: canRemoveMembers,
  };
}

/**
 * Applies a committed channel removal to the fixture (issue #469): the roster
 * row, the roster's total, the membership set and the details count all move
 * together, because on the server they are one population.
 */
function removeChannelMemberFromFixture(
  scenario: MessagingScenario,
  channelId: string,
  userId: string,
): void {
  const roster = scenario.channelRosters.get(channelId);
  if (roster) {
    const before = roster.members.length;
    roster.members = roster.members.filter((member) => member.user_id !== userId);
    if (roster.members.length !== before) roster.total -= 1;
  }
  scenario.channelMemberships.get(channelId)?.delete(userId);
  const details = scenario.channelDetails.get(channelId);
  if (details) {
    const before = details.online_members.length;
    details.online_members = details.online_members.filter((member) => member.user_id !== userId);
    if (details.online_members.length !== before) details.online_member_count -= 1;
    details.member_count = Math.max(0, details.member_count - 1);
  }
}

/** The group counterpart of the helper above. */
function removeGroupParticipantFromFixture(
  scenario: MessagingScenario,
  conversationId: string,
  userId: string,
): void {
  scenario.groupMemberships.get(conversationId)?.delete(userId);
  const details = scenario.groupDetails.get(conversationId);
  if (!details) return;
  const before = details.participants.length;
  details.participants = details.participants.filter(
    (participant) => participant.user_id !== userId,
  );
  if (details.participants.length !== before) {
    details.participant_count = Math.max(0, details.participant_count - 1);
  }
}

export function messagesFor(
  scenario: MessagingScenario,
  kind: TargetKind = scenario.kind,
  targetId: string = scenario.targetId,
): RawMessage[] {
  const key = targetKey(kind, targetId);
  const messages = scenario.messagesByTarget.get(key);
  if (messages) {
    return messages;
  }
  const emptyMessages: RawMessage[] = [];
  scenario.messagesByTarget.set(key, emptyMessages);
  return emptyMessages;
}

/**
 * The message.created frame the server fans out for one persisted message —
 * exposed so a spec acting as the shared server can deliver it to sockets that
 * may not be subscribed yet (issue #1103), which emitMessageCreated never does.
 */
export function messageCreatedEvent(options: {
  kind: TargetKind;
  targetId: string;
  message: RawMessage;
  eventId?: string;
}) {
  return {
    schema_version: 1,
    type: "message.created",
    workspace_id: "e2e-workspace",
    target_type: options.kind,
    target_id: options.targetId,
    message_id: options.message.id,
    event_id: options.eventId ?? `${options.message.id}-event`,
    created_at: options.message.created_at,
    payload: {
      id: options.message.id,
      message_seq: options.message.message_seq,
      workspace_id: "e2e-workspace",
      ...(options.kind === "channel"
        ? { channel_id: options.targetId }
        : { dm_conversation_id: options.targetId }),
      sender_id: options.message.sender_id,
      sender_display_name: options.message.sender_display_name,
      sender_avatar_url: options.message.sender_avatar_url,
      is_integration: options.message.is_integration,
      kind: options.message.kind,
      body_text: options.message.body_text ?? "",
      body_format: options.message.body_format,
      status: options.message.status,
      is_removed: options.message.is_removed,
      created_at: options.message.created_at,
      updated_at: options.message.updated_at,
      edited_at: options.message.edited_at,
      deleted_at: options.message.deleted_at,
      quoted: options.message.quoted,
      is_forwarded: options.message.is_forwarded,
      link_safety_state: options.message.link_safety_state,
      links: options.message.links,
      webhook_attachments: options.message.webhook_attachments,
      webhook_mentions: options.message.webhook_mentions,
    },
  };
}

export async function emitMessageCreated(
  page: Page,
  scenario: MessagingScenario,
  options: {
    kind: TargetKind;
    targetId: string;
    message: RawMessage;
    eventId?: string;
  },
) {
  const messages = messagesFor(scenario, options.kind, options.targetId);
  if (!messages.some((message) => message.id === options.message.id)) {
    messages.push(options.message);
  }
  const event = messageCreatedEvent(options);
  await page.waitForFunction(
    ({ kind, targetId }) =>
      (
        window as unknown as {
          __e2eHasSubscription?: (kind: string, targetId: string) => boolean;
        }
      ).__e2eHasSubscription?.(kind, targetId) === true,
    { kind: options.kind, targetId: options.targetId },
  );
  await page.evaluate((messageCreatedEvent) => {
    (
      window as unknown as {
        __e2eEmitMessageCreated: (event: typeof messageCreatedEvent) => void;
      }
    ).__e2eEmitMessageCreated(messageCreatedEvent);
  }, event);
}

/**
 * Emits message.link_updated for one target of one message (issue #807), as the
 * safety or preview worker would after a verdict or a card lands.
 */
export async function emitLinkUpdated(
  page: Page,
  options: {
    kind: TargetKind;
    targetId: string;
    messageId: string;
    link: RawLink;
    eventId?: string;
  },
) {
  await page.waitForFunction(
    ({ kind, targetId }) =>
      (
        window as unknown as {
          __e2eHasSubscription?: (kind: string, targetId: string) => boolean;
        }
      ).__e2eHasSubscription?.(kind, targetId) === true,
    { kind: options.kind, targetId: options.targetId },
  );
  await page.evaluate(
    ({ kind, targetId, messageId, link, eventId }) => {
      (
        window as unknown as {
          __e2eEmitWebSocketEvent: (event: Record<string, unknown>) => void;
        }
      ).__e2eEmitWebSocketEvent({
        schema_version: 1,
        type: "message.link_updated",
        workspace_id: "e2e-workspace",
        target_type: kind,
        target_id: targetId,
        message_id: messageId,
        event_id: eventId,
        link_update: { message_id: messageId, link },
      });
    },
    {
      kind: options.kind,
      targetId: options.targetId,
      messageId: options.messageId,
      link: options.link,
      eventId: options.eventId ?? `${options.messageId}-link-${options.link.url ?? "blocked"}`,
    },
  );
}

/** One presence entry as the server states it (RF-58). */
export interface PresenceFixture {
  user_id: string;
  state: "online" | "away" | "offline";
  /** Issue #798 effective presence; absent reads as the legacy state. */
  availability?: "available" | "busy" | "dnd" | "brb" | "away" | "offline";
  activity?: "in_call" | "in_meeting" | "presenting";
  updated_at: string;
}

/**
 * The instant every seeded presence entry carries.
 *
 * Deliberately far in the past, so any transition a spec emits afterwards is
 * unambiguously newer and the client's stale-update rule cannot discard it.
 */
const SEEDED_PRESENCE_AT = "2026-01-01T00:00:00.000Z";

/**
 * The presence the mocked server would report, **per target**, derived from the
 * same fixtures its REST responses are built from.
 *
 * Per target and not one global list, because a roster is the answer to "who is
 * present in this conversation" and answering it with everybody in the fixture
 * is exactly the isolation bug these specs exist to catch: a mock that reports a
 * user in a channel they are not in cannot fail when the client leaks them.
 *
 * One server, one answer: the details endpoints already state who is online in
 * each conversation, so the WebSocket snapshot is built from the same
 * memberships. Anyone absent from a conversation's fixture is absent from its
 * roster, which the client reads as offline once a complete snapshot arrives —
 * the server's real answer for someone it holds no connection for there.
 */
function seedPresenceRosters(scenario: MessagingScenario): Record<string, PresenceFixture[]> {
  const rosters: Record<string, PresenceFixture[]> = {};
  const add = (targetKey: string, userId: string, state?: "online" | "away" | "offline") => {
    if (!userId || !state || state === "offline") return;
    const roster = (rosters[targetKey] ??= []);
    if (roster.some((entry) => entry.user_id === userId)) return;
    roster.push({ user_id: userId, state, updated_at: SEEDED_PRESENCE_AT });
  };

  for (const [channelId, details] of scenario.channelDetails) {
    for (const member of details.online_members) {
      add(`channel:${channelId}`, member.user_id, member.presence);
    }
  }
  for (const [conversationId, details] of scenario.groupDetails) {
    for (const participant of details.participants) {
      add(`dm:${conversationId}`, participant.user_id, participant.presence);
    }
  }
  for (const [conversationId, profile] of scenario.directProfiles) {
    add(`dm:${conversationId}`, profile.profile.user_id, profile.profile.presence);
  }
  return rosters;
}

/**
 * Sets what a subscribe to one conversation will be answered with, without
 * touching any tab that is already connected. It is the server's roster for that
 * conversation, not the client's view.
 */
export async function setPresenceRoster(
  page: Page,
  target: { kind: TargetKind; targetId: string },
  users: PresenceFixture[],
) {
  await page.waitForFunction(
    () =>
      typeof (window as unknown as { __e2eSetPresenceRoster?: unknown }).__e2eSetPresenceRoster ===
      "function",
  );
  await page.evaluate(
    ({ targetKey, roster }) => {
      (
        window as unknown as {
          __e2eSetPresenceRoster: (key: string, value: typeof roster) => void;
        }
      ).__e2eSetPresenceRoster(targetKey, roster);
    },
    {
      targetKey: `${target.kind}:${target.targetId}`,
      roster: users as unknown as Array<Record<string, unknown>>,
    },
  );
}

/**
 * Publishes one presence transition, as the server does when a user connects,
 * goes idle or loses their last session.
 *
 * It also updates the roster, so a later subscribe reports the same thing the
 * event just announced — a server that contradicted itself between the two
 * would make any reconnect assertion meaningless.
 */
export async function emitPresence(
  page: Page,
  options: { kind: TargetKind; targetId: string; user: PresenceFixture },
) {
  await page.waitForFunction(
    ({ kind, targetId }) =>
      (
        window as unknown as {
          __e2eHasSubscription?: (kind: string, targetId: string) => boolean;
        }
      ).__e2eHasSubscription?.(kind, targetId) === true,
    { kind: options.kind, targetId: options.targetId },
  );
  await page.evaluate(
    ({ kind, targetId, user }) => {
      const scope = window as unknown as {
        __e2eEmitWebSocketEvent: (event: Record<string, unknown>) => void;
        __e2eSetPresenceRoster: (key: string, users: Array<Record<string, unknown>>) => void;
      };
      // The same conversation the event is published into, so a later subscribe
      // is answered with what was just announced.
      scope.__e2eSetPresenceRoster(
        `${kind}:${targetId}`,
        user.state === "offline" ? [] : [user as unknown as Record<string, unknown>],
      );
      scope.__e2eEmitWebSocketEvent({
        schema_version: 1,
        type: "presence.updated",
        workspace_id: "e2e-workspace",
        target_type: kind,
        target_id: targetId,
        presence: user,
        event_id: `${user.user_id}-${user.state}-${user.updated_at}`,
      });
    },
    { kind: options.kind, targetId: options.targetId, user: options.user },
  );
}

/**
 * Simulates the server's conversation.event broadcast (issue #835 realtime
 * follow-up) — a member added or removed, a rename, a departure, a call
 * starting or ending. Unlike emitMessageCreated, the wire event carries only
 * a message id ("the message id travels, the message does not"): the fixture
 * message is added to the scenario's own store first, so the client's
 * authorized read-back (GET .../messages/{id}, the same one a real
 * reconnect-missed-event replay uses) finds it, exactly like the real
 * backend after PublishConversationEvent.
 */
export async function emitConversationEvent(
  page: Page,
  scenario: MessagingScenario,
  options: {
    kind: TargetKind;
    targetId: string;
    message: RawMessage;
    eventId?: string;
  },
) {
  const messages = messagesFor(scenario, options.kind, options.targetId);
  if (!messages.some((message) => message.id === options.message.id)) {
    messages.push(options.message);
  }
  await page.waitForFunction(
    ({ kind, targetId }) =>
      (
        window as unknown as {
          __e2eHasSubscription?: (kind: string, targetId: string) => boolean;
        }
      ).__e2eHasSubscription?.(kind, targetId) === true,
    { kind: options.kind, targetId: options.targetId },
  );
  await page.evaluate(
    ({ kind, targetId, messageId, eventId }) => {
      (
        window as unknown as {
          __e2eEmitWebSocketEvent: (event: Record<string, unknown>) => void;
        }
      ).__e2eEmitWebSocketEvent({
        schema_version: 1,
        type: "conversation.event",
        workspace_id: "e2e-workspace",
        target_type: kind,
        target_id: targetId,
        message_id: messageId,
        event_id: eventId,
      });
    },
    {
      kind: options.kind,
      targetId: options.targetId,
      messageId: options.message.id,
      eventId: options.eventId ?? `${options.message.id}-event`,
    },
  );
}

/**
 * Simulates the server's pin.updated broadcast (RF-05, issue #896): somebody
 * else pinned or unpinned a message. The scenario's pin store is changed
 * first, so the client's authoritative refetch of GET .../pins finds exactly
 * what the real backend would have persisted before publishing.
 */
export async function emitPinUpdated(
  page: Page,
  scenario: MessagingScenario,
  options: { kind: TargetKind; targetId: string; messageId: string; pinned: boolean },
) {
  const key = targetKey(options.kind, options.targetId);
  const pinned = scenario.pinnedIds.get(key) ?? new Set<string>();
  scenario.pinnedIds.set(key, pinned);
  if (options.pinned) pinned.add(options.messageId);
  else pinned.delete(options.messageId);
  await page.waitForFunction(
    ({ kind, targetId }) =>
      (
        window as unknown as {
          __e2eHasSubscription?: (kind: string, targetId: string) => boolean;
        }
      ).__e2eHasSubscription?.(kind, targetId) === true,
    { kind: options.kind, targetId: options.targetId },
  );
  await page.evaluate(
    ({ kind, targetId, messageId, pinned }) => {
      (
        window as unknown as {
          __e2eEmitWebSocketEvent: (event: Record<string, unknown>) => void;
        }
      ).__e2eEmitWebSocketEvent({
        schema_version: 1,
        type: "pin.updated",
        workspace_id: "e2e-workspace",
        target_type: kind,
        target_id: targetId,
        message_id: messageId,
        pin: { message_id: messageId, actor_user_id: "e2e-other-actor", pinned },
        event_id: `${messageId}-pin-${pinned}`,
      });
    },
    { ...options },
  );
}

/**
 * Makes a conversation subscribable for this session, as the server does once
 * the membership row is committed. Pair it with any fixture change that adds a
 * conversation after the mocks were installed.
 */
export async function grantConversationAccess(
  page: Page,
  target: { kind: TargetKind; targetId: string },
) {
  await page.waitForFunction(
    () =>
      typeof (window as unknown as { __e2eAllowConversation?: unknown }).__e2eAllowConversation ===
      "function",
  );
  await page.evaluate(
    ({ kind, targetId }) => {
      (
        window as unknown as { __e2eAllowConversation: (targetKey: string) => void }
      ).__e2eAllowConversation(`${kind}:${targetId}`);
    },
    { kind: target.kind, targetId: target.targetId },
  );
}

/**
 * Publishes the user-scoped sidebar invalidation the server addresses to someone
 * who cannot be subscribed to the target yet — the recipient of a brand-new DM
 * (issue #721), or a newly added member (issue #398).
 *
 * Deliberately not gated on a subscription, unlike emitPresence: not having one
 * is the entire reason this event exists.
 */
export async function emitConversationAvailable(
  page: Page,
  target: { kind: TargetKind; targetId: string },
) {
  await page.waitForFunction(
    () =>
      typeof (window as unknown as { __e2eEmitWebSocketEvent?: unknown })
        .__e2eEmitWebSocketEvent === "function",
  );
  await page.evaluate(
    ({ kind, targetId }) => {
      (
        window as unknown as {
          __e2eEmitWebSocketEvent: (event: Record<string, unknown>) => void;
        }
      ).__e2eEmitWebSocketEvent({
        schema_version: 1,
        type: "conversation.available",
        workspace_id: "e2e-workspace",
        target_type: kind,
        target_id: targetId,
        event_id: `available-${kind}-${targetId}`,
      });
    },
    { kind: target.kind, targetId: target.targetId },
  );
}

export async function emitConversationUnread(
  page: Page,
  target: { kind: TargetKind; targetId: string },
) {
  await page.waitForFunction(
    () =>
      typeof (window as unknown as { __e2eEmitWebSocketEvent?: unknown })
        .__e2eEmitWebSocketEvent === "function",
  );
  await page.evaluate(
    ({ kind, targetId }) => {
      (
        window as unknown as {
          __e2eEmitWebSocketEvent: (event: Record<string, unknown>) => void;
        }
      ).__e2eEmitWebSocketEvent({
        schema_version: 1,
        type: "conversation.unread",
        workspace_id: "e2e-workspace",
        target_type: kind,
        target_id: targetId,
        event_id: `unread-${kind}-${targetId}-${Date.now()}`,
      });
    },
    { kind: target.kind, targetId: target.targetId },
  );
}

/**
 * What this user's other sessions receive once a read or a mark-as-unread has
 * committed (issue #1223): the legacy event, then read_cursor.updated with the
 * position the mocked server now holds — or the one given, for a late frame.
 */
export async function emitReadCursorUpdated(
  page: Page,
  scenario: MessagingScenario,
  target: { kind: TargetKind; targetId: string },
  stored: { cursor?: number; epoch?: number; legacy?: "read" | "unread" } = {},
) {
  const key = targetKey(target.kind, target.targetId);
  const cursor = stored.cursor ?? scenario.readCursors.get(key) ?? -1;
  const { read_through, unread_epoch } = readStateAt(
    scenario,
    messagesFor(scenario, target.kind, target.targetId),
    cursor,
    stored.epoch ?? scenario.unreadEpochs.get(key) ?? 0,
  );
  const envelope = {
    schema_version: 1,
    workspace_id: "e2e-workspace",
    target_type: target.kind,
    target_id: target.targetId,
    recipient_user_id: CURRENT_USER_ID,
    created_at: new Date().toISOString(),
  };
  const frames = [
    ...(stored.legacy ? [{ ...envelope, type: `conversation.${stored.legacy}` }] : []),
    {
      ...envelope,
      type: "read_cursor.updated",
      read_cursor: { unread_epoch, read_through, read_seq: String(cursor + 1) },
    },
  ];
  await page.waitForFunction(
    ({ kind, targetId }) =>
      (
        window as unknown as {
          __e2eHasSubscription?: (kind: string, targetId: string) => boolean;
        }
      ).__e2eHasSubscription?.(kind, targetId) === true,
    { kind: target.kind, targetId: target.targetId },
  );
  await page.evaluate((sent) => {
    const { __e2eEmitWebSocketEvent: emit } = window as unknown as {
      __e2eEmitWebSocketEvent: (event: Record<string, unknown>) => void;
    };
    for (const frame of sent) emit(frame);
  }, frames);
}

/**
 * Emits the frame a rename broadcasts (issue #893, CQ-893-02).
 *
 * It carries no payload at all — not even the new name — exactly like the real
 * one: it means "your view of this target is stale", and the client converges
 * by refetching the canonical list, which the server re-authorises. So a spec
 * moves the *mock server's* state first and then fires this; nothing here
 * hands the application a name, touches the DOM or calls into React.
 */
export async function emitConversationUpdated(
  page: Page,
  target: { kind: TargetKind; targetId: string },
) {
  await page.waitForFunction(
    () =>
      typeof (window as unknown as { __e2eEmitWebSocketEvent?: unknown })
        .__e2eEmitWebSocketEvent === "function",
  );
  await page.evaluate(
    ({ kind, targetId }) => {
      (
        window as unknown as {
          __e2eEmitWebSocketEvent: (event: Record<string, unknown>) => void;
        }
      ).__e2eEmitWebSocketEvent({
        schema_version: 1,
        type: "conversation.updated",
        workspace_id: "e2e-workspace",
        target_type: kind,
        target_id: targetId,
        event_id: `updated-${kind}-${targetId}-${Date.now()}`,
      });
    },
    { kind: target.kind, targetId: target.targetId },
  );
}

/**
 * Moves the mock server's own record of a channel's name.
 *
 * Both projections the client can read — the sidebar list and GET /details —
 * come from one row on the real server, so they move together here too. It
 * changes server state and nothing else: no request is answered differently
 * until the client makes one.
 */
export function setServerChannelName(
  scenario: MessagingScenario,
  channelId: string,
  displayName: string,
) {
  const channel = scenario.sidebarChannels.find((candidate) => candidate.id === channelId);
  if (channel) channel.display_name = displayName;
  const details = scenario.channelDetails.get(channelId);
  if (details) details.display_name = displayName;
}

/** Kills the tab's connection so the client takes its own reconnect path. */
export async function dropWebSocket(page: Page) {
  await page.waitForFunction(
    () =>
      typeof (window as unknown as { __e2eDropWebSockets?: unknown }).__e2eDropWebSockets ===
      "function",
  );
  await page.evaluate(() => {
    (window as unknown as { __e2eDropWebSockets: () => void }).__e2eDropWebSockets();
  });
}

export async function installMessagingMocks(
  page: Page,
  scenario: MessagingScenario,
  options: {
    editWindowExpiredIds?: string[];
    forbiddenTargetIds?: string[];
    /**
     * Resource (channel/dm) calls a dedicated tab can resolve via call.sync
     * on load, keyed by call id (CALLS-546). Baked into the mock's
     * addInitScript args so it is already known on the very first
     * call.sync — including after a reload, which re-runs the init script
     * with these same args. Unregistered ids keep answering
     * call_not_found.
     */
    knownCalls?: Array<{ callId: string; event: Record<string, unknown> }>;
    /**
     * Start the tab with no session at all (issue #1123), so the spec signs in
     * through the real login form or SSO callback. The access token is then
     * never seeded: whatever the sign-in installs is the only session, and a
     * reload keeps it the way a reload keeps a real one (sessionStorage
     * survives it). Off by default — every other spec starts signed in.
     */
    startSignedOut?: boolean;
  } = {},
) {
  const expired = new Set(options.editWindowExpiredIds ?? []);
  const forbidden = new Set(options.forbiddenTargetIds ?? []);
  function assertConversationAccess(targetId: string): boolean {
    return !forbidden.has(targetId);
  }
  // WebKit cannot grant clipboard-write or media permissions through Playwright.
  if (page.context().browser()?.browserType().name() === "chromium") {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: "http://localhost:5173",
    });
    // RF-23: call.start/call.accept now run a real getUserMedia() preflight.
    // Grant camera/microphone so that preflight resolves deterministically
    // against the fake devices configured in playwright.config.ts; tests that
    // exercise the denied path override navigator.mediaDevices.getUserMedia
    // directly instead of revoking this context-level grant.
    await page.context().grantPermissions(["camera", "microphone"], {
      origin: "http://localhost:5173",
    });
  }
  await installWebSocketMock(
    page,
    scenario,
    assertConversationAccess,
    options.knownCalls ?? [],
    options.startSignedOut ?? false,
  );
  await installSidebarMocks(page, scenario);
  await installInteractionMocks(page, scenario, assertConversationAccess);
  await installConversationMocks(page, scenario);
  await installChannelCreateMock(page, scenario);
  await installMessageMocks(page, scenario, expired, assertConversationAccess);
  await installChannelDetailsMocks(page, scenario, assertConversationAccess);
}

/**
 * GET /api/chat/channels/{id}/details and GET /api/files/channels/{id}/attachments.
 *
 * Both mirror the server's refusal shape: a channel the caller cannot reach is a
 * 404, never a 200 with empty data, so a spec cannot mistake "denied" for
 * "nothing here".
 */
async function installChannelDetailsMocks(
  page: Page,
  scenario: MessagingScenario,
  assertConversationAccess: ConversationAccessGuard,
) {
  await page.route("**/api/chat/channels/*/webhooks", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          can_manage: false,
          is_dm: false,
          active_count: 0,
          pending_consent_count: 0,
          webhooks: [],
        },
      }),
    });
  });

  await page.route("**/api/chat/dm/*/webhooks", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          can_manage: false,
          is_dm: true,
          active_count: 0,
          pending_consent_count: 0,
          webhooks: [],
        },
      }),
    });
  });

  await page.route("**/api/chat/channels/*/details", async (route) => {
    const channelId = pathSegmentAfter(route.request().url(), "channels");
    if (!channelId || !assertConversationAccess(channelId)) {
      await route.fulfill({ status: 404 });
      return;
    }
    // A channel the reader has always has details; one no spec described has
    // nobody to count.
    const channel = scenario.sidebarChannels.find((item) => item.id === channelId);
    const details =
      scenario.channelDetails.get(channelId) ?? (channel && channelDetailsFixture(channel, []));
    if (!details) {
      await route.fulfill({ status: 404 });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: details }),
    });
  });

  // GET /api/chat/channels/{id}/member-candidates and the DM equivalent
  // (issue #398).
  //
  // The mock excludes current members/participants itself, exactly as the real
  // SQL does, so a spec can seed an offline member or a participant beyond the
  // preview cap and assert the picker never offers them.
  await page.route("**/api/chat/channels/*/member-candidates**", async (route) => {
    const channelId = pathSegmentAfter(route.request().url(), "channels");
    if (!channelId || !assertConversationAccess(channelId)) {
      await route.fulfill({ status: 404 });
      return;
    }
    const current = scenario.channelMemberships.get(channelId) ?? new Set<string>();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          candidates: scenario.dmCandidates
            .filter((candidate) => !current.has(candidate.userId))
            .map((candidate) => ({
              user_id: candidate.userId,
              display_name: candidate.displayName,
            })),
        },
      }),
    });
  });

  await page.route("**/api/chat/dm/*/member-candidates**", async (route) => {
    const conversationId = pathSegmentAfter(route.request().url(), "dm");
    if (!conversationId) {
      await route.fulfill({ status: 404 });
      return;
    }
    const current = scenario.groupMemberships.get(conversationId) ?? new Set<string>();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          candidates: scenario.dmCandidates
            .filter((candidate) => !current.has(candidate.userId))
            .map((candidate) => ({
              user_id: candidate.userId,
              display_name: candidate.displayName,
            })),
        },
      }),
    });
  });

  await page.route("**/api/chat/dm/*/details", async (route) => {
    const conversationID = pathSegmentAfter(route.request().url(), "dm");
    if (!conversationID || !assertConversationAccess(conversationID)) {
      await route.fulfill({ status: 404 });
      return;
    }
    const group = scenario.sidebarDMs.find(
      (item) => item.id === conversationID && item.type === "group",
    );
    const details =
      scenario.groupDetails.get(conversationID) ?? (group && groupDetailsFixture(group, []));
    if (!details) {
      // Mirrors the server: a 1:1 conversation and one the caller cannot reach
      // are the same 404, so a spec cannot mistake "no panel" for "denied".
      await route.fulfill({ status: 404 });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: details }),
    });
  });

  // POST /api/chat/dm/{id}/members (issue #398). Mutates the fixture so the
  // panel's refetch observes the new participant, exactly as it would against
  // the real service.
  await page.route("**/api/chat/dm/*/members", async (route) => {
    if (route.request().method() !== "POST") {
      await route.fallback();
      return;
    }
    const conversationId = pathSegmentAfter(route.request().url(), "dm");
    if (!conversationId) {
      await route.fulfill({ status: 404 });
      return;
    }
    const body = route.request().postDataJSON() as { user_ids?: string[] };
    const userIds = body?.user_ids ?? [];
    scenario.addMembersRequests.push({ channelId: conversationId, userIds });

    if (scenario.addMembersStatus !== 200) {
      await route.fulfill({
        status: scenario.addMembersStatus,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "denied", message: "denied" } }),
      });
      return;
    }
    const details = scenario.groupDetails.get(conversationId);
    if (details) {
      details.participant_count += userIds.length;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          added: userIds.length,
          already_members: 0,
          member_count: details?.participant_count ?? userIds.length,
        },
      }),
    });
  });

  // GET /api/chat/channels/{id}/members (issue #469) — the administrable
  // membership, which is a different population from the details panel's
  // presence preview. No roster in the fixture means the server refused the
  // route, which is exactly what a caller without the capability gets.
  //
  // Registered before the POST handler below because Playwright runs the most
  // recently added matching route first; both fall back for a method they do
  // not serve, so order only decides who looks first.
  await page.route("**/api/chat/channels/*/members", async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    const channelId = pathSegmentAfter(route.request().url(), "channels");
    if (!channelId || !assertConversationAccess(channelId)) {
      await route.fulfill({ status: 404 });
      return;
    }
    const roster = scenario.channelRosters.get(channelId);
    if (!roster) {
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "forbidden", message: "forbidden" } }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: roster }),
    });
  });

  // DELETE /api/chat/channels/{id}/members/{userId} (issue #469).
  //
  // On success it mutates the scenario's own fixtures — the roster, its total
  // and the details count — so the panel's refetch observes the removal the
  // way it would against the real service. A mock that answered 204 without
  // changing anything would let a broken reconciliation pass.
  await page.route("**/api/chat/channels/*/members/*", async (route) => {
    if (route.request().method() !== "DELETE") {
      await route.fallback();
      return;
    }
    const channelId = pathSegmentAfter(route.request().url(), "channels");
    const userId = pathSegmentAfter(route.request().url(), "members");
    if (!channelId || !userId || !assertConversationAccess(channelId)) {
      await route.fulfill({ status: 404 });
      return;
    }
    scenario.removeMemberRequests.push({ kind: "channel", targetId: channelId, userId });
    if (scenario.removeMemberStatus !== 204) {
      await route.fulfill({
        status: scenario.removeMemberStatus,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "denied", message: "denied" } }),
      });
      return;
    }
    removeChannelMemberFromFixture(scenario, channelId, userId);
    await route.fulfill({ status: 204, body: "" });
  });

  // DELETE /api/chat/dm/{id}/participants/{userId} (issue #469), the group
  // counterpart. Same fixture mutation, against the participant list.
  await page.route("**/api/chat/dm/*/participants/*", async (route) => {
    if (route.request().method() !== "DELETE") {
      await route.fallback();
      return;
    }
    const conversationId = pathSegmentAfter(route.request().url(), "dm");
    const userId = pathSegmentAfter(route.request().url(), "participants");
    if (!conversationId || !userId || !assertConversationAccess(conversationId)) {
      await route.fulfill({ status: 404 });
      return;
    }
    scenario.removeMemberRequests.push({ kind: "dm", targetId: conversationId, userId });
    if (scenario.removeMemberStatus !== 204) {
      await route.fulfill({
        status: scenario.removeMemberStatus,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "denied", message: "denied" } }),
      });
      return;
    }
    removeGroupParticipantFromFixture(scenario, conversationId, userId);
    await route.fulfill({ status: 204, body: "" });
  });

  // POST /api/chat/channels/{id}/members (issue #398).
  //
  // On success it mutates the scenario's own details fixture, so the panel's
  // refetch observes the new member and the new count exactly as it would
  // against the real service — a mock that returned counts without changing the
  // fixture would let a broken refetch pass.
  await page.route("**/api/chat/channels/*/members", async (route) => {
    if (route.request().method() !== "POST") {
      await route.fallback();
      return;
    }
    const channelId = pathSegmentAfter(route.request().url(), "channels");
    if (!channelId || !assertConversationAccess(channelId)) {
      await route.fulfill({ status: 404 });
      return;
    }
    const body = route.request().postDataJSON() as { user_ids?: string[] };
    const userIds = body?.user_ids ?? [];
    scenario.addMembersRequests.push({ channelId, userIds });

    if (scenario.addMembersStatus !== 200) {
      await route.fulfill({
        status: scenario.addMembersStatus,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "denied", message: "denied" } }),
      });
      return;
    }

    const details = scenario.channelDetails.get(channelId);
    if (details) {
      details.member_count += userIds.length;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          added: userIds.length,
          already_members: 0,
          member_count: details?.member_count ?? userIds.length,
        },
      }),
    });
  });

  // GET /api/chat/dm/{id}/profile. Mirrors the server: a conversation the
  // caller cannot reach, and a group — which has no profile — are the same 404,
  // so a spec cannot mistake "denied" for "this person has no attributes".
  await page.route("**/api/chat/dm/*/profile", async (route) => {
    const conversationID = pathSegmentAfter(route.request().url(), "dm");
    if (!conversationID || !assertConversationAccess(conversationID)) {
      await route.fulfill({ status: 404 });
      return;
    }
    const profile = scenario.directProfiles.get(conversationID);
    if (!profile) {
      await route.fulfill({ status: 404 });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: profile }),
    });
  });

  // GET /api/files/attachments/{id}/content — the one route that serves bytes.
  // The real service authenticates, re-checks the caller's access to the
  // conversation and refuses anything the malware scan has not approved; the
  // Go tests own those decisions. What a spec can only observe here is the
  // cross-layer contract: which id the browser asked for, and when.
  await page.route("**/api/files/attachments/*/content", async (route) => {
    const attachmentId = pathSegmentAfter(route.request().url(), "attachments");
    if (!attachmentId) {
      await route.fulfill({ status: 404 });
      return;
    }
    scenario.requests.attachmentContentFetches.push(attachmentId);
    await route.fulfill({
      status: 200,
      headers: {
        "Content-Type": "audio/wav",
        "Content-Disposition": 'attachment; filename="voice-message.wav"',
        "X-Content-Type-Options": "nosniff",
      },
      body: silentWav(),
    });
  });

  // Issue #1360: audio downloads as MP3. A spec that needs the conversion to
  // fail registers its own route for this path after installMessagingMocks.
  await page.route("**/api/files/attachments/*/audio.mp3", async (route) => {
    const attachmentId = pathSegmentAfter(route.request().url(), "attachments");
    if (!attachmentId) {
      await route.fulfill({ status: 404 });
      return;
    }
    scenario.requests.attachmentMP3Fetches.push(attachmentId);
    await route.fulfill({
      status: 200,
      headers: {
        "Content-Type": "audio/mpeg",
        "Content-Disposition": 'attachment; filename="voice-message.mp3"',
        "X-Content-Type-Options": "nosniff",
      },
      // One silent MPEG-1 Layer III frame header; the browser only saves it.
      body: Buffer.from([0xff, 0xfb, 0x90, 0x64, ...new Array(413).fill(0)]),
    });
  });

  await page.route("**/api/files/dm/*/attachments**", async (route) => {
    if (route.request().method() === "POST") {
      await acceptAttachmentUpload(route, scenario, "dm");
      return;
    }
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    const conversationID = pathSegmentAfter(route.request().url(), "dm");
    if (!conversationID || !assertConversationAccess(conversationID)) {
      await route.fulfill({ status: 404 });
      return;
    }
    await fulfillAttachmentListing(
      route,
      scenario,
      conversationID,
      scenario.conversationAttachments.get(conversationID) ?? [],
    );
  });

  await page.route("**/api/files/channels/*/attachments**", async (route) => {
    if (route.request().method() === "POST") {
      await acceptAttachmentUpload(route, scenario, "channels");
      return;
    }
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    const channelId = pathSegmentAfter(route.request().url(), "channels");
    if (!channelId || !assertConversationAccess(channelId)) {
      await route.fulfill({ status: 404 });
      return;
    }
    await fulfillAttachmentListing(
      route,
      scenario,
      channelId,
      scenario.channelAttachments.get(channelId) ?? [],
    );
  });
}

/**
 * GET /api/files/{collection}/{id}/attachments — one page, the way file-service
 * serves it (issue #897).
 *
 * The fixture list is already newest first. `limit` is clamped like the server's
 * (default 20, ceiling 50), `before` continues strictly after the row it names,
 * and `next_cursor` is present only when at least one more row exists. Ignoring
 * the query here would hand the panel everything on the first request and hide
 * exactly the regression a spec is meant to catch.
 *
 * The cursor is the last served id rather than the server's base64 token: it is
 * opaque to the client either way, and a readable one makes a failing spec
 * easier to read. An unknown cursor answers 400, as the server does.
 */
async function fulfillAttachmentListing(
  route: Route,
  scenario: MessagingScenario,
  targetId: string,
  attachments: AttachmentFixture[],
) {
  const query = new URL(route.request().url()).searchParams;
  const requested = Number.parseInt(query.get("limit") ?? "", 10);
  const limit = Number.isNaN(requested) || requested <= 0 ? 20 : Math.min(requested, 50);
  const before = query.get("before");
  scenario.requests.attachmentListings.push({ targetId, limit, before });

  const start = before === null ? 0 : attachments.findIndex((item) => item.id === before) + 1;
  if (start === 0 && before !== null) {
    await route.fulfill({ status: 400 });
    return;
  }
  const page = attachments.slice(start, start + limit);
  const hasMore = start + limit < attachments.length;
  await route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      data: {
        attachments: page,
        ...(hasMore ? { next_cursor: page[page.length - 1].id } : {}),
      },
    }),
  });
}

/**
 * Real, tiny PCM audio for the content route.
 *
 * Not a placeholder string: a spec that asserts a recording keeps *playing*
 * while it is downloaded needs bytes the browser can actually decode, and
 * uncompressed WAV is the one format that needs no codec to be present.
 */
function silentWav(seconds = 5): Buffer {
  const sampleRate = 8000;
  const samples = sampleRate * seconds;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  return wav;
}

/**
 * POST /api/files/{collection}/{id}/attachments — a draft upload (issue #516).
 *
 * The multipart part's own filename is recorded rather than derived: it is the
 * name a pasted screenshot was given on the way out, and the only place a spec
 * can observe it as the server would.
 */
async function acceptAttachmentUpload(
  route: Route,
  scenario: MessagingScenario,
  collection: string,
): Promise<void> {
  const request = route.request();
  // latin1: the part headers are ASCII and sit ahead of the binary body, which
  // utf-8 decoding would otherwise mangle before the filename is read.
  const body = request.postDataBuffer()?.toString("latin1") ?? "";
  const filename = /filename="([^"]*)"/.exec(body)?.[1] ?? "";
  const purpose = /name="purpose"\r?\n\r?\n([^\r\n]*)/.exec(body)?.[1] ?? "";
  const targetId = pathSegmentAfter(request.url(), collection) ?? "";
  scenario.requests.attachmentUploads.push({ targetId, filename, purpose });
  await route.fulfill({
    status: 201,
    contentType: "application/json",
    body: JSON.stringify({
      data: {
        id: `upload-${scenario.requests.attachmentUploads.length}`,
        filename,
        contentType: "image/png",
        size: body.length,
        status: "pending_scan",
        createdAt: "2026-07-15T12:03:00.000Z",
      },
    }),
  });
}

function pathSegmentAfter(url: string, collection: string): string | undefined {
  const path = new URL(url).pathname.split("/").filter(Boolean);
  const index = path.indexOf(collection);
  if (index === -1) return undefined;
  const segment = path[index + 1];
  return segment ? decodeURIComponent(segment) : undefined;
}

async function installWebSocketMock(
  page: Page,
  scenario: MessagingScenario,
  assertConversationAccess: ConversationAccessGuard,
  knownCalls: Array<{ callId: string; event: Record<string, unknown> }>,
  startSignedOut: boolean,
) {
  // Reaction toggles travel over the WebSocket, not REST (RF-08). The fake
  // socket below calls back into this exposed function so a toggle mutates
  // the same scenario state the REST message routes read, and a reload sees
  // the persisted reaction exactly like the real server would produce it.
  await page.exposeFunction(
    "__e2eToggleReaction",
    (
      messageId: string,
      emoji: string,
    ): { added: boolean; reactions: RawMessage["reactions"] } | undefined => {
      const location = findMessageLocation(scenario, messageId);
      if (!location || !assertConversationAccess(location.targetId)) return undefined;
      const reactions = location.message.reactions;
      const index = reactions.findIndex((reaction) => reaction.emoji === emoji);
      let updated: RawMessage["reactions"];
      let added: boolean;
      const me = { user_id: CURRENT_USER_ID, display_name: CURRENT_USER_NAME };
      const withoutMe = (users: Array<{ user_id: string; display_name: string }>) =>
        users.filter((user) => user.user_id !== CURRENT_USER_ID);
      if (index === -1) {
        updated = [...reactions, { emoji, count: 1, reacted_by_me: true, users: [me] }];
        added = true;
      } else if (reactions[index].reacted_by_me) {
        added = false;
        updated =
          reactions[index].count <= 1
            ? reactions.filter((_, i) => i !== index)
            : reactions.map((reaction, i) =>
                i === index
                  ? {
                      ...reaction,
                      count: reaction.count - 1,
                      reacted_by_me: false,
                      users: withoutMe(reaction.users),
                    }
                  : reaction,
              );
      } else {
        added = true;
        updated = reactions.map((reaction, i) =>
          i === index
            ? {
                ...reaction,
                count: reaction.count + 1,
                reacted_by_me: true,
                users: [...withoutMe(reaction.users), me],
              }
            : reaction,
        );
      }
      location.messages[location.index] = { ...location.message, reactions: updated };
      scenario.requests.reactions.push({ messageId, emoji, added });
      return { added, reactions: updated };
    },
  );

  await page.addInitScript(
    (args) => {
      const {
        accessToken,
        startSignedOut,
        targetKind,
        targetId,
        currentUserId,
        allowedTargets,
        presence,
        knownCalls: knownCallList,
      } = args;
      if (!startSignedOut) sessionStorage.setItem("nchat_at", accessToken);
      const allowed = new Set(allowedTargets);
      const sockets = new Set<StableWebSocket>();
      let createdSockets = 0;
      let closedSockets = 0;
      const sentMessages: Array<Record<string, unknown>> = [];
      // Who the server would report as present, per conversation. Seeded from
      // the same fixtures the REST responses use, and mutable so a spec can
      // change the world while the tab is disconnected and assert that
      // reconnecting adopts the new truth instead of replaying the old one.
      const presenceRosters: Record<string, Array<Record<string, unknown>>> = presence;
      // Every roster this mock answered with, so a spec can assert what each
      // conversation was actually told rather than waiting a fixed time.
      const deliveredSnapshots: Array<Record<string, unknown>> = [];
      // Resource (channel/dm) calls a dedicated tab resolves via call.sync
      // (RF-23/CALLS-546). Baked in via addInitScript args (not a runtime
      // exposeFunction) so it survives — and is already there for — the
      // very first call.sync a reload sends, matching achado #1's
      // reload/direct-open recovery scenarios. Unregistered ids keep
      // answering call_not_found.
      const knownCalls = new Map<string, Record<string, unknown>>(
        knownCallList.map((entry) => [entry.callId, entry.event]),
      );

      class StableWebSocket {
        static readonly CONNECTING = 0;
        static readonly OPEN = 1;
        static readonly CLOSING = 2;
        static readonly CLOSED = 3;
        readonly readyState = StableWebSocket.OPEN;
        onopen: ((event: Event) => void) | null = null;
        onmessage: ((event: MessageEvent) => void) | null = null;
        onerror: ((event: Event) => void) | null = null;
        onclose: ((event: CloseEvent) => void) | null = null;
        readonly subscriptions = new Set<string>();

        constructor() {
          createdSockets++;
          sockets.add(this);
          setTimeout(() => this.onopen?.(new Event("open")), 0);
        }

        send(data: string) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(data);
          } catch {
            return;
          }
          sentMessages.push(parsed);
          if (parsed["type"] === "call.sync") {
            const known = knownCalls.get(parsed["call_id"] as string);
            // Models both call.sync contracts the real backend serves side
            // by side (issue #614 blocker follow-up): legacy (no sync_id)
            // replies with the bare lifecycle fixture / an uncorrelated
            // call.error, exactly as before; correlated (sync_id present)
            // replies with a requester-only call.synced echoing sync_id, or a
            // call.error carrying that same value as response_to. resolveCall()
            // only ever sends the correlated form and deliberately ignores a
            // lifecycle-shaped reply for it — answering with the legacy shape
            // here would silently strand every dedicated-tab E2E.
            const syncId = parsed["sync_id"];
            const body =
              typeof syncId === "string"
                ? known
                  ? { type: "call.synced", sync_id: syncId, call: known["call"] }
                  : {
                      type: "call.error",
                      operation: "call.sync",
                      code: "call_not_found",
                      response_to: syncId,
                    }
                : (known ?? {
                    type: "call.error",
                    operation: "call.sync",
                    code: "call_not_found",
                  });
            queueMicrotask(() =>
              this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(body) })),
            );
            return;
          }
          if (parsed["type"] === "call.resource.sync") {
            const targetType = parsed["target_type"];
            const targetId = parsed["target_id"];
            let call: Record<string, unknown> | null = null;
            if (allowed.has(`${targetType}:${targetId}`)) {
              for (const event of knownCalls.values()) {
                const candidate = event["call"] as Record<string, unknown> | undefined;
                if (
                  candidate?.["target_type"] === targetType &&
                  candidate["target_id"] === targetId &&
                  candidate["status"] === "active"
                ) {
                  call = candidate;
                  break;
                }
              }
            }
            const body = {
              type: "call.resource.synced",
              sync_id: parsed["sync_id"],
              target_type: targetType,
              target_id: targetId,
              observed_at: new Date().toISOString(),
              call,
            };
            queueMicrotask(() =>
              this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(body) })),
            );
            return;
          }
          if (parsed["type"] === "subscribe" || parsed["type"] === "unsubscribe") {
            const kind = parsed["target_type"];
            const id = parsed["target_id"];
            if ((kind !== "channel" && kind !== "dm") || typeof id !== "string") return;
            const key = `${kind}:${id}`;
            if (parsed["type"] === "unsubscribe") {
              this.subscriptions.delete(key);
              return;
            }
            if (!allowed.has(key)) {
              queueMicrotask(() =>
                this.onmessage?.(
                  new MessageEvent("message", {
                    data: JSON.stringify({
                      type: "error",
                      operation: "subscribe",
                      code: "room_access_denied",
                      target_type: kind,
                      target_id: id,
                    }),
                  }),
                ),
              );
              return;
            }
            this.subscriptions.add(key);
            const snapshot = {
              type: "presence.snapshot",
              target_type: kind,
              target_id: id,
              // This conversation's roster, never the whole fixture: a user in
              // another channel has no business appearing here.
              users: presenceRosters[key] ?? [],
              // Complete: the fixture roster is the whole of what this mocked
              // server knows about this conversation. Only a complete snapshot
              // lets the client read absence as offline.
              complete: true,
              taken_at: new Date().toISOString(),
            };
            deliveredSnapshots.push(snapshot);
            queueMicrotask(() => {
              this.onmessage?.(
                new MessageEvent("message", {
                  data: JSON.stringify({
                    type: "subscribed",
                    operation: "subscribe",
                    target_type: kind,
                    target_id: id,
                  }),
                }),
              );
              // The server answers a subscribe with who is already present in
              // that target (RF-58). Emitting it here, after the ack and from
              // the current roster, is what lets a spec exercise the real
              // reconnect sequence: a new socket resubscribes and rebuilds its
              // presence from the snapshot rather than from stale memory.
              this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(snapshot) }));
            });
            return;
          }
          if (parsed["type"] !== "reaction.toggle") return;
          const messageId = parsed["message_id"] as string;
          const emoji = parsed["emoji"] as string;
          void (
            window as unknown as {
              __e2eToggleReaction: (
                messageId: string,
                emoji: string,
              ) => Promise<
                | {
                    added: boolean;
                    reactions: Array<{
                      emoji: string;
                      count: number;
                      users: Array<{ user_id: string; display_name: string }>;
                    }>;
                  }
                | undefined
              >;
            }
          )
            .__e2eToggleReaction(messageId, emoji)
            .then((result) => {
              if (!result) return;
              this.onmessage?.(
                new MessageEvent("message", {
                  data: JSON.stringify({
                    type: "reaction.updated",
                    target_type: targetKind,
                    target_id: targetId,
                    message_id: messageId,
                    reaction: {
                      message_id: messageId,
                      actor_user_id: currentUserId,
                      emoji,
                      added: result.added,
                      reactions: result.reactions,
                    },
                  }),
                }),
              );
            });
        }

        close() {
          closedSockets++;
          sockets.delete(this);
          this.onclose?.(new CloseEvent("close"));
        }
      }

      (
        window as unknown as {
          __e2eEmitMessageCreated: (event: { target_type: string; target_id: string }) => void;
        }
      ).__e2eEmitMessageCreated = (event) => {
        const key = `${event.target_type}:${event.target_id}`;
        for (const socket of sockets) {
          if (!socket.subscriptions.has(key)) continue;
          socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) }));
        }
      };
      (
        window as unknown as {
          __e2eHasSubscription: (kind: string, targetId: string) => boolean;
        }
      ).__e2eHasSubscription = (kind, targetId) => {
        const key = `${kind}:${targetId}`;
        return [...sockets].some((socket) => socket.subscriptions.has(key));
      };
      (
        window as unknown as {
          __e2eEmitWebSocketEvent: (event: Record<string, unknown>) => void;
        }
      ).__e2eEmitWebSocketEvent = (event) => {
        for (const socket of sockets) {
          socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) }));
        }
      };
      (
        window as unknown as {
          __e2eWebSocketMessages: () => Array<Record<string, unknown>>;
        }
      ).__e2eWebSocketMessages = () => [...sentMessages];
      (
        window as unknown as {
          __e2eWebSocketLifecycle: () => { created: number; closed: number; active: number };
        }
      ).__e2eWebSocketLifecycle = () => ({
        created: createdSockets,
        closed: closedSockets,
        active: sockets.size,
      });
      (
        window as unknown as { __e2eReceivedSnapshots: () => Array<Record<string, unknown>> }
      ).__e2eReceivedSnapshots = () => [...deliveredSnapshots];
      (
        window as unknown as {
          __e2eSetPresenceRoster: (
            targetKey: string,
            users: Array<Record<string, unknown>>,
          ) => void;
        }
      ).__e2eSetPresenceRoster = (targetKey, users) => {
        presenceRosters[targetKey] = users;
      };
      // A conversation this session did not have when the mocks were installed.
      // The allow-list is seeded from the sidebar fixture, so without this a
      // subscribe to a conversation created mid-test would be refused by a
      // server that had just announced it (issue #721).
      (
        window as unknown as { __e2eAllowConversation: (targetKey: string) => void }
      ).__e2eAllowConversation = (targetKey) => {
        allowed.add(targetKey);
      };
      // Drops every live socket the way a network failure would: no close
      // frame the client can distinguish, so it takes its normal reconnect
      // path rather than a test-only shortcut.
      (window as unknown as { __e2eDropWebSockets: () => void }).__e2eDropWebSockets = () => {
        for (const socket of [...sockets]) socket.close();
      };

      window.WebSocket = StableWebSocket as unknown as typeof WebSocket;
    },
    {
      accessToken: `e2e-at-${scenario.targetId}`,
      startSignedOut,
      targetKind: scenario.kind,
      targetId: scenario.targetId,
      currentUserId: CURRENT_USER_ID,
      allowedTargets: [
        ...scenario.sidebarChannels
          .filter((channel) => assertConversationAccess(channel.id))
          .map((channel) => `channel:${channel.id}`),
        ...scenario.sidebarDMs
          .filter((dm) => assertConversationAccess(dm.id))
          .map((dm) => `dm:${dm.id}`),
      ],
      presence: seedPresenceRosters(scenario) as unknown as Record<
        string,
        Array<Record<string, unknown>>
      >,
      knownCalls,
    },
  );
}

async function installSidebarMocks(page: Page, scenario: MessagingScenario) {
  // The sidebar footer identifies the signed-in user from the session, via
  // GET /api/auth/me. A spec that needs a different self profile (an avatar, no
  // name) registers its own route after this one, which then takes precedence.
  // Issue #1367: no conversation has scheduled messages unless a spec routes
  // these paths itself, after installMessagingMocks.
  await page.route(/\/api\/chat\/(channels|dm)\/[^/]+\/scheduled-messages$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { scheduled_messages: [] } }),
    }),
  );
  // Issue #1362: every spec starts with What's New already seen; the spec that
  // exercises the dialog routes this path itself, after installMessagingMocks.
  await page.route("**/api/auth/me/whats-new/*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { show: false } }),
    }),
  );
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: { id: CURRENT_USER_ID, display_name: CURRENT_USER_NAME },
      }),
    }),
  );

  // The sidebar footer's status control reads the viewer's own manual presence
  // (issue #798). Automatic unless a spec installs its own presence server
  // (presenceSettingsMock.ts), whose route then takes precedence.
  await page.route("**/api/chat/presence/me", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { state: null, expires_at: null, writable: true } }),
    }),
  );

  await page.route("**/api/chat/sidebar", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: sidebarResponseBody(scenario),
    }),
  );

  // fetchSidebarData()/fetchChannels() also fetch channel categories via
  // Promise.all — an unmocked route here rejects that whole call, so a
  // neutral empty-groups response keeps the sidebar's own data flow from
  // failing in specs that don't care about categories.
  await page.route("**/api/chat/channel-categories", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          groups: [],
        },
      }),
    }),
  );

  const mutateSidebarPin = async (route: Route) => {
    const request = route.request();
    const parts = new URL(request.url()).pathname.split("/");
    const marker = parts.indexOf("channels") >= 0 ? "channels" : "dm";
    const id = parts[parts.indexOf(marker) + 1];
    const item =
      marker === "channels"
        ? scenario.sidebarChannels.find((channel) => channel.id === id)
        : scenario.sidebarDMs.find((dm) => dm.id === id);
    if (!item) {
      await route.fulfill({ status: 404 });
      return;
    }
    const action = request.method() === "POST" ? "add" : "remove";
    scenario.requests.sidebarPins.push({ targetId: id, action });
    item.pinned_at = action === "add" ? "2026-08-12T10:00:00Z" : null;
    await route.fulfill({ status: 204 });
  };
  await page.route("**/api/chat/channels/*/sidebar-pin", mutateSidebarPin);
  await page.route("**/api/chat/dm/*/sidebar-pin", mutateSidebarPin);

  // Issue #1082: POST …/read, faithful to the backend's contract — the message
  // is resolved inside the conversation (anything else is the same 404 a
  // missing conversation gets), the cursor only moves forward, and the answer
  // is the read state after the write, which the sidebar then reports too. A
  // read_cursor other than "message" is refused, as the strict decoder does.
  const markConversationRead = async (route: Route) => {
    const request = route.request();
    const { targetType, id } = sidebarTargetFromURL(request.url());
    const body = readRequestBody(request.postData());
    if (!body) {
      await route.fulfill({ status: 400 });
      return;
    }
    const row = request.method() === "POST" ? sidebarRowFor(scenario, targetType, id) : undefined;
    const lastReadMessageId = body.last_read_message_id;
    const state = row && advanceReadCursor(scenario, targetType, id, lastReadMessageId);
    if (!state) {
      await route.fulfill({ status: 404 });
      return;
    }
    scenario.requests.reads.push({ targetId: id, lastReadMessageId: lastReadMessageId ?? null });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: state }),
    });
  };
  await page.route("**/api/chat/channels/*/read", markConversationRead);
  await page.route("**/api/chat/dm/*/read", markConversationRead);

  // Issue #1364: POST …/exposures, as the contract has it — 404 without the
  // capability or the conversation, 409 for a context that is not the current
  // one, and a 204 that says nothing about which ids counted. What the real
  // endpoint validates and stores is proven against PostgreSQL in chat-service.
  const recordExposures = async (route: Route) => {
    const { targetType, id } = sidebarTargetFromURL(route.request().url());
    const key = targetKey(targetType, id);
    const { exposure_context: context, message_ids: messageIds } = route
      .request()
      .postDataJSON() as { exposure_context: string; message_ids: string[] };
    let status = 204;
    if (messageIds.length < 1 || messageIds.length > 100) status = 400;
    else if (scenario.exposureContexts.size === 0) status = 404;
    else if (!sidebarRowFor(scenario, targetType, id)) status = 404;
    else if (scenario.exposureContexts.get(key) !== context) status = 409;
    scenario.requests.exposures.push({ targetId: id, context, messageIds, status });
    if (status === 204) {
      const recorded = scenario.exposures.get(key) ?? new Set<string>();
      scenario.exposures.set(key, recorded);
      for (const { id: messageId, sender_id } of scenario.messagesByTarget.get(key) ?? []) {
        if (messageIds.includes(messageId) && sender_id !== CURRENT_USER_ID) {
          recorded.add(messageId);
        }
      }
    }
    await route.fulfill({
      status,
      ...(status === 204 ? {} : { contentType: "application/json", body: errorBody("refused") }),
    });
  };
  await page.route("**/api/chat/channels/*/exposures", recordExposures);
  await page.route("**/api/chat/dm/*/exposures", recordExposures);

  const markConversationUnread = async (route: Route) => {
    const { targetType, id } = sidebarTargetFromURL(route.request().url());
    if (scenario.markUnreadStatus && scenario.markUnreadStatus >= 400) {
      await route.fulfill({
        status: scenario.markUnreadStatus,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "internal_error", message: "failed" } }),
      });
      return;
    }
    const body = route.request().postDataJSON() as { message_id?: string } | null;
    const messageId = body?.message_id;
    const key = targetKey(targetType, id);
    const messages = scenario.messagesByTarget.get(key) ?? [];
    const index = messageId ? messages.findIndex((m) => m.id === messageId) : -1;
    if (!messageId || index < 0) {
      await route.fulfill({ status: 404 });
      return;
    }
    const nextEpoch = (scenario.unreadEpochs.get(key) ?? 0) + 1;
    const prevCursor = index - 1;
    scenario.unreadEpochs.set(key, nextEpoch);
    scenario.readCursors.set(key, prevCursor);
    scenario.requests.unreads.push({ targetId: id, messageId });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: readStateAt(scenario, messages, prevCursor, nextEpoch) }),
    });
  };
  await page.route("**/api/chat/channels/*/unread", markConversationUnread);
  await page.route("**/api/chat/dm/*/unread", markConversationUnread);

  // Mute / unmute (issue #527). A per-user preference, so the mock stores it on
  // the fixture the sidebar payload is built from — that is what makes the state
  // survive a reload inside a scenario. The general channel is refused here for
  // the same reason the server refuses it in SQL.
  const mutateNotificationPref = async (route: Route) => {
    const request = route.request();
    const { targetType, id } = sidebarTargetFromURL(request.url());
    const item =
      targetType === "channel"
        ? scenario.sidebarChannels.find((channel) => channel.id === id)
        : scenario.sidebarDMs.find((dm) => dm.id === id);
    if (!item) {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: errorBody("not_found"),
      });
      return;
    }
    if (targetType === "channel" && isGeneralChannel(scenario, id)) {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: errorBody("not_found"),
      });
      return;
    }
    const muted = request.method() === "POST";
    scenario.requests.mutes.push({ targetType, targetId: id, muted });
    item.muted = muted;
    await route.fulfill({ status: 204 });
  };
  await page.route("**/api/chat/channels/*/mute", mutateNotificationPref);
  await page.route("**/api/chat/dm/*/mute", mutateNotificationPref);

  // Self-leave (issue #527). The conversation leaves this viewer's sidebar
  // because the canonical listing stops returning it — the same thing the real
  // server does — never because the client hid a row.
  const leaveConversation = async (route: Route) => {
    const request = route.request();
    if (request.method() !== "DELETE") {
      await route.fallback();
      return;
    }
    const { targetType, id } = sidebarTargetFromURL(request.url());
    if (targetType === "channel" && isGeneralChannel(scenario, id)) {
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        body: errorBody("forbidden"),
      });
      return;
    }
    const list = targetType === "channel" ? scenario.sidebarChannels : scenario.sidebarDMs;
    const index = list.findIndex((item) => item.id === id);
    if (index < 0) {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: errorBody("not_found"),
      });
      return;
    }
    scenario.requests.leaves.push({ targetType, targetId: id });
    list.splice(index, 1);
    await route.fulfill({ status: 204 });
  };
  await page.route("**/api/chat/channels/*/membership", leaveConversation);
  await page.route("**/api/chat/dm/*/membership", leaveConversation);

  // Group identity (issue #1026): PUT sets the emoji, DELETE returns the group
  // to Automático. Groups only, like the real statement; the server's catalog
  // check is modelled as "one non-markup value", which is all a spec needs.
  await page.route("**/api/chat/dm/*/avatar", async (route) => {
    const request = route.request();
    const id = decodeURIComponent(new URL(request.url()).pathname.split("/").at(-2) ?? "");
    const group = scenario.sidebarDMs.find((dm) => dm.id === id && dm.type === "group");
    if (!group || (request.method() !== "PUT" && request.method() !== "DELETE")) {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: errorBody("not_found"),
      });
      return;
    }
    if (request.method() === "DELETE") {
      scenario.requests.groupAvatars.push({ conversationId: id, emoji: null });
      delete group.avatar_emoji;
      await route.fulfill({ status: 204 });
      return;
    }
    const raw = (request.postDataJSON() ?? {}) as { emoji?: unknown };
    if (typeof raw.emoji !== "string" || raw.emoji === "" || raw.emoji.includes("<")) {
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: errorBody("bad_request"),
      });
      return;
    }
    scenario.requests.groupAvatars.push({ conversationId: id, emoji: raw.emoji });
    group.avatar_emoji = raw.emoji;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { id, avatar_emoji: raw.emoji } }),
    });
  });

  // Group rename (issue #527). Groups only: a 1:1 conversation is refused, the
  // way the real statement refuses it by requiring type = 'group'.
  await page.route("**/api/chat/dm/*", async (route) => {
    const request = route.request();
    if (request.method() !== "PATCH") {
      await route.fallback();
      return;
    }
    const { id } = sidebarTargetFromURL(request.url());
    const group = scenario.sidebarDMs.find((dm) => dm.id === id && dm.type === "group");
    if (!group) {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: errorBody("not_found"),
      });
      return;
    }
    const raw = (request.postDataJSON() ?? {}) as { title?: unknown };
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    if (!title) {
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: errorBody("bad_request"),
      });
      return;
    }
    scenario.requests.groupRenames.push({ conversationId: id, title });
    const previous = group.name;
    group.name = title;
    // One row, one name: the details projection the panel reads is the same
    // record the sidebar list is built from, so a rename moves both or the
    // mock would let a panel look stale in a way the real service cannot.
    const groupDetails = scenario.groupDetails.get(id);
    if (groupDetails) groupDetails.name = title;
    // The real rename writes a system message in the same transaction; the mock
    // appends the same structured event so the timeline can render it.
    appendConversationEvent(
      scenario,
      { kind: "dm", targetId: id },
      {
        event_type: "conversation_renamed",
        event_payload: { old_name: previous, new_name: title },
      },
    );
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { id, title } }),
    });
  });

  // Rename (issue #527). Models the real endpoint closely enough for the flows
  // that matter: PATCH only, the capability is re-checked server-side (a channel
  // without can_rename answers 403 however the request was produced), the name
  // is validated, and the channel keeps its id.
  await page.route("**/api/chat/channels/*", async (route) => {
    const request = route.request();
    if (request.method() !== "PATCH") {
      await route.fallback();
      return;
    }
    const id = new URL(request.url()).pathname.split("/").pop() ?? "";
    const channel = scenario.sidebarChannels.find((candidate) => candidate.id === id);
    if (!channel) {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: errorBody("not_found"),
      });
      return;
    }
    if (!channel.can_rename) {
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        body: errorBody("forbidden"),
      });
      return;
    }
    const raw = (request.postDataJSON() ?? {}) as { display_name?: unknown };
    const displayName = typeof raw.display_name === "string" ? raw.display_name.trim() : "";
    if (!displayName) {
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: errorBody("bad_request"),
      });
      return;
    }
    scenario.requests.channelRenames.push({ channelId: id, displayName });
    const previousName = channel.display_name;
    channel.display_name = displayName;
    // See the group rename above: the details projection is the same row.
    const channelDetails = scenario.channelDetails.get(id);
    if (channelDetails) channelDetails.display_name = displayName;
    appendConversationEvent(
      scenario,
      { kind: "channel", targetId: id },
      {
        event_type: "conversation_renamed",
        event_payload: { old_name: previousName, new_name: displayName },
      },
    );
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { id, display_name: displayName } }),
    });
  });
}

function errorBody(code: string): string {
  return JSON.stringify({ error: { code, message: code } });
}

/** Splits `/api/chat/{channels|dm}/{id}/...` into the pair the mocks key on. */
function sidebarTargetFromURL(url: string): { targetType: "channel" | "dm"; id: string } {
  const parts = new URL(url).pathname.split("/");
  const marker = parts.indexOf("channels") >= 0 ? "channels" : "dm";
  return {
    targetType: marker === "channels" ? "channel" : "dm",
    id: parts[parts.indexOf(marker) + 1] ?? "",
  };
}

function sidebarRowFor(
  scenario: MessagingScenario,
  targetType: "channel" | "dm",
  id: string,
): SidebarChannelFixture | SidebarDMFixture | undefined {
  return targetType === "channel"
    ? scenario.sidebarChannels.find((channel) => channel.id === id)
    : scenario.sidebarDMs.find((dm) => dm.id === id);
}

interface ReadRequestBody {
  last_read_message_id?: string;
  read_cursor?: string;
  read_order?: string;
}

/**
 * A read request's body, or undefined when the server would refuse it: the
 * only read_cursor it knows is "message". No last_read_message_id means "the
 * whole conversation".
 */
function readRequestBody(raw: string | null): ReadRequestBody | undefined {
  const body = raw ? (JSON.parse(raw) as ReadRequestBody) : {};
  return body.read_cursor === undefined || body.read_cursor === "message" ? body : undefined;
}

function positionOf(message: RawMessage | undefined): ReadPositionFixture {
  return message
    ? {
        created_at: message.created_at,
        message_id: message.id,
        message_seq: message.message_seq,
      }
    : null;
}

/** The read state a cursor at `cursor` (an index into `messages`) leaves. */
function readStateAt(
  scenario: MessagingScenario,
  messages: RawMessage[],
  cursor: number,
  epoch = 0,
): ReadStateFixture {
  const unread = messages
    .slice(cursor + 1)
    .filter((message) => message.status === "active" && message.sender_id !== CURRENT_USER_ID);
  const first = unread[0]?.message_seq;
  return {
    unread_count: first === undefined ? unread.length : Math.min(unread.length, 100),
    first_unread_seq: first,
    ...(scenario.countsMentions
      ? {
          unread_mention_count: unread.filter((message) =>
            message.body_text.includes(`(mention:user:${CURRENT_USER_ID})`),
          ).length,
        }
      : {}),
    read_through: cursor >= 0 ? positionOf(messages[cursor]) : null,
    unread_epoch: epoch,
  };
}

/**
 * GET /api/chat/sidebar as the server would answer it right now, for the given
 * viewer. A function rather than inline so a spec that holds a response (issue
 * #1103) can take it at the moment the request arrived and deliver it later.
 */
export function sidebarResponseBody(
  scenario: MessagingScenario,
  currentUserId: string = CURRENT_USER_ID,
): string {
  return JSON.stringify({
    data: {
      current_user_id: currentUserId,
      // Same id the simulated realtime events already carry as
      // workspace_id — the real contract always includes this object
      // (chatApi.ts reads sidebar.workspace?.id), so a mock that omits it
      // is not exercising the real shape.
      workspace: { id: "e2e-workspace", name: "E2E Workspace", slug: "e2e-workspace" },
      channels: scenario.sidebarChannels.map((row) => withReadState(scenario, "channel", row)),
      dm_conversations: scenario.sidebarDMs.map((row) => withReadState(scenario, "dm", row)),
      precise_read_cursor: true,
      message_seq_unread: scenario.messageSeqUnread,
      mark_unread: true,
    },
  });
}

/** A sidebar row as served: with its read state when it has a server cursor. */
function withReadState<T extends SidebarChannelFixture | SidebarDMFixture>(
  scenario: MessagingScenario,
  targetType: "channel" | "dm",
  row: T,
): T | (T & ReadStateFixture) {
  const key = targetKey(targetType, row.id);
  const cursor = scenario.readCursors.get(key);
  const context = scenario.exposureContexts.get(key);
  const exposure = context ? { exposure_context: context } : {};
  if (cursor === undefined) return { ...row, ...exposure };
  const epoch = scenario.unreadEpochs.get(key) ?? 0;
  return {
    ...row,
    ...exposure,
    ...readStateAt(scenario, scenario.messagesByTarget.get(key) ?? [], cursor, epoch),
  };
}

/**
 * The server's read cursor (issue #1082): the named message, or the newest
 * when none is named, never moving backwards. Undefined when the message is not
 * in the conversation. The mock's arrays are in timeline order, so the index is
 * the position.
 */
function advanceReadCursor(
  scenario: MessagingScenario,
  targetType: "channel" | "dm",
  id: string,
  lastReadMessageId: string | undefined,
): ReadStateFixture | undefined {
  const key = targetKey(targetType, id);
  const messages = scenario.messagesByTarget.get(key) ?? [];
  const index = lastReadMessageId
    ? messages.findIndex((message) => message.id === lastReadMessageId)
    : messages.length - 1;
  if (lastReadMessageId && index < 0) return undefined;
  const cursor = Math.max(scenario.readCursors.get(key) ?? -1, index);
  scenario.readCursors.set(key, cursor);
  return readStateAt(scenario, messages, cursor, scenario.unreadEpochs.get(key) ?? 0);
}

/** The general channel is structural; the mocks refuse it exactly as SQL does. */
function isGeneralChannel(scenario: MessagingScenario, channelId: string): boolean {
  return scenario.sidebarChannels.some((channel) => channel.id === channelId && channel.is_general);
}

/**
 * Appends the system message a mutation persists (issue #527).
 *
 * Structured, like the real row: an event type and a payload of facts, with the
 * actor being the message's sender. The sentence is the client's to build.
 */
function appendConversationEvent(
  scenario: MessagingScenario,
  target: { kind: TargetKind; targetId: string },
  event: { event_type: string; event_payload: Record<string, string> },
) {
  // messagesFor owns the map's key shape (kind + id) and creates the list when a
  // conversation has none yet, so appending through it keeps the event on the
  // same timeline the listing route serves.
  const existing = messagesFor(scenario, target.kind, target.targetId);
  existing.push(
    makeMessage({
      id: `${target.targetId}-event-${existing.length}`,
      kind: "system",
      sender_id: CURRENT_USER_ID,
      sender_display_name: CURRENT_USER_NAME,
      body_text: "",
      ...event,
    }),
  );
}

async function installInteractionMocks(
  page: Page,
  scenario: MessagingScenario,
  assertConversationAccess: ConversationAccessGuard,
) {
  await page.route("**/api/chat/reactions/allowed-emojis", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { emojis: ["👍", "🎉"], version: "16.0" } }),
    }),
  );

  await page.route("**/api/chat/messages/*/favorite", async (route) => {
    const request = route.request();
    const messageId = decodeMessageId(request.url(), 2);
    if (!messageId) {
      await route.fulfill({ status: 404 });
      return;
    }
    const location = findMessageLocation(scenario, messageId);
    if (location && !assertConversationAccess(location.targetId)) {
      await route.fulfill({ status: 403 });
      return;
    }
    if (request.method() === "POST") {
      scenario.requests.favorites.push({ messageId, action: "add" });
      if (!location) {
        await route.fulfill({ status: 404 });
        return;
      }
      location.messages[location.index] = { ...location.message, is_favorited: true };
      await route.fulfill({ status: 204 });
      return;
    }
    if (request.method() === "DELETE") {
      scenario.requests.favorites.push({ messageId, action: "remove" });
      if (location) {
        location.messages[location.index] = { ...location.message, is_favorited: false };
      }
      await route.fulfill({ status: 204 });
      return;
    }
    await route.fallback();
  });

  await page.route("**/api/chat/channels/*/messages/*/pin", (route) =>
    handlePinToggleRoute(route, scenario, "channel", assertConversationAccess),
  );
  await page.route("**/api/chat/dm/*/messages/*/pin", (route) =>
    handlePinToggleRoute(route, scenario, "dm", assertConversationAccess),
  );
  await page.route("**/api/chat/channels/*/pins", (route) =>
    handleListPinsRoute(route, scenario, "channel", assertConversationAccess),
  );
  await page.route("**/api/chat/dm/*/pins", (route) =>
    handleListPinsRoute(route, scenario, "dm", assertConversationAccess),
  );
}

async function installConversationMocks(page: Page, scenario: MessagingScenario) {
  await page.route("**/api/chat/dm-candidates**", async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          candidates: scenario.dmCandidates.map((candidate) => ({
            user_id: candidate.userId,
            display_name: candidate.displayName,
          })),
        },
      }),
    });
  });

  await page.route("**/api/chat/dms", async (route) => {
    const request = route.request();
    if (request.method() !== "POST") {
      await route.fallback();
      return;
    }
    const raw = (await request.postDataJSON()) as { other_user_id?: string };
    const otherUserId = raw.other_user_id ?? "";
    scenario.requests.dmCreates.push({ otherUserId });
    const candidate = scenario.dmCandidates.find((c) => c.userId === otherUserId);
    if (!candidate) {
      await route.fulfill({ status: 404 });
      return;
    }
    const existingDirect = scenario.sidebarDMs.find(
      (dm) => dm.type === "direct" && dm.counterpart?.user_id === otherUserId,
    );
    const conversationId = existingDirect?.id ?? `e2e-dm-with-${otherUserId}`;
    const created = !existingDirect;
    if (created) {
      scenario.sidebarDMs.push({
        id: conversationId,
        type: "direct",
        name: candidate.displayName,
        unread_count: 0,
        counterpart: {
          user_id: otherUserId,
          display_name: candidate.displayName,
        },
      });
    }
    if (!scenario.messagesByTarget.has(targetKey("dm", conversationId))) {
      scenario.messagesByTarget.set(targetKey("dm", conversationId), []);
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { conversation_id: conversationId, created } }),
    });
  });

  await page.route("**/api/chat/dms/group", async (route) => {
    const request = route.request();
    if (request.method() !== "POST") {
      await route.fallback();
      return;
    }
    const raw = (await request.postDataJSON()) as {
      participant_user_ids?: string[];
      title?: string;
      avatar_emoji?: string;
    };
    const participantUserIds = raw.participant_user_ids ?? [];
    scenario.requests.groupCreates.push({
      participantUserIds,
      title: raw.title ?? "",
      ...(raw.avatar_emoji !== undefined ? { avatarEmoji: raw.avatar_emoji } : {}),
    });
    const unknown = participantUserIds.some(
      (userId) => !scenario.dmCandidates.some((c) => c.userId === userId),
    );
    if (unknown) {
      await route.fulfill({ status: 404 });
      return;
    }
    const conversationId = `e2e-group-${scenario.requests.groupCreates.length}`;
    const name = raw.title?.trim() || "Grupo sem nome";
    scenario.sidebarDMs.push({
      id: conversationId,
      type: "group",
      name,
      unread_count: 0,
      ...(raw.avatar_emoji ? { avatar_emoji: raw.avatar_emoji } : {}),
    });
    scenario.messagesByTarget.set(targetKey("dm", conversationId), []);
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({ data: { conversation_id: conversationId } }),
    });
  });
}

/**
 * POST /api/chat/channels (issue #1025), modelling the server's contract: the
 * same Idempotency-Key with the same body replays the channel it created (200)
 * instead of creating another; a new key creates (201). A private channel
 * appears in the creator's sidebar with them as its only reader here — the
 * invitees' side is a separate page in the specs.
 */
interface ChannelCreateRequest {
  idempotencyKey: string | null;
  body: Record<string, unknown>;
  serialized: string;
}

interface CreatedChannelRecord {
  body: string;
  id: string;
}

/** Reads one creation and records it exactly as the browser sent it. */
function recordChannelCreate(scenario: MessagingScenario, route: Route): ChannelCreateRequest {
  const request = route.request();
  const idempotencyKey = request.headers()["idempotency-key"] ?? null;
  const body = (request.postDataJSON() ?? {}) as Record<string, unknown>;
  scenario.requests.channelCreates.push({ idempotencyKey, body });
  return { idempotencyKey, body, serialized: JSON.stringify(body) };
}

/** The server's state change: the channel row and an empty timeline. */
function createMockChannel(scenario: MessagingScenario, id: string, body: Record<string, unknown>) {
  scenario.sidebarChannels.push({
    id,
    slug: String(body.slug),
    display_name: String(body.display_name),
    type: body.type === "private" ? "private" : "public",
    can_write: true,
    unread_count: 0,
  });
  scenario.messagesByTarget.set(targetKey("channel", id), []);
}

/**
 * Answers a committed creation — or loses the answer, when the scenario asks
 * for it, which is the case an Idempotency-Key exists for.
 */
async function respondToChannelCreate(
  scenario: MessagingScenario,
  route: Route,
  created: { id: string; replayed: boolean; body: Record<string, unknown> },
) {
  if (scenario.channelCreateLostResponses > 0) {
    scenario.channelCreateLostResponses -= 1;
    await route.abort("failed");
    return;
  }
  const { id, body } = created;
  await route.fulfill({
    status: created.replayed ? 200 : 201,
    contentType: "application/json",
    body: JSON.stringify({
      data: { id, slug: body.slug, display_name: body.display_name, type: body.type },
    }),
  });
}

/**
 * POST /api/chat/channels (issue #1025), modelling the server's contract: the
 * same Idempotency-Key with the same body replays the channel it created (200);
 * the same key with another body is 409 idempotency_key_reused; a new key
 * creates (201). A private channel appears in the creator's sidebar with them
 * as its only reader here — the invitees' side is a separate page in the specs.
 */
async function installChannelCreateMock(page: Page, scenario: MessagingScenario) {
  const byKey = new Map<string, CreatedChannelRecord>();
  await page.route("**/api/chat/channels", async (route) => {
    if (route.request().method() !== "POST") {
      await route.fallback();
      return;
    }
    const request = recordChannelCreate(scenario, route);
    const previous = request.idempotencyKey ? byKey.get(request.idempotencyKey) : undefined;
    if (previous && previous.body !== request.serialized) {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: errorBody("idempotency_key_reused"),
      });
      return;
    }
    if (previous) {
      await respondToChannelCreate(scenario, route, {
        ...previous,
        replayed: true,
        body: request.body,
      });
      return;
    }
    const id = `e2e-channel-created-${byKey.size + 1}`;
    if (request.idempotencyKey) byKey.set(request.idempotencyKey, { body: request.serialized, id });
    createMockChannel(scenario, id, request.body);
    await respondToChannelCreate(scenario, route, { id, replayed: false, body: request.body });
  });
}

async function installMessageMocks(
  page: Page,
  scenario: MessagingScenario,
  expired: Set<string>,
  assertConversationAccess: ConversationAccessGuard,
) {
  await page.route("**/api/chat/messages/*/history?*", (route) => {
    const messageId = decodeMessageId(route.request().url(), 2);
    const message = messageId ? findMessageLocation(scenario, messageId)?.message : undefined;
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          history:
            message && message.is_edited
              ? [
                  {
                    body: "Texto original antes da edição",
                    body_format: message.body_format,
                    versioned_at: message.created_at,
                  },
                ]
              : [],
          offset: 0,
        },
      }),
    });
  });

  await page.route("**/api/chat/messages/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const messageId = decodeMessageId(request.url(), 1);
    if (!messageId) {
      await route.fulfill({ status: 404 });
      return;
    }
    const location = findMessageLocation(scenario, messageId);

    if (request.method() === "PATCH") {
      if (!location) {
        await route.fulfill({ status: 404 });
        return;
      }
      if (!assertConversationAccess(location.targetId)) {
        await route.fulfill({ status: 403 });
        return;
      }
      if (location.message.sender_id !== CURRENT_USER_ID) {
        await route.fulfill({ status: 403 });
        return;
      }
      const raw = (await request.postDataJSON()) as Record<string, unknown>;
      scenario.requests.patches.push({
        messageId,
        method: request.method(),
        endpoint: url.pathname,
        body: raw.body,
        body_format: raw.body_format,
        raw,
      });

      if (
        typeof raw.body !== "string" ||
        raw.body.trim() === "" ||
        !isBodyFormat(raw.body_format)
      ) {
        await route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "invalid_message_payload", message: "invalid message payload" },
          }),
        });
        return;
      }

      if (expired.has(messageId)) {
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "edit_window_expired", message: "edit window expired" },
          }),
        });
        return;
      }

      const previous = location.message;
      const updated = makeMessage({
        ...previous,
        body_text: raw.body,
        body_format: raw.body_format,
        is_edited: true,
        edit_count: previous.edit_count + 1,
        edited_at: "2026-07-15T12:05:00.000Z",
        updated_at: "2026-07-15T12:05:00.000Z",
      });
      location.messages[location.index] = updated;
      await fulfillMessage(route, updated);
      return;
    }

    if (request.method() === "DELETE") {
      if (!location) {
        await route.fulfill({ status: 404 });
        return;
      }
      if (!assertConversationAccess(location.targetId)) {
        await route.fulfill({ status: 403 });
        return;
      }
      if (location.message.sender_id !== CURRENT_USER_ID) {
        await route.fulfill({ status: 403 });
        return;
      }
      scenario.requests.deletes.push(messageId);
      const previous = location.message;
      const deleted = makeMessage({
        ...previous,
        body_text: undefined,
        status: "deleted",
        is_removed: true,
        deleted_at: "2026-07-15T12:10:00.000Z",
        updated_at: "2026-07-15T12:10:00.000Z",
        reactions: [],
        quoted: undefined,
      });
      location.messages[location.index] = deleted;
      await fulfillMessage(route, deleted);
      return;
    }

    await route.fallback();
  });

  await page.route("**/api/chat/channels/*/messages/*", async (route) => {
    await handleSingleTargetMessageRoute(route, scenario, "channel", assertConversationAccess);
  });

  await page.route("**/api/chat/dm/*/messages/*", async (route) => {
    await handleSingleTargetMessageRoute(route, scenario, "dm", assertConversationAccess);
  });

  await page.route("**/api/chat/channels/*/messages", async (route) => {
    await handleTargetMessagesRoute(route, scenario, "channel", assertConversationAccess);
  });

  await page.route("**/api/chat/dm/*/messages", async (route) => {
    await handleTargetMessagesRoute(route, scenario, "dm", assertConversationAccess);
  });

  await page.route("**/api/chat/channels/*/messages/forward", async (route) => {
    const request = route.request();
    const target = parseMessagesTarget(request.url(), "channel");
    const raw = (await request.postDataJSON()) as Record<string, unknown>;
    const sourceMessageId =
      typeof raw.source_message_id === "string" ? raw.source_message_id : undefined;
    const idempotencyKey = request.headers()["idempotency-key"];
    if (request.method() !== "POST" || !target) {
      await route.fulfill({ status: 404 });
      return;
    }
    if (!assertConversationAccess(target.targetId)) {
      await route.fulfill({ status: 403 });
      return;
    }
    const source = sourceMessageId ? findMessageLocation(scenario, sourceMessageId) : undefined;
    if (!source || source.message.is_removed) {
      await route.fulfill({ status: 404 });
      return;
    }
    if (!assertConversationAccess(source.targetId)) {
      await route.fulfill({ status: 403 });
      return;
    }
    scenario.requests.forwards.push({
      destinationChannelId: target.targetId,
      sourceMessageId,
      idempotencyKey,
      raw,
    });
    if (idempotencyKey) {
      const replay = scenario.forwardedByIdempotencyKey.get(idempotencyKey);
      if (replay) {
        if (
          replay.destinationChannelId !== target.targetId ||
          replay.sourceMessageId !== sourceMessageId
        ) {
          await route.fulfill({ status: 409 });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ data: replay.message }),
        });
        return;
      }
    }
    const destination = messagesFor(scenario, "channel", target.targetId);
    const created = makeMessage({
      id: `${target.targetId}-forward-${destination.length + 1}`,
      sender_id: CURRENT_USER_ID,
      sender_display_name: CURRENT_USER_NAME,
      body_text: source.message.body_text,
      body_format: source.message.body_format,
      created_at: "2026-07-15T12:04:00.000Z",
      updated_at: "2026-07-15T12:04:00.000Z",
      reactions: [],
      is_favorited: false,
      is_forwarded: true,
      quoted: undefined,
      reference: undefined,
    });
    destination.push(created);
    if (idempotencyKey && sourceMessageId) {
      scenario.forwardedByIdempotencyKey.set(idempotencyKey, {
        destinationChannelId: target.targetId,
        sourceMessageId,
        message: created,
      });
    }
    await fulfillMessage(route, created, 201);
  });

  await page.route("**/api/chat/**/message-references", async (route) => {
    const body = (await route.request().postDataJSON()) as { message_ids?: string[] };
    const references = (body.message_ids ?? []).map((messageId) => ({
      message_id: messageId,
      reference: findMessageLocation(scenario, messageId)?.message.reference ?? {
        available: false,
      },
    }));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { references } }),
    });
  });
}

async function handleSingleTargetMessageRoute(
  route: Route,
  scenario: MessagingScenario,
  routeKind: TargetKind,
  assertConversationAccess: ConversationAccessGuard,
) {
  const target = parseMessagesTarget(route.request().url(), routeKind);
  const messageId = decodeMessageId(route.request().url(), 1);
  const location = messageId ? findMessageLocation(scenario, messageId) : undefined;
  if (target && !assertConversationAccess(target.targetId)) {
    await route.fulfill({ status: 404 });
    return;
  }
  if (
    route.request().method() !== "GET" ||
    !target ||
    !location ||
    location.kind !== routeKind ||
    location.targetId !== target.targetId
  ) {
    await route.fulfill({ status: 404 });
    return;
  }
  await fulfillMessage(route, location.message);
}

async function handleTargetMessagesRoute(
  route: Route,
  scenario: MessagingScenario,
  routeKind: TargetKind,
  assertConversationAccess: ConversationAccessGuard,
) {
  const request = route.request();
  const target = parseMessagesTarget(request.url(), routeKind);
  if (!target) {
    await route.fulfill({ status: 404 });
    return;
  }
  // Mirrors the server: a non-participant gets the same 404 as a missing
  // conversation, never a 403 that would confirm the target exists.
  if (!assertConversationAccess(target.targetId)) {
    await route.fulfill({ status: 404 });
    return;
  }
  const messages = messagesFor(scenario, routeKind, target.targetId);

  if (request.method() === "GET") {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { messages, next_cursor: "" } }),
    });
    return;
  }

  if (request.method() === "POST") {
    const body = (await request.postDataJSON()) as {
      body_text?: string;
      body_format?: RawMessage["body_format"];
      parent_message_id?: string;
      referenced_message_id?: string;
      attachment_ids?: string[];
      priority?: string;
      acknowledgement_required?: boolean;
      persistent_notifications?: boolean;
    };
    const requests =
      routeKind === "channel" ? scenario.requests.channelPosts : scenario.requests.dmPosts;
    // Every field a spec may assert on has to be copied here by name: this is a
    // reconstruction, not the request object, so a field the recorder does not
    // know about reads back as `undefined` and looks exactly like a client that
    // never sent it. The attention axis (issues #821, #824, #825) is recorded
    // for both routes at once, because one send path serves channels and DMs.
    requests.push({
      body_text: body.body_text,
      parent_message_id: body.parent_message_id,
      referenced_message_id: body.referenced_message_id,
      attachment_ids: body.attachment_ids,
      priority: body.priority,
      acknowledgement_required: body.acknowledgement_required,
      persistent_notifications: body.persistent_notifications,
    });

    const parent = messages.find((message) => message.id === body.parent_message_id);
    const source = body.referenced_message_id
      ? findMessageLocation(scenario, body.referenced_message_id)
      : undefined;
    const created = makeMessage({
      id: `${target.targetId}-reply-${messages.length + 1}`,
      sender_id: CURRENT_USER_ID,
      sender_display_name: CURRENT_USER_NAME,
      body_text: body.body_text ?? "",
      body_format: body.body_format ?? (routeKind === "channel" ? "v3" : "v2"),
      created_at: "2026-07-15T12:03:00.000Z",
      updated_at: "2026-07-15T12:03:00.000Z",
      links: scenario.postLinks?.(body.body_text ?? ""),
      quoted: parent ? quoteFrom(parent) : undefined,
      reference: source
        ? {
            available: true,
            message_id: source.message.id,
            target_type: source.kind,
            target_id: source.targetId,
            target_label:
              source.targetId === scenario.targetId
                ? scenario.targetName
                : source.kind === "channel"
                  ? "Canal E2E"
                  : OTHER_USER_NAME,
            author_display_name: source.message.sender_display_name,
            body: source.message.body_text ?? "",
            body_format: source.message.body_format,
            created_at: source.message.created_at,
          }
        : undefined,
    });
    messages.push(created);
    await fulfillMessage(route, created);
    return;
  }

  await route.fallback();
}

async function fulfillMessage(route: Route, message: RawMessage, status = 200) {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify({ data: message }),
  });
}

function targetKey(kind: TargetKind, targetId: string): string {
  return `${kind}:${targetId}`;
}

function parseTargetKey(key: string): { kind: TargetKind; targetId: string } | undefined {
  const [kind, ...targetParts] = key.split(":");
  if ((kind !== "channel" && kind !== "dm") || targetParts.length === 0) {
    return undefined;
  }
  return { kind, targetId: targetParts.join(":") };
}

function parseMessagesTarget(
  url: string,
  expectedKind: TargetKind,
): { kind: TargetKind; targetId: string } | undefined {
  const path = new URL(url).pathname.split("/").filter(Boolean);
  const collection = expectedKind === "channel" ? "channels" : "dm";
  const collectionIndex = path.indexOf(collection);
  if (collectionIndex === -1 || path[collectionIndex + 2] !== "messages") {
    return undefined;
  }
  const targetId = path[collectionIndex + 1];
  return targetId ? { kind: expectedKind, targetId: decodeURIComponent(targetId) } : undefined;
}

function parsePinsListTarget(url: string, expectedKind: TargetKind): string | undefined {
  const path = new URL(url).pathname.split("/").filter(Boolean);
  const collection = expectedKind === "channel" ? "channels" : "dm";
  const collectionIndex = path.indexOf(collection);
  if (collectionIndex === -1 || path[collectionIndex + 2] !== "pins") {
    return undefined;
  }
  const targetId = path[collectionIndex + 1];
  return targetId ? decodeURIComponent(targetId) : undefined;
}

async function handlePinToggleRoute(
  route: Route,
  scenario: MessagingScenario,
  kind: TargetKind,
  assertConversationAccess: ConversationAccessGuard,
) {
  const request = route.request();
  const target = parseMessagesTarget(request.url(), kind);
  const messageId = decodeMessageId(request.url(), 2);
  if (!target || !messageId) {
    await route.fulfill({ status: 404 });
    return;
  }
  if (!assertConversationAccess(target.targetId)) {
    await route.fulfill({ status: 403 });
    return;
  }
  const location = findMessageLocation(scenario, messageId);
  if (!location || location.kind !== kind || location.targetId !== target.targetId) {
    await route.fulfill({ status: 404 });
    return;
  }
  const key = targetKey(kind, target.targetId);
  const pinned = scenario.pinnedIds.get(key) ?? new Set<string>();
  scenario.pinnedIds.set(key, pinned);

  if (request.method() === "POST") {
    scenario.requests.pins.push({ messageId, targetId: target.targetId, action: "add" });
    pinned.add(messageId);
    await route.fulfill({ status: 204 });
    return;
  }
  if (request.method() === "DELETE") {
    scenario.requests.pins.push({ messageId, targetId: target.targetId, action: "remove" });
    pinned.delete(messageId);
    await route.fulfill({ status: 204 });
    return;
  }
  await route.fallback();
}

async function handleListPinsRoute(
  route: Route,
  scenario: MessagingScenario,
  kind: TargetKind,
  assertConversationAccess: ConversationAccessGuard,
) {
  if (route.request().method() !== "GET") {
    await route.fallback();
    return;
  }
  const targetId = parsePinsListTarget(route.request().url(), kind);
  if (!targetId) {
    await route.fallback();
    return;
  }
  if (!assertConversationAccess(targetId)) {
    await route.fulfill({ status: 403 });
    return;
  }
  const pinnedIds = scenario.pinnedIds.get(targetKey(kind, targetId)) ?? new Set<string>();
  const messages = messagesFor(scenario, kind, targetId);
  const pins = messages
    .filter((message) => pinnedIds.has(message.id))
    .map((message) => ({
      message,
      pinned_by_user_id: CURRENT_USER_ID,
      pinned_at: "2026-07-15T12:06:00.000Z",
    }));
  await route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ data: { pins, total_count: pins.length } }),
  });
}

function decodeMessageId(url: string, trailingSegments: number): string | undefined {
  const path = new URL(url).pathname.split("/").filter(Boolean);
  const messageIndex = path.indexOf("messages");
  const idIndex = messageIndex + 1;
  if (messageIndex === -1 || path.length < idIndex + trailingSegments) {
    return undefined;
  }
  return decodeURIComponent(path[idIndex]);
}

function findMessageLocation(
  scenario: MessagingScenario,
  messageId: string,
):
  | {
      kind: TargetKind;
      targetId: string;
      messages: RawMessage[];
      index: number;
      message: RawMessage;
    }
  | undefined {
  for (const [key, messages] of scenario.messagesByTarget.entries()) {
    const parsed = parseTargetKey(key);
    if (!parsed) {
      continue;
    }
    const index = messages.findIndex((message) => message.id === messageId);
    if (index >= 0) {
      return { ...parsed, messages, index, message: messages[index] };
    }
  }
  return undefined;
}

function isBodyFormat(value: unknown): value is RawMessage["body_format"] {
  return value === "v1" || value === "v2" || value === "v3";
}

export function messageBubble(page: Page, messageId: string): Locator {
  return page.locator(`[data-testid="chat-msg-bubble"][data-message-id="${messageId}"]`);
}

export async function revealActions(page: Page, messageId: string): Promise<Locator> {
  const bubble = messageBubble(page, messageId);
  await expect(bubble).toBeVisible();
  // Playwright tracks a virtual mouse position across page.reload(): se o
  // cursor já estiver nas coordenadas do bubble (mesmo layout), hover() não
  // dispara um mousemove real e o onMouseEnter do React nunca é chamado.
  // Mover para longe primeiro garante um movimento real em qualquer cenário.
  await page.mouse.move(0, 0);
  await bubble.hover();
  return bubble;
}

/**
 * Issue #1238 (CQR R3): no toque, as ações de uma mensagem sem long-press estão
 * no modo de seleção do header da conversa — um toque simples na bolha a
 * seleciona e o header troca os seus controles por "Cancelar seleção" e "Ações
 * da mensagem". Devolve esse botão, já visível e com alvo de toque inteiro. Uma
 * mensagem já selecionada não é tocada de novo.
 *
 * `via: "keyboard"` seleciona pelo foco de teclado chegando à mensagem (o
 * Shift+Tab e o Tab de volta), o outro caminho sem long-press — para telas tão
 * baixas (320×210) que o composer cobre o que a lista mostra e não sobra ponto
 * da mensagem a tocar.
 */
export async function selectMessageActions(
  target: Locator,
  { via = "tap" }: { via?: "tap" | "keyboard" } = {},
): Promise<Locator> {
  const page = target.page();
  const actions = page.getByTestId("chat-msg-header").getByTestId("chat-selection-actions");
  const selected = () =>
    target.evaluate((shell) => shell.classList.contains("chat-msg-area__msg--selected"));
  if (!(await selected()) && via === "keyboard") {
    await target.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
  }
  if (!(await selected()) && via === "tap") {
    await target.locator(".chat-msg-area__msg-bubble").tap();
  }
  await expect.poll(selected).toBe(true);
  await expect(actions).toHaveCSS("width", "44px");
  return actions;
}

export async function fillComposer(page: Page, text: string) {
  const input = page.getByTestId("chat-composer-input");
  await expect(input).toBeVisible();
  await input.click();
  await page.keyboard.insertText(text);
  await expect(input).toContainText(text);
}

/**
 * Issue #875: a message the server acknowledged is not a draft. Asserts the
 * composer holds nothing of it — neither the text nor the quote of the
 * message it answered.
 */
export async function expectComposerConsumedTheSend(page: Page) {
  await expect(page.getByTestId("chat-composer-input")).toHaveText("");
  await expect(page.getByTestId("chat-composer-quote")).toHaveCount(0);
}

export async function replaceEditorText(page: Page, editor: Locator, text: string) {
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
  await page.keyboard.press("Backspace");
  await page.keyboard.type(text);
  await expect(editor).toHaveText(text);
}
