import { authenticatedFetch, type RequestSender } from "../lib/authClient";
import { ApiRequestError, apiFetch } from "../lib/api";
import type {
  Candidate,
  CreateMeetingPayload,
  MeetingAnswer,
  MeetingPatch,
  MeetingResult,
  MeetingRosterEntry,
  MeetingRSVP,
  MeetingSnapshot,
  MeetingTarget,
} from "./meetingTypes";

// Match the read-cursor transport: refresh may install another account's token.
// The caller retries only after the shell confirms identity, retaining its key/ID.
function meetingMutationSender(): RequestSender {
  let dispatched = false;
  return (url, init, parse) => {
    if (dispatched)
      return Promise.reject(
        new ApiRequestError(401, "identity_unconfirmed", "Meeting mutation not replayed"),
      );
    dispatched = true;
    return apiFetch(url, init, parse);
  };
}

const base = import.meta.env.VITE_CHAT_API_BASE_URL ?? "/api/chat";
export async function meetingCandidates(
  target: MeetingTarget,
  q: string,
  cursor: string,
  signal: AbortSignal,
) {
  const params = new URLSearchParams({ q, limit: "50" });
  if (cursor) params.set("cursor", cursor);
  const response = await authenticatedFetch<{ data: { items: Candidate[]; next_cursor?: string } }>(
    `${base}/meeting-candidates/${target.kind}/${encodeURIComponent(target.id)}?${params}`,
    { signal },
  );
  return response.data;
}
export function createMeeting(payload: CreateMeetingPayload, key: string) {
  return authenticatedFetch<{ meeting: MeetingResult; replayed: boolean }>(
    `${base}/meetings`,
    {
      method: "POST",
      headers: { "Idempotency-Key": key },
      body: JSON.stringify(payload),
    },
    async (response) => {
      const { data } = (await response.json()) as { data: MeetingResult };
      if (!data?.id || !["scheduled", "in_progress", "ended", "cancelled"].includes(data.status))
        throw new ApiRequestError(0, "invalid_response", "Invalid response");
      return { meeting: data, replayed: response.status === 200 };
    },
    meetingMutationSender(),
  );
}
export async function inviteAll(meetingId: string) {
  const response = await authenticatedFetch<{ data: { added: number } }>(
    `${base}/meetings/${encodeURIComponent(meetingId)}/participants/invite-all`,
    { method: "POST", body: "{}" },
    undefined,
    meetingMutationSender(),
  );
  if (!Number.isSafeInteger(response?.data?.added) || response.data.added < 0)
    throw new ApiRequestError(0, "invalid_response", "Invalid response");
  return response.data.added;
}

const MEETING_STATUSES: readonly string[] = ["scheduled", "in_progress", "ended", "cancelled"];
const JOIN_POLICIES: readonly string[] = [
  "invited_only",
  "conversation_members",
  "workspace_members_with_link",
];
const SNAPSHOT_STRINGS = [
  "workspace_id",
  "organizer_user_id",
  "title",
  "description",
  "starts_at",
  "ends_at",
  "timezone",
  "created_at",
  "updated_at",
] as const;

function isMeetingConversation(value: unknown): value is MeetingSnapshot["conversation"] {
  if (value === null) return true;
  if (typeof value !== "object") return false;
  const { kind, id } = value as Record<string, unknown>;
  return (kind === "channel" || kind === "dm") && typeof id === "string" && id !== "";
}

/**
 * Accepts only the representation this client renders. A response that names
 * another meeting, an unknown state or a non-positive version is not applied:
 * the store would otherwise converge to something the server never committed.
 */
export function isMeetingSnapshot(value: unknown, meetingId: string): value is MeetingSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const data = value as Record<string, unknown>;
  return isSameMeeting(data["id"], meetingId) && hasKnownState(data) && hasSnapshotShape(data);
}

function isSameMeeting(id: unknown, meetingId: string): boolean {
  return typeof id === "string" && id.toLowerCase() === meetingId.toLowerCase();
}

/** Closed sets and the version: what the store orders and renders by. */
function hasKnownState(data: Record<string, unknown>): boolean {
  const { status, join_policy: policy, version } = data;
  return (
    typeof status === "string" &&
    MEETING_STATUSES.includes(status) &&
    typeof policy === "string" &&
    JOIN_POLICIES.includes(policy) &&
    Number.isSafeInteger(version) &&
    (version as number) > 0
  );
}

function hasSnapshotShape(data: Record<string, unknown>): boolean {
  return (
    isMeetingConversation(data["conversation"]) &&
    SNAPSHOT_STRINGS.every((field) => typeof data[field] === "string") &&
    isOptionalCount(data["participant_count"]) &&
    hasDetailsShape(data)
  );
}

/** Absent (a server from before the field) or a non-negative integer. */
function isOptionalCount(value: unknown): boolean {
  return value === undefined || isCount(value);
}

function isCount(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** Issue #1058's fields: each absent (an older server) or well formed. */
function hasDetailsShape(data: Record<string, unknown>): boolean {
  const { rsvp_summary: summary, organizer_name: organizer, capabilities, viewer_rsvp: own } = data;
  return (
    (summary === undefined || isRSVPSummary(summary)) &&
    (organizer === undefined || typeof organizer === "string") &&
    (capabilities === undefined || isStringList(capabilities)) &&
    (own === undefined || isRSVP(own)) &&
    isOptionalInstant(data["join_opens_at"]) &&
    isOptionalInstant(data["join_closes_at"])
  );
}

const RSVP_ANSWERS = ["accepted", "tentative", "declined", "pending"] as const;

/** Absent, or an instant Date can read. */
function isOptionalInstant(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && !Number.isNaN(Date.parse(value)));
}

function isRSVP(value: unknown): value is MeetingRSVP {
  return (RSVP_ANSWERS as readonly unknown[]).includes(value);
}

function isRSVPSummary(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const summary = value as Record<string, unknown>;
  return RSVP_ANSWERS.every((answer) => isCount(summary[answer]));
}

function isStringList(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * The authorized read a client converges through (issue #1056). 404 and 403
 * surface as ApiRequestError; the realtime store reads them as "no longer
 * visible to this reader".
 */
export async function getMeeting(meetingId: string, signal: AbortSignal): Promise<MeetingSnapshot> {
  const response = await authenticatedFetch<{ data: unknown }>(
    `${base}/meetings/${encodeURIComponent(meetingId)}`,
    { signal },
  );
  if (!isMeetingSnapshot(response?.data, meetingId))
    throw new ApiRequestError(0, "invalid_response", "Invalid response");
  return response.data;
}

/** One mutation of an existing meeting, against the version the user saw. */
function mutateMeeting(meetingId: string, path: string, init: RequestInit, version: number) {
  return authenticatedFetch<{ data: unknown }>(
    `${base}/meetings/${encodeURIComponent(meetingId)}${path}`,
    { ...init, headers: { "If-Match": `"${version}"` } },
    undefined,
    meetingMutationSender(),
  ).then((response) => {
    if (!isMeetingSnapshot(response?.data, meetingId))
      throw new ApiRequestError(0, "invalid_response", "Invalid response");
    return response.data;
  });
}

/**
 * Changes the fields in `patch` (issue #1058). 412 means `version` is no longer
 * the meeting's: someone else changed it first.
 */
export function updateMeeting(
  meetingId: string,
  version: number,
  patch: MeetingPatch,
): Promise<MeetingSnapshot> {
  return mutateMeeting(meetingId, "", { method: "PATCH", body: JSON.stringify(patch) }, version);
}

/** Cancels the meeting. Repeating a cancel that already happened succeeds. */
export function cancelMeeting(meetingId: string, version: number): Promise<MeetingSnapshot> {
  return mutateMeeting(meetingId, "/cancel", { method: "POST", body: "{}" }, version);
}

/**
 * Records the reader's own answer (issue #1059). Idempotent on the server, but
 * never replayed after a token refresh: the answer belongs to whoever the
 * session was when it was sent.
 */
export async function setMeetingRSVP(
  meetingId: string,
  rsvp: MeetingAnswer,
): Promise<MeetingAnswer> {
  const response = await authenticatedFetch<{ data: unknown }>(
    `${base}/meetings/${encodeURIComponent(meetingId)}/rsvp`,
    { method: "PUT", body: JSON.stringify({ rsvp }) },
    undefined,
    meetingMutationSender(),
  );
  const answer = (response?.data as { rsvp?: unknown } | undefined)?.rsvp;
  if (answer !== rsvp) throw new ApiRequestError(0, "invalid_response", "Invalid response");
  return rsvp;
}

const MEETING_ROLES: readonly string[] = ["organizer", "cohost", "attendee"];

function isRosterEntry(value: unknown): value is MeetingRosterEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry["user_id"] === "string" &&
    MEETING_ROLES.includes(entry["role"] as string) &&
    isRSVP(entry["rsvp"]) &&
    typeof entry["display_name"] === "string"
  );
}

export interface MeetingRosterPage {
  items: MeetingRosterEntry[];
  next_cursor?: string;
}

/** One page of the roster, in the server's stable order. */
export async function meetingRoster(
  meetingId: string,
  cursor: string,
  signal: AbortSignal,
): Promise<MeetingRosterPage> {
  const params = new URLSearchParams({ limit: "50" });
  if (cursor) params.set("cursor", cursor);
  const response = await authenticatedFetch<{ data: unknown }>(
    `${base}/meetings/${encodeURIComponent(meetingId)}/participants?${params}`,
    { signal },
  );
  const page = response?.data as Partial<MeetingRosterPage> | undefined;
  if (!Array.isArray(page?.items) || !page.items.every(isRosterEntry))
    throw new ApiRequestError(0, "invalid_response", "Invalid response");
  return { items: page.items, next_cursor: page.next_cursor || undefined };
}

export function meetingError(error: unknown, bulk = false): string {
  if (!(error instanceof ApiRequestError))
    return "Não foi possível confirmar a operação. Tente novamente com segurança.";
  if (error.code === "identity_unconfirmed")
    return "Aguarde a confirmação da sessão e tente novamente. Seus dados estão preservados.";
  const messages: Record<number, string> = {
    0: "Resposta não confirmada. Verifique sua conexão e tente novamente; a mesma intenção será recuperada sem duplicar a reunião.",
    400: bulk
      ? "Não foi possível convidar todos. O limite é de 500 elegíveis; acima disso, utilize seleção parcial ao agendar. Você pode finalizar com a seleção original."
      : "Revise os dados e a seleção. Alguma pessoa pode não estar mais disponível.",
    401: "Sua sessão expirou. Entre novamente para continuar.",
    403: "Você não tem permissão para realizar esta operação.",
    404: "A conversa ou reunião não está mais disponível.",
    409: "A intenção está em conflito com o estado no servidor. Preserve estes dados e verifique antes de iniciar outro agendamento.",
    413: "A seleção excede o tamanho permitido. Remova algumas pessoas.",
    429: "Muitas solicitações. Aguarde um minuto e tente novamente.",
    500: "O serviço não confirmou a operação. Tente novamente com segurança.",
    503: "Serviço temporariamente indisponível. Tente novamente com segurança.",
  };
  return (
    messages[error.status] ??
    "Não foi possível confirmar a operação. Tente novamente com segurança."
  );
}

export function candidateError(error: unknown): string {
  if (error instanceof ApiRequestError && [401, 403, 404, 429].includes(error.status))
    return meetingError(error);
  return "Não foi possível buscar participantes. Verifique a conexão e tente novamente.";
}
