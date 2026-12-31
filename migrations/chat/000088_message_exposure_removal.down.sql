-- Issue #1226: drop the removal of a deleted account's exposures, its barrier and
-- its index. No exposure is touched. Without the barrier a write that was already
-- running can bring back what a removal took, so CHAT_MESSAGE_EXPOSURE_ENABLED
-- must be off everywhere first, which the database cannot check.
BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TRIGGER message_exposure_reader_barrier ON chat.message_exposure;
DROP FUNCTION chat.message_exposure_reader_barrier();
DROP FUNCTION chat.remove_deleted_account_exposures(uuid, integer);
DROP FUNCTION chat.account_permanently_deleted(uuid);
DROP INDEX IF EXISTS chat.message_exposure_user_idx;

COMMIT;
