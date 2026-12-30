-- Issue #1208: remove the text layers and restore the narrower CHECKs.
-- Rollback order: move every slot to a release older than #1208 first.
--
-- The rows are derived data and are rebuilt by the next render, but the objects
-- they name hold document text: they are queued for deletion before the rows
-- that know about them disappear.
BEGIN;
SET LOCAL lock_timeout = '5s';

INSERT INTO files.object_cleanup_jobs (object_key)
SELECT 'nchat/previews/' || object_id::text
  FROM files.attachment_preview_pages
 WHERE page_number = 0
ON CONFLICT (object_key) DO NOTHING;

DELETE FROM files.attachment_preview_pages WHERE page_number = 0;

ALTER TABLE files.attachment_preview_pages
    DROP CONSTRAINT attachment_preview_pages_page_number_check,
    DROP CONSTRAINT attachment_preview_pages_content_type_check,
    ADD CONSTRAINT attachment_preview_pages_page_number_check CHECK (page_number >= 2),
    ADD CONSTRAINT attachment_preview_pages_content_type_check CHECK (
        content_type IN ('image/jpeg', 'application/vnd.nchat.preview-sheet+json')
    );

COMMIT;
