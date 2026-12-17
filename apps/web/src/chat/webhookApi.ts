import { authenticatedFetch } from "../lib/authClient";

export type WebhookConversationKind = "channel" | "group" | "direct";
export type WebhookDirection = "incoming" | "outgoing";
export type WebhookConsentStatus = "not_required" | "pending" | "approved" | "revoked";
export type WebhookHealth = "active" | "failing" | "auto_disabled";

export const WEBHOOK_EVENT_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "message.created", label: "Mensagem criada (message.created)" },
  { value: "message.updated", label: "Mensagem editada (message.updated)" },
  { value: "message.deleted", label: "Mensagem removida (message.deleted)" },
  { value: "reaction.added", label: "Reação adicionada (reaction.added)" },
  { value: "reaction.removed", label: "Reação removida (reaction.removed)" },
  { value: "member.added", label: "Membro adicionado (member.added)" },
  { value: "member.removed", label: "Membro removido (member.removed)" },
  { value: "conversation.updated", label: "Conversa atualizada (conversation.updated)" },
];

export interface ConversationWebhook {
  id: string;
  direction: WebhookDirection;
  name: string;
  avatarUrl?: string;
  targetUrl?: string;
  events: string[];
  credentialHint: string;
  enabled: boolean;
  allowMassMentions: boolean;
  consentStatus: WebhookConsentStatus;
  consentedBy?: string;
  health: WebhookHealth;
  consecutiveFailures: number;
  lastDeliveryAt?: string;
  lastDeliveryStatus?: number;
  lastDeliveryError?: string;
  nextRetryAt?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  canEdit: boolean;
  canDelete: boolean;
  canDecideConsent: boolean;
}

export interface ListWebhooksResult {
  canManage: boolean;
  isDM: boolean;
  activeCount: number;
  pendingConsentCount: number;
  webhooks: ConversationWebhook[];
}

export interface WebhookSecretReveal {
  webhook: ConversationWebhook;
  secret: string;
  incomingUrl?: string;
}

export interface ManualWebhookTestResult {
  success: boolean;
  statusCode?: number;
  latencyMs: number;
  error?: string;
}

export interface CreateWebhookPayload {
  direction: WebhookDirection;
  name: string;
  avatarUrl?: string;
  targetUrl?: string;
  events?: string[];
  allowMassMentions?: boolean;
}

export interface UpdateWebhookPayload {
  name?: string;
  avatarUrl?: string;
  targetUrl?: string;
  events?: string[];
  enabled?: boolean;
  allowMassMentions?: boolean;
}

interface RawWebhook {
  id: string;
  direction: string;
  name: string;
  avatar_url?: string;
  target_url?: string;
  events?: string[];
  credential_hint: string;
  enabled: boolean;
  allow_mass_mentions?: boolean;
  consent_status: string;
  consented_by?: string;
  health: string;
  consecutive_failures?: number;
  last_delivery_at?: string;
  last_delivery_status?: number;
  last_delivery_error?: string;
  next_retry_at?: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  can_edit?: boolean;
  can_delete?: boolean;
  can_decide_consent?: boolean;
}

interface RawListResponse {
  can_manage?: boolean;
  is_dm?: boolean;
  active_count?: number;
  pending_consent_count?: number;
  webhooks?: RawWebhook[];
}

interface RawCreateResponse {
  webhook: RawWebhook;
  secret: string;
  incoming_url?: string;
}

interface RawTestResponse {
  success?: boolean;
  status_code?: number;
  latency_ms?: number;
  error?: string;
}

function webhooksBase(kind: WebhookConversationKind, conversationId: string): string {
  const prefix = kind === "channel" ? "channels" : "dm";
  return `/api/chat/${prefix}/${encodeURIComponent(conversationId)}/webhooks`;
}

function nonEmptyString(value?: string): string | undefined {
  return value || undefined;
}

function mapDeliveryFields(raw: RawWebhook) {
  return {
    lastDeliveryAt: nonEmptyString(raw.last_delivery_at),
    lastDeliveryStatus: raw.last_delivery_status,
    lastDeliveryError: nonEmptyString(raw.last_delivery_error),
    nextRetryAt: nonEmptyString(raw.next_retry_at),
  };
}

function mapWebhook(raw: RawWebhook): ConversationWebhook {
  return {
    id: raw.id,
    direction: raw.direction === "outgoing" ? "outgoing" : "incoming",
    name: raw.name,
    avatarUrl: nonEmptyString(raw.avatar_url),
    targetUrl: nonEmptyString(raw.target_url),
    events: Array.isArray(raw.events) ? raw.events : [],
    credentialHint: raw.credential_hint,
    enabled: Boolean(raw.enabled),
    allowMassMentions: raw.allow_mass_mentions === true,
    consentStatus: (raw.consent_status as WebhookConsentStatus) || "not_required",
    consentedBy: nonEmptyString(raw.consented_by),
    health: (raw.health as WebhookHealth) || "active",
    consecutiveFailures: raw.consecutive_failures ?? 0,
    ...mapDeliveryFields(raw),
    createdBy: raw.created_by,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    canEdit: Boolean(raw.can_edit),
    canDelete: Boolean(raw.can_delete),
    canDecideConsent: Boolean(raw.can_decide_consent),
  };
}

export async function listConversationWebhooks(
  kind: WebhookConversationKind,
  conversationId: string,
  signal?: AbortSignal,
): Promise<ListWebhooksResult> {
  const { data: raw } = await authenticatedFetch<{ data: RawListResponse }>(
    webhooksBase(kind, conversationId),
    { method: "GET", signal },
  );
  return {
    canManage: raw.can_manage === true,
    isDM: raw.is_dm === true,
    activeCount: raw.active_count ?? 0,
    pendingConsentCount: raw.pending_consent_count ?? 0,
    webhooks: Array.isArray(raw.webhooks) ? raw.webhooks.map(mapWebhook) : [],
  };
}

export async function createConversationWebhook(
  kind: WebhookConversationKind,
  conversationId: string,
  payload: CreateWebhookPayload,
): Promise<WebhookSecretReveal> {
  const { data: raw } = await authenticatedFetch<{ data: RawCreateResponse }>(
    webhooksBase(kind, conversationId),
    {
      method: "POST",
      body: JSON.stringify({
        direction: payload.direction,
        name: payload.name,
        avatar_url: payload.avatarUrl ?? "",
        target_url: payload.targetUrl ?? "",
        events: payload.events ?? [],
        ...(payload.allowMassMentions ? { allow_mass_mentions: true } : {}),
      }),
    },
  );
  return {
    webhook: mapWebhook(raw.webhook),
    secret: raw.secret,
    incomingUrl: raw.incoming_url || undefined,
  };
}

export async function updateConversationWebhook(
  kind: WebhookConversationKind,
  conversationId: string,
  webhookId: string,
  payload: UpdateWebhookPayload,
): Promise<ConversationWebhook> {
  const body: Record<string, unknown> = {};
  if (payload.name !== undefined) body.name = payload.name;
  if (payload.avatarUrl !== undefined) body.avatar_url = payload.avatarUrl;
  if (payload.targetUrl !== undefined) body.target_url = payload.targetUrl;
  if (payload.events !== undefined) body.events = payload.events;
  if (payload.enabled !== undefined) body.enabled = payload.enabled;
  if (payload.allowMassMentions !== undefined) {
    body.allow_mass_mentions = payload.allowMassMentions;
  }
  const { data: raw } = await authenticatedFetch<{ data: RawWebhook }>(
    `${webhooksBase(kind, conversationId)}/${encodeURIComponent(webhookId)}`,
    { method: "PATCH", body: JSON.stringify(body) },
  );
  return mapWebhook(raw);
}

export async function rotateConversationWebhookSecret(
  kind: WebhookConversationKind,
  conversationId: string,
  webhookId: string,
): Promise<WebhookSecretReveal> {
  const { data: raw } = await authenticatedFetch<{ data: RawCreateResponse }>(
    `${webhooksBase(kind, conversationId)}/${encodeURIComponent(webhookId)}/rotate-secret`,
    { method: "POST" },
  );
  return {
    webhook: mapWebhook(raw.webhook),
    secret: raw.secret,
    incomingUrl: raw.incoming_url || undefined,
  };
}

export async function testConversationWebhook(
  kind: WebhookConversationKind,
  conversationId: string,
  webhookId: string,
): Promise<ManualWebhookTestResult> {
  const { data: raw } = await authenticatedFetch<{ data: RawTestResponse }>(
    `${webhooksBase(kind, conversationId)}/${encodeURIComponent(webhookId)}/test`,
    { method: "POST" },
  );
  return {
    success: raw.success === true,
    statusCode: raw.status_code,
    latencyMs: raw.latency_ms ?? 0,
    error: raw.error || undefined,
  };
}

export async function decideDMWebhookConsent(
  conversationId: string,
  webhookId: string,
  approved: boolean,
): Promise<ConversationWebhook> {
  const { data: raw } = await authenticatedFetch<{ data: RawWebhook }>(
    `${webhooksBase("direct", conversationId)}/${encodeURIComponent(webhookId)}/consent`,
    { method: "POST", body: JSON.stringify({ approved }) },
  );
  return mapWebhook(raw);
}

export async function deleteConversationWebhook(
  kind: WebhookConversationKind,
  conversationId: string,
  webhookId: string,
): Promise<void> {
  await authenticatedFetch<void>(
    `${webhooksBase(kind, conversationId)}/${encodeURIComponent(webhookId)}`,
    { method: "DELETE" },
  );
}
