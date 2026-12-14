-- 000072_search_accent_insensitive.up.sql
-- Issue #1303: search ignores accents as well as case. "João", "Joao", "joao",
-- "joão", "JOAO" and "JoAo" must find the same messages, people, channels,
-- groups and files.
--
-- Design decisions:
--   - unaccent is a trusted extension (PostgreSQL 13+), so nchat_migrator,
--     which has CREATE on the database and no superuser, installs it the same
--     way it installs pgcrypto and citext (auth 000001). It goes in public,
--     beside them.
--   - chat.search_fold is the one normalization every comparison uses: lower
--     case without accents. It names the dictionary explicitly (the
--     two-argument unaccent), because the one-argument form looks the
--     dictionary up through search_path and fails for a session whose
--     search_path does not include public.
--   - Expand only (Blue/Green, #948). search_vector, its index and the legacy
--     endpoint keep working exactly as before, so a search-service from before
--     #1303 still runs correctly against this schema. The accent-free vector is
--     a new column, filled by the same trigger, with its own partial GIN index.
--     Dropping search_vector is a later contract-phase migration, once no slot
--     reads it.
--   - The new vector is to_tsvector('portuguese', chat.search_fold(body)), and
--     the query is folded the same way, so both sides are stemmed from the
--     same accent-free text: a stem can never differ because one side kept an
--     accent.
--   - The backfill and the index run inside this transaction, as in 000027 and
--     000059. They hold chat.messages writes for their duration; the runbook's
--     migration checklist covers that.

BEGIN;

CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;

CREATE OR REPLACE FUNCTION chat.search_fold(p_value text)
RETURNS text
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $$
    SELECT lower(public.unaccent('public.unaccent'::regdictionary, COALESCE(p_value, '')));
$$;

ALTER TABLE chat.messages
    ADD COLUMN search_vector_unaccented tsvector;

CREATE OR REPLACE FUNCTION chat.messages_search_vector_sync()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.status = 'active' THEN
        NEW.search_vector := to_tsvector('portuguese', COALESCE(NEW.body_text, ''));
        NEW.search_vector_unaccented := to_tsvector('portuguese', chat.search_fold(NEW.body_text));
    ELSE
        NEW.search_vector := NULL;
        NEW.search_vector_unaccented := NULL;
    END IF;
    RETURN NEW;
END;
$$;

-- Only search_vector_unaccented is written, so the trigger (UPDATE OF
-- body_text, status) does not run again for these rows.
UPDATE chat.messages
SET search_vector_unaccented = to_tsvector('portuguese', chat.search_fold(body_text))
WHERE status = 'active';

CREATE INDEX idx_messages_search_vector_unaccented
    ON chat.messages USING GIN (search_vector_unaccented)
    WHERE search_vector_unaccented IS NOT NULL;

COMMIT;
