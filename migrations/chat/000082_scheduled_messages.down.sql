-- Issue #1367: drops every scheduled message that was not sent yet. Allowed only
-- while no slot runs a release that schedules messages.
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS chat.scheduled_messages;
COMMIT;
