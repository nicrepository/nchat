\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '2s';
SELECT message_sequence_private.recover('assignment', :'approval_ref', :'backup_proof');
COMMIT;
