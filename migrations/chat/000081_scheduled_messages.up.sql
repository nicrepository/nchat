-- Issue #1367: messages written now and sent later by the chat-service.
--
-- A row is the author's private draft until send_at. The dispatcher claims due
-- rows with FOR UPDATE SKIP LOCKED and a lease, then creates the message through
-- the ordinary send path with the idempotency key "scheduled:<id>" — the unique
-- index on chat.messages.create_idempotency_key is what makes a crash between
-- "created" and "row deleted" safe to retry. A delivered row is deleted; a row
-- that can never be delivered stays as 'failed' with a reason for its author.
--
-- target_id is a channel or a DM/group conversation id, by target_type. There is
-- no foreign key to either: access is checked again at send time, and a target
-- that is gone makes the row 'failed', which is what its author has to see.
--
-- Blue/Green: additive only. A new table nothing existing reads or writes.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE chat.scheduled_messages (
    id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id   UUID        NOT NULL REFERENCES chat.workspaces (id) ON DELETE CASCADE,
    sender_id      UUID        NOT NULL,
    target_type    TEXT        NOT NULL CHECK (target_type IN ('channel', 'dm')),
    target_id      UUID        NOT NULL,
    body_text      TEXT        NOT NULL,
    body_format    TEXT        NOT NULL,
    priority       TEXT        NOT NULL DEFAULT 'standard',
    send_at        TIMESTAMPTZ NOT NULL,
    status         TEXT        NOT NULL DEFAULT 'scheduled'
                               CHECK (status IN ('scheduled', 'sending', 'failed')),
    failure_reason TEXT        CHECK (failure_reason IN ('no_access', 'invalid', 'blocked_link', 'unavailable')),
    lease_until    TIMESTAMPTZ,
    -- A fresh token per claim: only the holder of the current claim may
    -- complete or fail the row, so a send that outlived its lease cannot
    -- settle a row its author has since edited or a later claim now holds.
    claim_token    UUID,
    attempts       INTEGER     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((status = 'failed') = (failure_reason IS NOT NULL))
);

-- The dispatcher's scan: due rows, oldest first.
CREATE INDEX scheduled_messages_due_idx
    ON chat.scheduled_messages (send_at)
    WHERE status IN ('scheduled', 'sending');

-- The author's view of one conversation, and the per-author pending cap.
CREATE INDEX scheduled_messages_sender_idx
    ON chat.scheduled_messages (sender_id, target_type, target_id, send_at);

COMMIT;
