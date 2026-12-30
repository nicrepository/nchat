-- Issue #1364 (epic #687, ADR-0006 D-1, decisions A-1 and A-3): which messages
-- were individually exposed on a reader's screen.
--
-- One row per reader, conversation and block of 256 sequences:
--   block = message_seq >> 8 and bit = message_seq & 255, negative history included.
-- exposed_min holds, per bit, the minute (whole minutes since the epoch, UTC) at
-- which the server first recorded it. It exists only in direct conversations,
-- where it is set exactly where a bit is; everywhere else it is NULL. A row
-- constraint cannot see the type of a DM, so keeping it NULL in groups is the
-- writer's job; channels are refused here.
--
-- The table starts empty and stays empty until something is really exposed:
-- nothing is copied from read_seq, unread_seq or the legacy cursor, here or by
-- any script. No release calls its writer yet (it needs the policy and the
-- access context of #1226).
--
-- The composite foreign keys keep a row in the workspace of its conversation and
-- remove it with either. There is none on user_id, as in
-- chat.conversation_read_state; removing a deleted account's rows, and the index
-- by user_id that needs, belong to #1226 (T-5).
--
-- A bit means a message only while message_seq is stable: a conversation with
-- rows here is never renumbered, and the downs of 000078 and 000079 are
-- forbidden while there are any (docs/runbooks/production-blue-green-deployment.md,
-- message sequence).
--
-- Blue/Green: additive. An older release never names the table.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION chat.message_exposure_minutes_match(p_bits bit, p_minutes integer[]) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT bool_and((p_minutes[i + 1] IS NOT NULL) = (get_bit(p_bits, i) = 1)) FROM generate_series(0, 255) AS i
$$;

CREATE TABLE chat.message_exposure (
    workspace_id       UUID     NOT NULL,
    channel_id         UUID,
    dm_conversation_id UUID,
    block              BIGINT   NOT NULL,
    user_id            UUID     NOT NULL,
    bits               BIT(256) NOT NULL,
    exposed_min        INTEGER[],

    CONSTRAINT message_exposure_channel_fkey
        FOREIGN KEY (workspace_id, channel_id) REFERENCES chat.channels (workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT message_exposure_dm_fkey
        FOREIGN KEY (workspace_id, dm_conversation_id) REFERENCES chat.dm_conversations (workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT message_exposure_one_target_check
        CHECK ((channel_id IS NULL) <> (dm_conversation_id IS NULL)),
    -- What message_seq >> 8 can be for a bigint.
    CONSTRAINT message_exposure_block_check
        CHECK (block BETWEEN -36028797018963968 AND 36028797018963967),
    CONSTRAINT message_exposure_bits_check
        CHECK (bit_count(bits) > 0),
    CONSTRAINT message_exposure_minutes_check
        CHECK (exposed_min IS NULL OR (
            channel_id IS NULL
            AND array_ndims(exposed_min) = 1 AND array_lower(exposed_min, 1) = 1 AND cardinality(exposed_min) = 256
            AND chat.message_exposure_minutes_match(bits, exposed_min)))
) WITH (fillfactor = 85);

-- The upsert's targets, in the order a count reads them: conversation, block, readers.
CREATE UNIQUE INDEX message_exposure_channel_uidx
    ON chat.message_exposure (channel_id, block, user_id) WHERE channel_id IS NOT NULL;
CREATE UNIQUE INDEX message_exposure_dm_uidx
    ON chat.message_exposure (dm_conversation_id, block, user_id) WHERE dm_conversation_id IS NOT NULL;

COMMIT;
