-- Issue #1364, throwaway experiment. NOT a migration: only for a disposable database.
-- Two candidate representations of individual exposure over the real chat schema.
\set ON_ERROR_STOP on
CREATE SCHEMA poc;

-- R1: disjoint ranges on the read state row itself (ADR-0006 14.3.1).
ALTER TABLE chat.conversation_read_state ADD COLUMN exposed int8multirange;

-- R2: one bitmap per reader, conversation and block of 256 sequences.
-- block = message_seq >> 8 and bit = message_seq & 255, negative history included.
-- exposed_min: minute of the first recorded exposure per bit, NULL where not collected.
CREATE TABLE poc.exposure (
    workspace_id       uuid NOT NULL REFERENCES chat.workspaces (id) ON DELETE CASCADE,
    channel_id         uuid REFERENCES chat.channels (id) ON DELETE CASCADE,
    dm_conversation_id uuid REFERENCES chat.dm_conversations (id) ON DELETE CASCADE,
    block              bigint NOT NULL,
    user_id            uuid NOT NULL,
    bits               bit(256) NOT NULL,
    exposed_min        int[],
    CHECK ((channel_id IS NULL) <> (dm_conversation_id IS NULL)),
    CHECK (exposed_min IS NULL OR cardinality(exposed_min) = 256)
) WITH (fillfactor = 85);
CREATE UNIQUE INDEX exposure_channel ON poc.exposure (channel_id, block, user_id) WHERE channel_id IS NOT NULL;
CREATE UNIQUE INDEX exposure_dm ON poc.exposure (dm_conversation_id, block, user_id) WHERE dm_conversation_id IS NOT NULL;

CREATE FUNCTION poc.ok(name text, passed boolean) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
    IF passed IS NOT TRUE THEN RAISE EXCEPTION 'FAIL %', name; END IF;
    RETURN 'PASS ' || name;
END $$;