-- Issue #1206: persist per-page preview dimensions so continuous PDF viewers
-- can reserve stable placeholder boxes before images load and avoid layout shift.
--
-- Blue/Green compatibility (expand-only):
--   - All added columns are nullable SMALLINTs (metadata-only on PG 11+).
--   - Existing rows remain NULL; readers omit absent dimensions and clients
--     fall back to the default aspect ratio with scroll-anchor compensation.
--   - Older file-service slots ignore the new columns and continue inserting
--     and serving previews unmodified.
--
-- Rollback order: move every slot to a release older than #1206 before running
-- the down migration.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE files.attachments
    ADD COLUMN preview_width SMALLINT,
    ADD COLUMN preview_height SMALLINT,
    ADD CONSTRAINT attachments_preview_dimensions_pair CHECK (
        (preview_width IS NULL AND preview_height IS NULL)
        OR (preview_width > 0 AND preview_height > 0)
    );

ALTER TABLE files.attachment_preview_pages
    ADD COLUMN width SMALLINT,
    ADD COLUMN height SMALLINT,
    ADD CONSTRAINT attachment_preview_pages_dimensions_pair CHECK (
        (width IS NULL AND height IS NULL)
        OR (width > 0 AND height > 0)
    );

COMMIT;
