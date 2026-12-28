-- Issue #1206: remove per-page preview dimension columns and pair constraints.
-- Rollback order: move every slot to a release older than #1206 first.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE files.attachments
    DROP CONSTRAINT IF EXISTS attachments_preview_dimensions_pair,
    DROP COLUMN IF EXISTS preview_height,
    DROP COLUMN IF EXISTS preview_width;

ALTER TABLE files.attachment_preview_pages
    DROP CONSTRAINT IF EXISTS attachment_preview_pages_dimensions_pair,
    DROP COLUMN IF EXISTS height,
    DROP COLUMN IF EXISTS width;

COMMIT;
