export interface MeetingTarget {
  kind: "channel" | "dm";
  id: string;
  name: string;
  direct: boolean;
}
export type JoinPolicy = "invited_only" | "conversation_members" | "workspace_members_with_link";
export interface Candidate {
  user_id: string;
  display_name: string;
}
export interface MeetingDraft {
  title: string;
  description: string;
  date: string;
  time: string;
  timezone: string;
  duration: string;
  customDuration: string;
  occurrence: "" | "earlier" | "later";
  joinPolicy: JoinPolicy;
  participants: Candidate[];
  inviteAll: boolean;
}
export interface CreateMeetingPayload {
  title: string;
  description: string;
  starts_at: string;
  ends_at: string;
  timezone: string;
  join_policy: JoinPolicy;
  conversation: { kind: "channel" | "dm"; id: string };
  participants: { user_id: string; role: "attendee" }[];
}
export interface MeetingResult {
  id: string;
  status: "scheduled" | "in_progress" | "ended" | "cancelled";
  version: number;
  starts_at: string;
  ends_at: string;
  timezone: string;
}
export type MeetingErrors = Partial<Record<keyof MeetingDraft, string>>;
export type MeetingOperation =
  | { stage: "editing" }
  | { stage: "creating" }
  | { stage: "create-error"; message: string; uncertain: boolean }
  | { stage: "inviting"; meeting: MeetingResult; replayed: boolean }
  | { stage: "invite-error"; meeting: MeetingResult; replayed: boolean; message: string }
  | { stage: "complete"; meeting: MeetingResult; replayed: boolean; added?: number };
export type MeetingStatus = MeetingResult["status"];
/** The meeting as GET /api/chat/meetings/{id} returns it (issue #1056). */
export interface MeetingSnapshot {
  id: string;
  workspace_id: string;
  organizer_user_id: string;
  conversation: { kind: "channel" | "dm"; id: string } | null;
  title: string;
  description: string;
  starts_at: string;
  ends_at: string;
  timezone: string;
  join_policy: JoinPolicy;
  status: MeetingStatus;
  version: number;
  created_at: string;
  updated_at: string;
  /**
   * Roster size (issue #1057). Optional: a server from before #1057 does not
   * send it, and the card then simply does not count.
   */
  participant_count?: number;
  /**
   * What the details show beside the meeting (issue #1058). Optional for the
   * same reason; only the read carries them, never a mutation response.
   */
  rsvp_summary?: MeetingRSVPSummary;
  /** Empty when the organizer's account no longer exists. */
  organizer_name?: string;
  /**
   * What this reader may do now, as the server decided it. Absent means
   * nothing: details offer no action the server has not granted.
   */
  capabilities?: MeetingCapability[];
  /** The reader's own answer (issue #1059); absent off the roster. */
  viewer_rsvp?: MeetingRSVP;
  /**
   * When this reader may enter the meeting's call (issue #1060). Absent when
   * they may not join it, or the server does not offer meeting calls.
   */
  join_opens_at?: string;
  join_closes_at?: string;
}
export type MeetingCapability =
  | "meeting:update"
  | "meeting:change_join_policy"
  | "meeting:cancel"
  | "meeting:manage_participants"
  | "meeting:join"
  | "meeting:rsvp";
export interface MeetingRSVPSummary {
  accepted: number;
  tentative: number;
  declined: number;
  pending: number;
}
export type MeetingRSVP = keyof MeetingRSVPSummary;
/** What a participant answers; pending is only where an invitation starts. */
export type MeetingAnswer = Exclude<MeetingRSVP, "pending">;
export type MeetingRole = "organizer" | "cohost" | "attendee";
/** A participant as GET …/participants lists it (issue #1058). */
export interface MeetingRosterEntry {
  user_id: string;
  role: MeetingRole;
  rsvp: MeetingRSVP;
  /** Empty when the account no longer exists. */
  display_name: string;
}
/** The fields PATCH /api/chat/meetings/{id} changes; an absent one is kept. */
export type MeetingPatch = Partial<
  Pick<
    MeetingSnapshot,
    "title" | "description" | "starts_at" | "ends_at" | "timezone" | "join_policy"
  >
>;
