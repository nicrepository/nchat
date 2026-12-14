-- Issue #499: incoming and outgoing webhooks scoped to one conversation.
--
-- A webhook belongs to exactly one channel or one DM/group conversation. The
-- composite foreign keys make a conversation from another workspace
-- unrepresentable, whatever the writer.
--
-- Secrets: an incoming webhook stores only the SHA-256 of its token (the token
-- is shown once and is never recoverable). An outgoing webhook must sign with
-- the secret, so it stores an AES-256-GCM envelope bound to the webhook id; the
-- plaintext is shown once, at creation or rotation.
--
-- A message written by an incoming webhook has sender_id = the webhook id. That
-- id can never be an auth.users id, so a webhook cannot impersonate a person;
-- chat.message_webhook_origins carries the integration identity shown to
-- readers.
--
-- Blue/Green: additive only. New tables, nothing existing changes, so a slot
-- running the previous release never reads or writes them.
BEGIN;

CREATE TABLE chat.conversation_webhooks (
    id                   UUID        PRIMARY KEY,
    workspace_id         UUID        NOT NULL REFERENCES chat.workspaces (id) ON DELETE CASCADE,
    channel_id           UUID,
    dm_conversation_id   UUID,
    direction            TEXT        NOT NULL,
    name                 TEXT        NOT NULL,
    avatar_url           TEXT        NOT NULL DEFAULT '',
    target_url           TEXT        NOT NULL DEFAULT '',
    events               TEXT[]      NOT NULL DEFAULT '{}',
    credential_hash          TEXT        NOT NULL DEFAULT '',
    signing_key_envelope    TEXT        NOT NULL DEFAULT '',
    credential_hint        TEXT        NOT NULL,
    enabled              BOOLEAN     NOT NULL DEFAULT true,
    consent_status       TEXT        NOT NULL DEFAULT 'not_required',
    consented_by         UUID,
    consented_at         TIMESTAMPTZ,
    health_status        TEXT        NOT NULL DEFAULT 'active',
    consecutive_failures INTEGER     NOT NULL DEFAULT 0,
    last_delivery_at     TIMESTAMPTZ,
    last_delivery_status INTEGER,
    last_delivery_error  TEXT        NOT NULL DEFAULT '',
    next_retry_at        TIMESTAMPTZ,
    created_by           UUID        NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT conversation_webhooks_exactly_one_target_check CHECK (
        (channel_id IS NULL) <> (dm_conversation_id IS NULL)
    ),
    CONSTRAINT conversation_webhooks_direction_check CHECK (direction IN ('incoming', 'outgoing')),
    CONSTRAINT conversation_webhooks_name_length_check CHECK (char_length(name) BETWEEN 1 AND 80),
    CONSTRAINT conversation_webhooks_avatar_length_check CHECK (char_length(avatar_url) <= 512),
    CONSTRAINT conversation_webhooks_target_length_check CHECK (char_length(target_url) <= 2048),
    CONSTRAINT conversation_webhooks_events_size_check CHECK (cardinality(events) <= 16),
    CONSTRAINT conversation_webhooks_direction_shape_check CHECK (
        (direction = 'incoming' AND credential_hash <> '' AND signing_key_envelope = '' AND target_url = '' AND cardinality(events) = 0)
        OR
        (direction = 'outgoing' AND signing_key_envelope <> '' AND credential_hash = '' AND target_url <> '' AND cardinality(events) > 0)
    ),
    CONSTRAINT conversation_webhooks_consent_check CHECK (
        consent_status IN ('not_required', 'pending', 'approved', 'revoked')
    ),
    CONSTRAINT conversation_webhooks_health_check CHECK (
        health_status IN ('active', 'failing', 'auto_disabled')
    ),
    CONSTRAINT conversation_webhooks_failures_check CHECK (consecutive_failures >= 0),
    CONSTRAINT conversation_webhooks_workspace_channel_fk
        FOREIGN KEY (workspace_id, channel_id)
        REFERENCES chat.channels (workspace_id, id)
        ON DELETE CASCADE,
    CONSTRAINT conversation_webhooks_workspace_dm_fk
        FOREIGN KEY (workspace_id, dm_conversation_id)
        REFERENCES chat.dm_conversations (workspace_id, id)
        ON DELETE CASCADE
);

CREATE INDEX conversation_webhooks_channel_idx
    ON chat.conversation_webhooks (workspace_id, channel_id)
    WHERE channel_id IS NOT NULL;

CREATE INDEX conversation_webhooks_dm_idx
    ON chat.conversation_webhooks (workspace_id, dm_conversation_id)
    WHERE dm_conversation_id IS NOT NULL;

CREATE INDEX conversation_webhooks_outgoing_active_idx
    ON chat.conversation_webhooks (workspace_id)
    WHERE direction = 'outgoing' AND enabled;

-- The integration identity a reader sees on a message written by an incoming
-- webhook. webhook_id is cleared when the webhook is deleted; the name and
-- avatar stay, so history keeps saying who spoke.
CREATE TABLE chat.message_webhook_origins (
    message_id             UUID        PRIMARY KEY REFERENCES chat.messages (id) ON DELETE CASCADE,
    workspace_id           UUID        NOT NULL REFERENCES chat.workspaces (id) ON DELETE CASCADE,
    webhook_id             UUID        REFERENCES chat.conversation_webhooks (id) ON DELETE SET NULL,
    integration_name       TEXT        NOT NULL,
    integration_avatar_url TEXT        NOT NULL DEFAULT '',
    external_id            TEXT        NOT NULL DEFAULT '',
    metadata_json          JSONB       NOT NULL DEFAULT '{}'::jsonb,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT message_webhook_origins_name_length_check CHECK (char_length(integration_name) BETWEEN 1 AND 80),
    CONSTRAINT message_webhook_origins_avatar_length_check CHECK (char_length(integration_avatar_url) <= 512),
    CONSTRAINT message_webhook_origins_external_id_length_check CHECK (char_length(external_id) <= 128)
);

-- Incoming idempotency: one delivery per (webhook, external id). The primary
-- key is what makes two concurrent retries collide instead of posting twice.
CREATE TABLE chat.webhook_incoming_deliveries (
    webhook_id      UUID        NOT NULL REFERENCES chat.conversation_webhooks (id) ON DELETE CASCADE,
    idempotency_key TEXT        NOT NULL,
    message_id      UUID        NOT NULL REFERENCES chat.messages (id) ON DELETE CASCADE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

    PRIMARY KEY (webhook_id, idempotency_key),
    CONSTRAINT webhook_incoming_deliveries_key_length_check CHECK (char_length(idempotency_key) BETWEEN 1 AND 128)
);

-- Outgoing delivery queue. The row is written by the same statement path that
-- announces the chat event, and a worker delivers it afterwards, so a slow or
-- dead endpoint never holds a chat request.
CREATE TABLE chat.webhook_outbox_events (
    id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id        TEXT        NOT NULL,
    webhook_id      UUID        NOT NULL REFERENCES chat.conversation_webhooks (id) ON DELETE CASCADE,
    workspace_id    UUID        NOT NULL REFERENCES chat.workspaces (id) ON DELETE CASCADE,
    event_type      TEXT        NOT NULL,
    payload_json    JSONB       NOT NULL,
    status          TEXT        NOT NULL DEFAULT 'pending',
    attempt_count   INTEGER     NOT NULL DEFAULT 0,
    max_attempts    INTEGER     NOT NULL DEFAULT 5,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_status_code INTEGER,
    last_error      TEXT        NOT NULL DEFAULT '',
    last_latency_ms INTEGER,
    claimed_at      TIMESTAMPTZ,
    delivered_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT webhook_outbox_events_dedup_unique UNIQUE (webhook_id, event_id),
    CONSTRAINT webhook_outbox_events_status_check CHECK (
        status IN ('pending', 'processing', 'delivered', 'dead_letter')
    ),
    CONSTRAINT webhook_outbox_events_attempts_check CHECK (attempt_count >= 0 AND max_attempts > 0)
);

CREATE INDEX webhook_outbox_events_due_idx
    ON chat.webhook_outbox_events (next_attempt_at)
    WHERE status IN ('pending', 'processing');

-- Administrative trail. webhook_id has no foreign key on purpose: the trail
-- outlives the webhook it describes. summary_json never holds a secret or a
-- payload.
CREATE TABLE chat.webhook_audit_logs (
    id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id       UUID        NOT NULL REFERENCES chat.workspaces (id) ON DELETE CASCADE,
    channel_id         UUID,
    dm_conversation_id UUID,
    webhook_id         UUID        NOT NULL,
    actor_id           UUID,
    action             TEXT        NOT NULL,
    summary_json       JSONB       NOT NULL DEFAULT '{}'::jsonb,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT webhook_audit_logs_action_check CHECK (action IN (
        'created', 'updated', 'enabled', 'disabled', 'secret_rotated', 'deleted',
        'tested', 'consent_approved', 'consent_revoked', 'auto_disabled'
    ))
);

CREATE INDEX webhook_audit_logs_webhook_idx
    ON chat.webhook_audit_logs (webhook_id, created_at DESC);

COMMIT;
