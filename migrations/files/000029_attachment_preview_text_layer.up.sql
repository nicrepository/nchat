-- Issue #1208: the text of a rendered document, so the viewer can select and
-- search it.
--
-- nchat:blue-green contract-phase widens two CHECKs in one statement, so every row the previous release writes stays valid
--
-- Why slot 0 of the pages table and not a table of its own: the text of a
-- document is that document's content. Every statement that reclaims preview
-- objects (expiry, cancelled and expired drafts, republication) already reads
-- files.attachment_preview_pages, including in a slot still running the previous
-- release, so the text is deleted wherever the pages are. A second table would
-- need each of those statements to remember it.
--
-- A slot of the previous release ignores the row: it lists pages that carry
-- dimensions and serves pages 2..preview_page_count, and slot 0 is neither.
--
-- Rollback order: move every slot to a release older than #1208 before running
-- the down migration.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE files.attachment_preview_pages
    DROP CONSTRAINT attachment_preview_pages_page_number_check,
    DROP CONSTRAINT attachment_preview_pages_content_type_check,
    ADD CONSTRAINT attachment_preview_pages_page_number_check CHECK (
        page_number >= 2
        OR (page_number = 0 AND content_type = 'application/vnd.nchat.preview-text-layer+json')
    ),
    ADD CONSTRAINT attachment_preview_pages_content_type_check CHECK (
        content_type IN ('image/jpeg', 'application/vnd.nchat.preview-sheet+json')
        OR (page_number = 0 AND content_type = 'application/vnd.nchat.preview-text-layer+json')
    );

COMMIT;
