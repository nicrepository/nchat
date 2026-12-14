/**
 * What the meeting details decide (issue #1058). Pure: the details own no
 * domain rule. What a reader may do is the server's `capabilities`; what an
 * edit sends is the subset of fields the reader changed, checked by the same
 * validation as scheduling and by the server again.
 */

import { Temporal } from "@js-temporal/polyfill";

import { ApiRequestError } from "../lib/api";
import { meetingError } from "./meetingApi";
import {
  durationPresets,
  meetingInterval,
  normalizeMeetingText,
  validTimezone,
} from "./meetingTime";
import type {
  JoinPolicy,
  MeetingCapability,
  MeetingDraft,
  MeetingPatch,
  MeetingRSVPSummary,
  MeetingSnapshot,
} from "./meetingTypes";

export function canMeeting(meeting: MeetingSnapshot, capability: MeetingCapability): boolean {
  return meeting.capabilities?.includes(capability) ?? false;
}

const PRESET_MINUTES = new Set<string>(
  durationPresets.map(([value]) => value).filter((value) => value !== "custom"),
);

/**
 * The scheduling form's draft for an existing meeting: its civil start in its
 * own zone, its length and its join policy. A start that falls in a repeated
 * hour keeps the occurrence it is, so an untouched edit sends nothing.
 */
export function draftFromMeeting(meeting: MeetingSnapshot): MeetingDraft {
  const zone = validTimezone(meeting.timezone) ? meeting.timezone : "UTC";
  const start = Temporal.Instant.from(meeting.starts_at).toZonedDateTimeISO(zone);
  const minutes = String(
    Math.round((Date.parse(meeting.ends_at) - Date.parse(meeting.starts_at)) / 60_000),
  );
  const preset = PRESET_MINUTES.has(minutes);
  return {
    title: meeting.title,
    description: meeting.description,
    date: start.toPlainDate().toString(),
    time: start.toPlainTime().toString({ smallestUnit: "minute" }),
    timezone: zone,
    duration: preset ? minutes : "custom",
    customDuration: preset ? "" : minutes,
    occurrence: occurrenceOf(start),
    joinPolicy: meeting.join_policy,
    participants: [],
    inviteAll: false,
  };
}

function occurrenceOf(start: Temporal.ZonedDateTime): MeetingDraft["occurrence"] {
  const civil = start.toPlainDateTime();
  const earlier = civil.toZonedDateTime(start.timeZoneId, { disambiguation: "earlier" });
  const later = civil.toZonedDateTime(start.timeZoneId, { disambiguation: "later" });
  if (earlier.epochNanoseconds === later.epochNanoseconds) return "";
  return start.epochNanoseconds === earlier.epochNanoseconds ? "earlier" : "later";
}

const TEMPORAL_FIELDS = [
  "date",
  "time",
  "timezone",
  "duration",
  "customDuration",
  "occurrence",
] as const satisfies readonly (keyof MeetingDraft)[];

/**
 * The fields the reader changed from `baseline`, the draft the edit started
 * from — never the whole meeting, so saving over a newer version keeps what
 * someone else changed in the other fields. `draft` must be valid.
 */
export function meetingPatch(baseline: MeetingDraft, draft: MeetingDraft): MeetingPatch {
  const patch: MeetingPatch = {};
  const title = normalizeMeetingText(draft.title);
  if (title !== normalizeMeetingText(baseline.title)) patch.title = title;
  const description = normalizeMeetingText(draft.description);
  if (description !== normalizeMeetingText(baseline.description)) patch.description = description;
  if (draft.joinPolicy !== baseline.joinPolicy) patch.join_policy = draft.joinPolicy;
  if (TEMPORAL_FIELDS.some((field) => draft[field] !== baseline[field])) {
    const { starts_at, ends_at } = meetingInterval(draft);
    Object.assign(patch, { starts_at, ends_at });
    const timezone = normalizeMeetingText(draft.timezone);
    if (timezone !== baseline.timezone) patch.timezone = timezone;
  }
  return patch;
}

export const JOIN_POLICY_LABELS: Record<JoinPolicy, string> = {
  invited_only: "Somente pessoas convidadas",
  conversation_members: "Pessoas com acesso à conversa",
  workspace_members_with_link: "Membros do workspace com o link (exceto guests)",
};

const RSVP_LABELS: [keyof MeetingRSVPSummary, string, string][] = [
  ["accepted", "confirmou", "confirmaram"],
  ["tentative", "talvez", "talvez"],
  ["declined", "recusou", "recusaram"],
  ["pending", "sem resposta", "sem resposta"],
];

/** "2 confirmaram · 1 talvez · 4 sem resposta": only the answers someone gave. */
export function rsvpSummaryText(summary: MeetingRSVPSummary): string {
  const parts = RSVP_LABELS.filter(([answer]) => summary[answer] > 0).map(
    ([answer, one, many]) => `${summary[answer]} ${summary[answer] === 1 ? one : many}`,
  );
  return parts.length ? parts.join(" · ") : "Ninguém na lista de participantes";
}

/** "1 h 30 min", "45 min", "2 h". */
export function meetingDurationText(meeting: Pick<MeetingSnapshot, "starts_at" | "ends_at">) {
  const minutes = Math.round(
    (Date.parse(meeting.ends_at) - Date.parse(meeting.starts_at)) / 60_000,
  );
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${rest} min`;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/** The query parameter that opens a meeting's details in its conversation. */
export const MEETING_DETAILS_PARAM = "meeting";

/** The link that opens these details, or null for a meeting without a conversation. */
export function meetingDetailsHref(meeting: MeetingSnapshot): string | null {
  if (!meeting.conversation) return null;
  const { kind, id } = meeting.conversation;
  const query = new URLSearchParams({ [MEETING_DETAILS_PARAM]: meeting.id });
  return `/chat/${kind}/${encodeURIComponent(id)}?${query}`;
}

/** Someone changed the meeting after the version this write was based on. */
export function isStaleMeetingVersion(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 412;
}

// A write whose answer was lost is safe to repeat: it carries the version it
// was based on, so a repeat of one that did commit is refused as stale.
const UNCONFIRMED =
  "Não foi possível confirmar a alteração. Verifique sua conexão e tente de novo.";

const DETAILS_ERRORS: Record<number, string> = {
  0: UNCONFIRMED,
  500: UNCONFIRMED,
  502: UNCONFIRMED,
  503: UNCONFIRMED,
  504: UNCONFIRMED,
  400: "O servidor não aceitou estes dados. Revise os campos e tente novamente.",
  403: "Você não tem mais permissão para alterar esta reunião.",
  404: "Esta reunião não está mais disponível para você.",
  409: "A reunião já foi encerrada ou cancelada e não pode mais ser alterada.",
};

/** What a failed edit or cancellation tells the reader; their form is kept. */
export function meetingDetailsError(error: unknown): string {
  const status = error instanceof ApiRequestError ? error.status : 0;
  return DETAILS_ERRORS[status] ?? meetingError(error);
}

const MEETING_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The meeting a link asks to open, or null for none or anything that is not a
 * meeting id — a malformed link opens nothing rather than a request.
 */
export function meetingIdFromParam(value: string | null): string | null {
  return value && MEETING_ID_PATTERN.test(value) ? value.toLowerCase() : null;
}

/** All the details need of a reader's conversation: how it is named. */
export interface NamedConversation {
  id: string;
  name: string;
}
export type NamedDirectConversation = NamedConversation & { type: string };

/** Where the meeting was scheduled, as this reader's conversation list names it. */
export function meetingConversationLabel(
  meeting: MeetingSnapshot,
  channels: readonly NamedConversation[],
  dms: readonly NamedDirectConversation[],
): string {
  const where = meeting.conversation;
  if (!where) return "Sem conversa vinculada";
  if (where.kind === "channel") {
    const channel = channels.find((item) => item.id === where.id);
    return channel ? `Canal #${channel.name}` : "Canal indisponível para você";
  }
  const dm = dms.find((item) => item.id === where.id);
  if (!dm) return "Conversa indisponível para você";
  return dm.type === "group" ? `Grupo ${dm.name}` : `Conversa direta com ${dm.name}`;
}
