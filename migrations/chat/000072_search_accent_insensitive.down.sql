-- 000072_search_accent_insensitive.down.sql
-- Restores the 000059 trigger and removes what 000072 added. The unaccent
-- extension stays: dropping an extension is a database-wide side effect a down
-- migration must not take (scripts/ci/migrations-check.sh).

BEGIN;

CREATE OR REPLACE FUNCTION chat.messages_search_vector_sync()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.status = 'active' THEN
        NEW.search_vector := to_tsvector('portuguese', COALESCE(NEW.body_text, ''));
    ELSE
        NEW.search_vector := NULL;
    END IF;
    RETURN NEW;
END;
$$;

DROP INDEX IF EXISTS chat.idx_messages_search_vector_unaccented;
ALTER TABLE chat.messages DROP COLUMN IF EXISTS search_vector_unaccented;
DROP FUNCTION IF EXISTS chat.search_fold(text);

COMMIT;
