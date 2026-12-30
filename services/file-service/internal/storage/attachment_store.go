package storage

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/nicrepository/nchat/libs/go/platform/authsession"
	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/filepolicy"
	"github.com/nicrepository/nchat/services/file-service/internal/service"
)

// PGXAttachmentStore persists attachment metadata in files.attachments.
type PGXAttachmentStore struct {
	pool         Pool
	scanReceipts bool
	// fence serialises the two invalidations against a render in progress. It
	// is the transaction half of the same lock the preview worker holds.
	// Nil is only ever the case for the read and upload paths, which never
	// invalidate anything; the invalidating operations refuse to run without it
	// rather than proceeding unfenced.
	fence TransactionFence
}

// NewFencedAttachmentStore builds the store used by the lifecycle operations.
//
// The fence is a constructor argument rather than an optional setter because
// the two invalidations must not be reachable without it: a rejection that runs
// unfenced can commit while a renderer is already holding the plaintext, which
// is precisely the containment failure the fence exists to close.
func NewFencedAttachmentStore(pool Pool, fence TransactionFence) *PGXAttachmentStore {
	return &PGXAttachmentStore{pool: pool, fence: fence}
}

// The scan-verdict contract is asserted here rather than left to whichever
// caller happens to wire it: the antimalware worker (RF-33) does not exist yet,
// so nothing else in this build would notice the method drifting away from the
// interface the future worker has to program against.
var (
	_ service.ScanResultStore        = (*PGXAttachmentStore)(nil)
	_ service.AttachmentRemovalStore = (*PGXAttachmentStore)(nil)
	_ service.DraftAttachmentStore   = (*PGXAttachmentStore)(nil)
)

func NewPGXAttachmentStore(pool Pool) *PGXAttachmentStore {
	return &PGXAttachmentStore{pool: pool}
}

// SetScanReceiptsRequired selects the isolated ingest or scan-worker contract.
func (s *PGXAttachmentStore) SetScanReceiptsRequired(required bool) {
	s.scanReceipts = required
}

// CreatePending writes the row an upload starts from. The status is fixed here
// and never taken from a request, and channel_id / conversation_id are filled
// from the destination kind so the exclusivity CHECK can never be reached with
// both set.
//
// dek_wrap_version is named in this INSERT even though no key exists yet. The
// column is NOT NULL with no default, so naming it is what distinguishes this
// build from the previous one at the database level: an INSERT emitted by a
// file-service that predates migration 000002 omits the column and is rejected
// by PostgreSQL rather than creating a row in a format nothing can open.
func (s *PGXAttachmentStore) CreatePending(ctx context.Context, attachment service.NewAttachment) error {
	if s == nil || s.pool == nil {
		return domain.ErrDependenciesUnavailable
	}
	// Refused before the statement so a mis-wired caller sees a domain error
	// instead of a not-null violation surfacing as driver text.
	if attachment.KeyWrapVersion <= 0 {
		return fmt.Errorf("%w: attachment requires a key wrap version", domain.ErrInvalidInput)
	}
	var channelID, conversationID any
	switch attachment.Destination.Kind {
	case domain.DestinationKindChannel:
		channelID = attachment.Destination.ID
	case domain.DestinationKindDM:
		conversationID = attachment.Destination.ID
	default:
		return fmt.Errorf("%w: invalid destination kind", domain.ErrInvalidInput)
	}

	var audioKind any
	if attachment.AudioKind != "" {
		audioKind = string(attachment.AudioKind)
	}
	var declaredDurationMs any
	if attachment.DeclaredDurationMs > 0 {
		declaredDurationMs = attachment.DeclaredDurationMs
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO files.attachments (
			id, workspace_id, uploader_id, destination_kind,
			channel_id, conversation_id,
			original_filename, declared_mime,
			storage_provider, storage_object_key,
			envelope_version, dek_wrap_version,
			audio_kind, declared_duration_ms,
			status, draft_expires_at, format_policy_version
		)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
		attachment.ID, attachment.WorkspaceID, attachment.UploaderID,
		string(attachment.Destination.Kind), channelID, conversationID,
		attachment.Filename, attachment.DeclaredMIME,
		attachment.StorageProvider, attachment.StorageObjectKey,
		attachment.EnvelopeVersion, attachment.KeyWrapVersion,
		audioKind, declaredDurationMs,
		string(domain.StatusPendingUpload),
		attachment.DraftExpiresAt, attachment.PolicyVersion,
	)
	if err != nil {
		return fmt.Errorf("create pending attachment: %w", err)
	}
	return nil
}

func validateUploadFinalization(update service.UploadedAttachment) error {
	if !update.Status.Valid() {
		return fmt.Errorf("%w: invalid attachment status", domain.ErrInvalidInput)
	}
	// Refused here as well as in the CHECK: a finalising update without key
	// material would otherwise reach the database only to violate a constraint,
	// and the caller would learn about it as a driver error. The wrap version is
	// not part of this: it was fixed when the row was created.
	if len(update.WrappedDEK) == 0 || update.KEKKeyID == "" {
		return fmt.Errorf("%w: attachment cannot be finalised without its key binding", domain.ErrInvalidInput)
	}
	// The preview job is scheduled by this same statement (RF-31). Only the two
	// states an upload can decide are accepted: 'pending' queues the work,
	// 'unsupported' says up front that there will never be a preview. 'ready'
	// is refused here because no preview exists yet, and 'failed' because
	// nothing has been attempted.
	if update.PreviewStatus != domain.PreviewStatusPending &&
		update.PreviewStatus != domain.PreviewStatusUnsupported {
		return fmt.Errorf("%w: invalid initial preview status", domain.ErrInvalidInput)
	}
	return nil
}

// MarkUploaded moves a row out of pending_upload once the object is durable.
// The WHERE clause pins the previous state, so a concurrent failure path that
// already finalised or failed the row cannot be overwritten.
//
// The size and the key material are written by the same statement on purpose.
// The wrapped key authenticates size_bytes, so the two are one fact: splitting
// them across statements would leave a window where a row is downloadable with a
// length its sealed key does not cover, which is precisely the state the binding
// exists to make unrepresentable.
func (s *PGXAttachmentStore) MarkUploaded(ctx context.Context, update service.UploadedAttachment) error {
	if s == nil || s.pool == nil {
		return domain.ErrDependenciesUnavailable
	}
	if err := validateUploadFinalization(update); err != nil {
		return err
	}
	// The scan job is scheduled by this same statement (RF-22), exactly as the
	// preview job is and for the same reason: an attachment that finishes in
	// pending_scan is, by that one UPDATE, already queued. There is no second
	// write to lose in a crash and no queue row to disagree with the status.
	//
	// The schedule is derived from the status rather than passed in, so a caller
	// cannot finalise an upload into pending_scan without queueing it — the two
	// facts are one expression. A status that is not pending_scan (development's
	// clean, per config.validateScanPolicy) clears the schedule instead.
	statement := `
		UPDATE files.attachments
		   SET status = $2,
		       detected_mime = $3,
		       size_bytes = $4,
		       ciphertext_size_bytes = $5,
		       wrapped_dek = $6,
		       kek_key_id = $7,
		       format_policy_version = $10,
 format_id = $11,
 format_scan_version = CASE WHEN $2 = 'clean' THEN $10 ELSE 0 END,
 preview_status = $9,
		       preview_next_attempt_at = CASE WHEN $9 = 'pending' THEN now() ELSE NULL END,
		       scan_next_attempt_at = CASE WHEN $2 = 'pending_scan' THEN now() ELSE NULL END,
		       uploaded_at = now(),
		       updated_at = now()`
	args := []any{
		update.ID, string(update.Status), update.DetectedMIME,
		update.Size, update.CiphertextSize,
		update.WrappedDEK, update.KEKKeyID,
		string(domain.StatusPendingUpload),
		string(update.PreviewStatus), update.PolicyVersion, update.FormatID,
	}
	if s.scanReceipts {
		statement += ", scan_content_sha256 = $12"
		args = append(args, update.ContentDigest)
	}
	statement += " WHERE id = $1 AND status = $8"
	tag, err := s.pool.Exec(ctx, statement, args...)
	if err != nil {
		return fmt.Errorf("mark attachment uploaded: %w", err)
	}
	if tag.RowsAffected() != 1 {
		return fmt.Errorf("%w: attachment not pending upload", domain.ErrNotFound)
	}
	return nil
}

// MarkFailed records a terminal failure with a short sanitised code. It is the
// compensation path, so it tolerates a row that is already terminal rather than
// reporting a second error on top of the first.
func (s *PGXAttachmentStore) MarkFailed(ctx context.Context, attachmentID, failureCode string) error {
	if s == nil || s.pool == nil {
		return domain.ErrDependenciesUnavailable
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE files.attachments
		   SET status = $2,
		       failure_code = $3,
		       updated_at = now()
		 WHERE id = $1
		   AND status = $4`,
		attachmentID, string(domain.StatusFailed), failureCode,
		string(domain.StatusPendingUpload),
	)
	if err != nil {
		return fmt.Errorf("mark attachment failed: %w", err)
	}
	return nil
}

// queueDraftObjects reclaims everything a removed draft had in storage: the
// file and the preview made of it before it was sent (issue #1396), first page
// and others. The sweep of expired previews skips removed attachments, so what
// is not queued here is never reclaimed.
const queueDraftObjects = `queued AS (
			INSERT INTO files.object_cleanup_jobs (object_key)
			SELECT storage_object_key FROM removed
			UNION
			SELECT ` + previewObjectKeyExpr + ` FROM removed WHERE preview_object_id IS NOT NULL
			UNION
			SELECT 'nchat/previews/' || pages.object_id::text
			FROM files.attachment_preview_pages AS pages
			JOIN removed ON removed.id = pages.attachment_id
			ON CONFLICT (object_key) DO NOTHING
		)`

// CancelDraft atomically hides a caller-owned, unpublished message draft and
// queues its stored object for deletion. The candidate intentionally includes
// an already deleted row, making a repeated cancellation return success.
func (s *PGXAttachmentStore) CancelDraft(ctx context.Context, attachmentID, uploaderID string) error {
	if s == nil || s.pool == nil {
		return domain.ErrDependenciesUnavailable
	}
	if attachmentID == "" || uploaderID == "" {
		return fmt.Errorf("%w: attachment and uploader are required", domain.ErrInvalidInput)
	}
	var found bool
	err := s.pool.QueryRow(ctx, `
		WITH candidate AS MATERIALIZED (
			SELECT a.id, a.storage_object_key
			FROM files.attachments AS a
			WHERE a.id = $1
			  AND a.uploader_id = $2
			  AND a.draft_expires_at IS NOT NULL
			  AND NOT EXISTS (
				SELECT 1 FROM chat.message_attachments AS ma
				WHERE ma.attachment_id = a.id
			  )
			FOR UPDATE OF a
		), removed AS (
			UPDATE files.attachments AS a
			SET deleted_at = COALESCE(a.deleted_at, now()),
				preview_status = CASE WHEN a.preview_status = 'pending' THEN 'unsupported' ELSE a.preview_status END,
				preview_next_attempt_at = CASE WHEN a.preview_status = 'pending' THEN NULL ELSE a.preview_next_attempt_at END,
				scan_next_attempt_at = NULL,
				updated_at = now()
			FROM candidate AS c
			WHERE a.id = c.id
			RETURNING a.id, c.storage_object_key, a.preview_object_id
		), `+queueDraftObjects+`
		SELECT EXISTS (SELECT 1 FROM candidate)`, attachmentID, uploaderID).Scan(&found)
	if err != nil {
		return fmt.Errorf("cancel attachment draft: %w", err)
	}
	if !found {
		return domain.ErrNotFound
	}
	return nil
}

// ExpireDrafts claims a bounded batch with SKIP LOCKED, rechecks that no
// message association exists while holding each row lock, then soft-deletes
// and queues the original objects in the same statement.
func (s *PGXAttachmentStore) ExpireDrafts(ctx context.Context, limit int) (int, error) {
	if s == nil || s.pool == nil {
		return 0, domain.ErrDependenciesUnavailable
	}
	if limit <= 0 || limit > 100 {
		return 0, fmt.Errorf("%w: invalid expiry batch size", domain.ErrInvalidInput)
	}
	var expired int
	err := s.pool.QueryRow(ctx, `
		WITH candidates AS MATERIALIZED (
			SELECT a.id, a.storage_object_key
			FROM files.attachments AS a
			WHERE a.draft_expires_at <= now()
			  AND a.deleted_at IS NULL
			  AND NOT EXISTS (
				SELECT 1 FROM chat.message_attachments AS ma
				WHERE ma.attachment_id = a.id
			  )
			ORDER BY a.draft_expires_at, a.id
			LIMIT $1
			FOR UPDATE OF a SKIP LOCKED
		), removed AS (
			UPDATE files.attachments AS a
			SET deleted_at = now(),
				preview_status = CASE WHEN a.preview_status = 'pending' THEN 'unsupported' ELSE a.preview_status END,
				preview_next_attempt_at = CASE WHEN a.preview_status = 'pending' THEN NULL ELSE a.preview_next_attempt_at END,
				scan_next_attempt_at = NULL,
				updated_at = now()
			FROM candidates AS c
			WHERE a.id = c.id
			RETURNING a.id, c.storage_object_key, a.preview_object_id
		), `+queueDraftObjects+`
		SELECT count(*) FROM removed`, limit).Scan(&expired)
	if err != nil {
		return 0, fmt.Errorf("expire attachment drafts: %w", err)
	}
	return expired, nil
}

// markScanRejectedQuery applies an antimalware verdict of "rejected" and
// finishes the row's preview lifecycle in the same statement.
//
// # Why one statement and not two
//
// status and the preview columns live on the same row, so this needs no
// transaction and no writable CTE — a single UPDATE is already atomic, and
// choosing anything looser would be choosing a window. That window is not
// theoretical: setting status = 'rejected' on its own leaves the row in a state
// no code can ever leave. ClaimDuePreviews requires status = 'clean', so the
// preview worker will never look at it again; preview_status stays 'pending',
// so nothing ever concludes it. The row would sit there, scheduled, forever.
//
// # What the CASE expressions are for
//
// Only a preview that is still *pending* is finalised. Every SET expression
// reads the row as it was before the update, so all three branches decide on
// the same pre-update preview_status:
//
//   - pending  -> unsupported, and its schedule is cleared. "Unsupported" is
//     the honest terminal state: this content will never have a preview,
//     because the only path to one requires a clean verdict it will not get;
//   - ready, failed, unsupported -> untouched. They are already terminal, and
//     rewriting them would lose the distinction between "we tried and could
//     not" and "we were never allowed to try". A ready preview keeps existing
//     and stops being servable, because delivery reads the attachment's status,
//     not the preview's.
//
// preview_attempts is deliberately not reset: it is what an operator reads to
// see how much work a row consumed, and a verdict does not undo that history.
// scan_next_attempt_at *is* cleared, for the opposite reason: it is a schedule,
// not a history, and the row has left the queue.
//
// # Which rows it accepts
//
//   - pending_scan: the ordinary verdict, on a file awaiting one;
//   - clean: a rescan reversing an earlier approval, or a verdict landing while
//     the preview worker holds the row;
//   - rejected: the same verdict arriving twice, and — the reason this is not
//     merely tolerated but required — a row already left in the broken
//     rejected+pending state by an earlier build. Re-applying the verdict
//     repairs it, which is why the repair needs no migration and no sweep.
//
// pending_upload, failed and deleted are excluded: an upload that never
// finished has no stored object to have been scanned, and a deleted row is not
// a live attachment. deleted_at is checked for the same reason.
//
// # Why the cleanup job is in this statement
//
// A rescan can condemn a file whose preview was already published. The preview
// object then belongs to nothing: it can never be served again — delivery reads
// the attachment's status — but it is still sitting in SeaweedFS, and nothing
// would ever remove it. The row still pointed at the key, so the cleanup worker
// used to see it as referenced and drop the job.
//
// So the verdict enqueues it, here, in the same statement. Not the same
// transaction — the same statement, which is stronger and needs no ordering
// argument: the state change and the job that compensates for it become visible
// together or not at all. There is no window in which the object is unservable
// and unqueued, and none in which a job exists for a preview still being served.
//
// The CTE reads the *post*-update preview_status on purpose. A preview that was
// pending has no object to reclaim and becomes unsupported; only one that says
// ready has published bytes, and it stays ready — the audit record that a
// preview once existed — while its object goes. ON CONFLICT DO NOTHING keeps a
// repeated verdict from queueing the key twice.
const markScanRejectedQuery = `
	WITH rejected AS (
		UPDATE files.attachments
		   SET status = 'rejected',
		       preview_status = CASE
		           WHEN preview_status = 'pending' THEN 'unsupported'
		           ELSE preview_status
		       END,
		       preview_next_attempt_at = CASE
		           WHEN preview_status = 'pending' THEN NULL
		           ELSE preview_next_attempt_at
		       END,
		       scan_next_attempt_at = NULL,
		       updated_at = now()
		 WHERE id = $1
		   AND workspace_id = $2
		   AND deleted_at IS NULL
		   AND status IN ('pending_scan', 'clean', 'rejected')
		RETURNING status, preview_status, preview_object_id
	), orphaned AS (
		INSERT INTO files.object_cleanup_jobs (object_key)
		SELECT ` + previewObjectKeyExpr + `
		  FROM rejected
		 WHERE preview_object_id IS NOT NULL
		   AND preview_status = 'ready'
		ON CONFLICT (object_key) DO NOTHING
	)
	SELECT status, preview_status FROM rejected`

// MarkScanRejected records an antimalware rejection and finalises the preview.
//
// The two facts move together or not at all. A row that comes back from this
// call is condemned *and* concluded: it cannot be claimed (the claim requires
// clean), cannot be published (MarkPreviewReady re-checks clean and pending),
// and is no longer scheduled for anything.
//
// It returns what the row now is, read back from the statement that wrote it.
// No row matched means the attachment does not exist, belongs to another
// workspace, is deleted, or was never in a state a scan verdict applies to —
// all reported as ErrNotFound, the same way GetAuthorized refuses to
// distinguish "absent" from "not yours".
func (s *PGXAttachmentStore) MarkScanRejected(
	ctx context.Context, rejection service.ScanRejection,
) (service.ScanRejectionOutcome, error) {
	if rejection.ClaimToken != "" || (s != nil && s.scanReceipts) {
		return s.persistScanAttempt(ctx, service.ScanApproval{Receipt: rejection.Receipt, AttachmentID: rejection.AttachmentID, WorkspaceID: rejection.WorkspaceID, ClaimToken: rejection.ClaimToken}, "rejected")
	}

	// Fenced: a verdict must not commit while a renderer is already holding
	// this attachment's plaintext. Acquiring waits for a render in progress, so
	// the two possible orderings are the only two outcomes — reject then no
	// render, or render then reject — and never both at once.
	return s.applyFencedTransition(ctx, rejection.AttachmentID, markScanRejectedQuery,
		rejection.WorkspaceID,
		"a scan verdict needs an attachment and its workspace",
		"attachment cannot take a scan verdict")
}

// markScanCleanQuery records an antimalware verdict of "clean".
//
// This is the one transition that makes content reachable: it is what lets a
// download be served and what makes a preview claimable, so it is written as
// narrowly as the rejection is written thoroughly.
//
// # The schedule
//
// scan_next_attempt_at is cleared, because the row has left the queue. It is
// not load-bearing — the claim selects on status = 'pending_scan', so a decided
// row is already invisible to it — but a timestamp saying "next attempt at
// 14:03" on a file that was approved an hour ago is a lie an operator reading
// the table has to work out for themselves.
//
// # What it does not touch
//
// Nothing about the preview. That is not an omission — it is the design. An
// upload that finished with a previewable type left preview_status = 'pending'
// and preview_next_attempt_at = now(), so the row becomes claimable the instant
// its status turns clean, with no second write and therefore no window in which
// the status says clean and the schedule says otherwise. A preview that had
// already reached a terminal state stays there: an approval is news about the
// file, not about a render that already happened.
//
// # Which rows it accepts
//
//   - pending_scan: the real transition, the only way an attachment becomes
//     downloadable;
//   - clean: the same verdict arriving twice, which must converge rather than
//     fail — a scanner retrying after a lost acknowledgement is normal.
//
// Every other state is excluded, and each exclusion is a security property:
//
//   - rejected is absent, so a stale or replayed approval can never reopen a
//     file the scanner condemned. Rejection is final in this direction;
//   - pending_upload and failed are absent, so an upload that never completed
//     cannot be approved — there is no stored object that was scanned;
//   - deleted_at IS NULL, so a removed attachment cannot be brought back into
//     circulation by a verdict that arrived late.
var markScanCleanQuery = fmt.Sprintf(`
	UPDATE files.attachments
	   SET status = 'clean',
 format_scan_version = %d,
	       scan_next_attempt_at = NULL,
	       updated_at = now()
	 WHERE id = $1
	   AND workspace_id = $2
	   AND deleted_at IS NULL
	   AND status IN ('pending_scan', 'clean')
 AND format_policy_version <= %d
	RETURNING status, preview_status`, filepolicy.Version, filepolicy.Version)

// MarkScanClean records that the antimalware scan found nothing.
//
// It is the counterpart of MarkScanRejected and the only path to a clean
// status. Nothing in the HTTP surface reaches it: there is no route, no request
// field and no client value anywhere that decides a scan verdict, because a
// caller who could choose "clean" could put an unscanned file in front of the
// PDF parser.
//
// No row matched means the verdict was not recorded — the attachment does not
// exist, is another workspace's, is deleted, or is in a state no approval
// applies to, rejection included. All are reported as ErrNotFound, and never as
// success.
func (s *PGXAttachmentStore) MarkScanClean(
	ctx context.Context, approval service.ScanApproval,
) (service.AttachmentLifecycleState, error) {
	if approval.ClaimToken != "" || (s != nil && s.scanReceipts) {
		return s.persistScanAttempt(ctx, approval, "clean")
	}

	if approval.Evidence != nil {
		if s == nil || s.pool == nil {
			return service.AttachmentLifecycleState{}, domain.ErrDependenciesUnavailable
		}
		if approval.AttachmentID == "" || approval.WorkspaceID == "" {
			return service.AttachmentLifecycleState{}, domain.ErrInvalidInput
		}
		return markProvenClean(ctx, s.pool, approval)
	}
	return s.applyLifecycleTransition(ctx, markScanCleanQuery,
		approval.AttachmentID, approval.WorkspaceID,
		"a scan verdict needs an attachment and its workspace",
		"attachment cannot take a clean verdict")
}

// markAttachmentDeletedQuery removes an attachment and finishes a preview that
// was still pending, in the same statement.
//
// The reason it is one statement is the reason the rejection is: status and the
// preview columns live on the same row, and writing only deleted_at leaves a
// queued preview job that no claim can ever select — ClaimDuePreviews requires
// deleted_at IS NULL — and that nothing ever concludes. The row would stay
// pending forever, scheduled, for an attachment that no longer exists.
//
// deleted_at uses COALESCE rather than an unconditional now(): a second removal
// must converge without moving the moment the attachment was removed, which is
// the timestamp a retention policy will one day count from. Because the
// statement therefore matches an already-deleted row, it also repairs one left
// with a pending preview by a caller that only wrote deleted_at.
//
// status is deliberately untouched. Deletion and the scan verdict are different
// facts about the row: a file that was rejected and then removed is still a
// file the scanner condemned, and every read path already gates on deleted_at,
// not on the status. A preview that had reached a terminal state — ready
// included — keeps that state, because it is the record that a preview once
// existed; what does not survive is its *object*, which the CTE below reclaims.
//
// # Why the object is reclaimed and the attachment's is not
//
// They are not the same kind of thing. The attachment's object is the user's
// file, and how long a removed file is retained is a policy decision (RF-34)
// that this statement has no business making. A preview is a derived artefact
// with no independent value: once the attachment it was derived from is gone,
// nothing can ever serve it, nothing can ever regenerate a use for it, and
// keeping it is pure accumulation. Leaving it behind was a permanent leak —
// unreachable to every read path and invisible to the cleanup worker, which saw
// the row still pointing at the key and called it referenced.
//
// Same statement, same reasoning as the rejection: the removal and the job that
// reclaims its object commit together or not at all.
const markAttachmentDeletedQuery = `
	WITH removed AS (
		UPDATE files.attachments
		   SET deleted_at = COALESCE(deleted_at, now()),
		       preview_status = CASE
		           WHEN preview_status = 'pending' THEN 'unsupported'
		           ELSE preview_status
		       END,
		       preview_next_attempt_at = CASE
		           WHEN preview_status = 'pending' THEN NULL
		           ELSE preview_next_attempt_at
		       END,
		       updated_at = now()
		 WHERE id = $1
		   AND workspace_id = $2
		RETURNING status, preview_status, preview_object_id
	), orphaned AS (
		INSERT INTO files.object_cleanup_jobs (object_key)
		SELECT ` + previewObjectKeyExpr + `
		  FROM removed
		 WHERE preview_object_id IS NOT NULL
		   AND preview_status = 'ready'
		ON CONFLICT (object_key) DO NOTHING
	)
	SELECT status, preview_status FROM removed`

// MarkAttachmentDeleted soft-deletes an attachment and finalises a preview that
// was still pending.
//
// Both facts move together or not at all, so there is no state in which an
// attachment is gone and a render is still queued for it. Repeating the removal
// converges: the deletion timestamp is kept, the preview stays terminal, and
// the same state is reported.
func (s *PGXAttachmentStore) MarkAttachmentDeleted(
	ctx context.Context, removal service.AttachmentRemoval,
) (service.AttachmentLifecycleState, error) {
	// Fenced for the same reason a rejection is: a removal that commits while a
	// renderer holds the plaintext would leave the parser working on content
	// the system has already decided nobody may see.
	return s.applyFencedTransition(ctx, removal.AttachmentID, markAttachmentDeletedQuery,
		removal.WorkspaceID,
		"a removal needs an attachment and its workspace",
		"attachment cannot be removed")
}

// applyFencedTransition takes the attachment fence and applies the transition
// under it, so no invalidation can overlap a render.
//
// # Why this side uses a transaction-scoped lock
//
// The preview worker holds a *session* lock, on a connection it keeps for the
// length of a render, because a render is tens of seconds long and no
// transaction should be. An invalidation is the opposite shape: one indexed
// UPDATE, over in milliseconds. So it takes the same lock in the same lock
// space with pg_advisory_xact_lock, inside a transaction that also carries the
// UPDATE — the two conflict with each other exactly as two session locks would,
// because PostgreSQL does not distinguish them by holder.
//
// That is not a stylistic choice. Taking a session lock here would mean holding
// one pooled connection for the lock and asking for a *second* to run the
// statement: with several invalidations racing, every connection can end up
// held by a waiter while the holder waits for a connection that will never come
// free. One connection, one transaction, no ordering to get wrong.
//
// The lock is released by the commit, and by the rollback if anything fails, so
// there is no path that leaves an attachment fenced.
//
// # One id, not two
//
// The attachment is named once and used twice — to derive the fence key and as
// the statement's $1 — because those two must be the same row or the fence
// protects nothing. An earlier signature took them as separate parameters; every
// caller passed the same value, but nothing said they had to, and a caller that
// eventually did not would take the lock on A while the UPDATE modified B. That
// is not a defect a test finds later, so the signature carries the invariant
// instead.
func (s *PGXAttachmentStore) applyFencedTransition(
	ctx context.Context, attachmentID, query, workspaceID, invalidInput, notApplicable string,
) (service.AttachmentLifecycleState, error) {
	if s == nil || s.pool == nil {
		return service.AttachmentLifecycleState{}, domain.ErrDependenciesUnavailable
	}
	if s.fence == nil {
		// Fail closed. An unfenced invalidation is not a degraded mode, it is
		// the bug: it can commit underneath a running parser.
		return service.AttachmentLifecycleState{}, fmt.Errorf(
			"%w: %s", domain.ErrDependenciesUnavailable, errFenceUnavailable)
	}
	// Validated before anything is locked, so a malformed request cannot make a
	// legitimate one wait.
	if attachmentID == "" || workspaceID == "" {
		return service.AttachmentLifecycleState{}, fmt.Errorf(
			"%w: %s", domain.ErrInvalidInput, invalidInput)
	}
	key, err := attachmentFenceKey(attachmentID)
	if err != nil {
		return service.AttachmentLifecycleState{}, err
	}
	return s.fence.WithinTransaction(ctx, key, func(tx TransactionalQuerier) (service.AttachmentLifecycleState, error) {
		return scanLifecycleTransition(ctx, tx, query, attachmentID, workspaceID, notApplicable)
	})
}

// applyLifecycleTransition runs one conditional lifecycle statement and reads
// the resulting state back from it.
//
// The three lifecycle operations — approve, reject, remove — differ only in
// their statement. Sharing the execution keeps them identical where they must
// be: the same tenant scoping, the same refusal to treat "no row matched" as
// success, and the same validation of what came back.
func (s *PGXAttachmentStore) applyLifecycleTransition(
	ctx context.Context, query, attachmentID, workspaceID, invalidInput, notApplicable string,
) (service.AttachmentLifecycleState, error) {
	if s == nil || s.pool == nil {
		return service.AttachmentLifecycleState{}, domain.ErrDependenciesUnavailable
	}
	if attachmentID == "" || workspaceID == "" {
		return service.AttachmentLifecycleState{}, fmt.Errorf(
			"%w: %s", domain.ErrInvalidInput, invalidInput)
	}
	return scanLifecycleTransition(ctx, s.pool, query, attachmentID, workspaceID, notApplicable)
}

// TransactionalQuerier is the sliver of pgx a lifecycle statement needs. It is
// satisfied by both a pool and a transaction, which is what lets the fenced and
// unfenced paths share one implementation of the statement.
type TransactionalQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// scanLifecycleTransition runs the statement and reads the resulting state back.
func scanLifecycleTransition(
	ctx context.Context, q TransactionalQuerier, query, attachmentID, workspaceID, notApplicable string, extra ...any,
) (service.AttachmentLifecycleState, error) {
	var status, previewStatus pgtype.Text
	args := append([]any{attachmentID, workspaceID}, extra...)
	err := q.QueryRow(ctx, query, args...).Scan(&status, &previewStatus)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			// Never silently a success: a transition that matched nothing has
			// not been recorded, and the caller has to be able to tell.
			return service.AttachmentLifecycleState{}, fmt.Errorf(
				"%w: %s", domain.ErrNotFound, notApplicable)
		}
		return service.AttachmentLifecycleState{}, fmt.Errorf("apply attachment transition: %w", err)
	}

	state := service.AttachmentLifecycleState{
		Status:        domain.Status(status.String),
		PreviewStatus: previewStatusOf(previewStatus),
	}
	if !state.Status.Valid() {
		return service.AttachmentLifecycleState{}, errors.New("attachment has an unknown status")
	}
	return state, nil
}

// GetAuthorized returns an attachment only if the caller's session is still
// active and the caller can currently reach the attachment's destination. The
// membership check is re-evaluated on every read, so revoking access takes
// effect on the next download rather than at some cache expiry.
//
// It always returns exactly one row: NULL columns mean "not visible", which is
// reported as domain.ErrNotFound whether the attachment is absent, soft
// deleted, or in a destination the caller cannot reach.
func (s *PGXAttachmentStore) GetAuthorized(
	ctx context.Context, input service.AttachmentAuthInput,
) (service.StoredAttachment, error) {
	if s == nil || s.pool == nil {
		return service.StoredAttachment{}, domain.ErrDependenciesUnavailable
	}

	var (
		sessionExpiresAt pgtype.Timestamptz
		id               pgtype.Text
		workspaceID      pgtype.Text
		destinationKind  pgtype.Text
		status           pgtype.Text
		filename         pgtype.Text
		declaredMIME     pgtype.Text
		detectedMIME     pgtype.Text
		size             pgtype.Int8
		objectKey        pgtype.Text
		envelopeVersion  pgtype.Int2
		wrappedDEK       []byte
		kekKeyID         pgtype.Text
		keyWrapVersion   pgtype.Int2
		createdAt        pgtype.Timestamptz
		audioKind        pgtype.Text
		declaredDuration pgtype.Int4

		previewStatus          pgtype.Text
		previewObjectID        pgtype.Text
		previewSize            pgtype.Int8
		previewWrappedDEK      []byte
		previewKEKKeyID        pgtype.Text
		previewEnvelopeVersion pgtype.Int2
		previewKeyWrapVersion  pgtype.Int2
		previewPageCount       pgtype.Int2
		previewContentType     pgtype.Text
		previewWidth           pgtype.Int2
		previewHeight          pgtype.Int2
		previewLifecycleStatus pgtype.Text
		previewExpiresAt       pgtype.Timestamptz
		formatID               pgtype.Text
		policyVersion          pgtype.Int4
		contentDigest          []byte
		integrityRequired      bool
	)
	err := s.pool.QueryRow(ctx, authorizedAttachmentQuery,
		input.SessionID, input.UserID, input.AttachmentID,
	).Scan(
		&sessionExpiresAt, &id, &workspaceID, &destinationKind, &status,
		&filename, &declaredMIME, &detectedMIME, &size, &objectKey,
		&envelopeVersion, &wrappedDEK, &kekKeyID, &keyWrapVersion, &createdAt,
		&audioKind, &declaredDuration,
		&previewStatus, &previewObjectID, &previewSize, &previewWrappedDEK,
		&previewKEKKeyID, &previewEnvelopeVersion, &previewKeyWrapVersion,
		&previewPageCount, &previewContentType, &previewLifecycleStatus,
		&previewExpiresAt, &formatID, &policyVersion, &contentDigest, &integrityRequired,
		&previewWidth, &previewHeight,
	)
	if err != nil {
		return service.StoredAttachment{}, fmt.Errorf("read authorized attachment: %w", err)
	}
	if !sessionExpiresAt.Valid {
		return service.StoredAttachment{}, domain.ErrUnauthorized
	}
	if !id.Valid {
		return service.StoredAttachment{}, domain.ErrNotFound
	}

	attachmentStatus := domain.Status(status.String)
	if !attachmentStatus.Valid() {
		// A row outside the CHECK's closed set is a data-integrity problem, not
		// something to serve.
		return service.StoredAttachment{}, errors.New("attachment has an unknown status")
	}
	return service.StoredAttachment{
		ID:                id.String,
		WorkspaceID:       workspaceID.String,
		ContentDigest:     contentDigest,
		IntegrityRequired: integrityRequired,
		Kind:              domain.DestinationKind(destinationKind.String),
		Status:            attachmentStatus,
		Filename:          filename.String,
		DeclaredMIME:      declaredMIME.String,
		DetectedMIME:      detectedMIME.String,
		Size:              size.Int64,
		StorageObjectKey:  objectKey.String,
		EnvelopeVersion:   int(envelopeVersion.Int16),
		WrappedDEK:        wrappedDEK,
		// A NULL key id means the row is still pending_upload: no key has been
		// sealed for it yet. It stays empty rather than being defaulted to the
		// active key, so a download fails closed instead of claiming a binding
		// that was never produced. The wrap version is NOT NULL from creation,
		// which is what fences out a writer running the previous build.
		KEKKeyID:         kekKeyID.String,
		KeyWrapVersion:   int(keyWrapVersion.Int16),
		CreatedAt:        createdAt.Time.UTC(),
		SessionExpiresAt: sessionExpiresAt.Time.UTC(),
		// pgtype.Int4's zero value is already {Int32: 0, Valid: false}, so an
		// absent column reads as 0 with no branch needed.
		AudioKind:          domain.AudioKind(audioKind.String),
		DeclaredDurationMs: declaredDuration.Int32,

		// The preview columns are NULL until one exists, which the CHECK ties
		// to preview_status: an unknown or absent status therefore reads as
		// "no preview", never as a preview with missing material.
		PreviewStatus:          previewStatusOf(previewStatus),
		PreviewObjectID:        previewObjectID.String,
		PreviewSize:            previewSize.Int64,
		PreviewWrappedDEK:      previewWrappedDEK,
		PreviewKEKKeyID:        previewKEKKeyID.String,
		PreviewEnvelopeVersion: int(previewEnvelopeVersion.Int16),
		PreviewKeyWrapVersion:  int(previewKeyWrapVersion.Int16),
		PreviewPageCount:       int(previewPageCount.Int16),
		PreviewContentType:     previewContentType.String,
		PreviewWidth:           int(previewWidth.Int16),
		PreviewHeight:          int(previewHeight.Int16),
		PreviewLifecycleStatus: domain.PreviewLifecycleStatus(previewLifecycleStatus.String),
		PreviewExpiresAt:       previewExpiresAt.Time.UTC(),
		FormatID:               formatID.String,
		PolicyVersion:          int(policyVersion.Int32),
	}, nil
}

// listPreviewPageDimensionsQuery returns persisted pixel dimensions for pages
// 2..N of an already-authorized attachment (issue #1206).
const listPreviewPageDimensionsQuery = `
	SELECT page_number, width, height
	  FROM files.attachment_preview_pages
	 WHERE attachment_id = $1
	   AND width IS NOT NULL
	   AND height IS NOT NULL
	 ORDER BY page_number`

// ListPreviewPageDimensions returns persisted page dimensions for pages 2..N.
// Authorization and scan-gate checks are performed by the caller beforehand.
func (s *PGXAttachmentStore) ListPreviewPageDimensions(
	ctx context.Context, attachmentID string,
) ([]domain.PreviewManifestPage, error) {
	if s == nil || s.pool == nil {
		return nil, domain.ErrDependenciesUnavailable
	}
	rows, err := s.pool.Query(ctx, listPreviewPageDimensionsQuery, attachmentID)
	if err != nil {
		return nil, fmt.Errorf("list preview page dimensions: %w", err)
	}
	defer rows.Close()

	var pages []domain.PreviewManifestPage
	for rows.Next() {
		var number, width, height pgtype.Int2
		if err := rows.Scan(&number, &width, &height); err != nil {
			return nil, fmt.Errorf("scan preview page dimensions: %w", err)
		}
		if number.Valid && width.Valid && height.Valid && width.Int16 > 0 && height.Int16 > 0 {
			pages = append(pages, domain.PreviewManifestPage{
				Number: int(number.Int16),
				Width:  int(width.Int16),
				Height: int(height.Int16),
			})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate preview page dimensions: %w", err)
	}
	return pages, nil
}

// HasPreviewTextLayer reports whether the document's text was stored with its
// pages (issue #1208). Like the page queries around it, it answers only that:
// authorization and the scan gate belong to the caller.
func (s *PGXAttachmentStore) HasPreviewTextLayer(ctx context.Context, attachmentID string) (bool, error) {
	if s == nil || s.pool == nil {
		return false, domain.ErrDependenciesUnavailable
	}
	var exists bool
	err := s.pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM files.attachment_preview_pages
			 WHERE attachment_id = $1 AND page_number = $2
		)`, attachmentID, domain.PreviewTextLayerSlot,
	).Scan(&exists)
	if err != nil {
		return false, fmt.Errorf("find preview text layer: %w", err)
	}
	return exists, nil
}

// getPreviewPageQuery reads one page beyond the first. Page one is never read
// through this: it lives on files.attachments itself and is served by the
// existing preview path unchanged (see attachment_service.go's
// DocumentPreviewPage). There is no authorization check here on purpose — the
// same reason PGXPreviewStore is a separate type from this one: the caller
// (AttachmentService.DocumentPreviewPage) has already re-authorised and
// re-checked the scan gate through GetAuthorized before this is ever reached,
// so this query answers only "does this page exist", nothing about who may see
// it.
const getPreviewPageQuery = `
	SELECT object_id::text, size_bytes, wrapped_dek, kek_key_id, envelope_version, dek_wrap_version, content_type
	  FROM files.attachment_preview_pages
	 WHERE attachment_id = $1 AND page_number = $2`

// GetPreviewPage reads one extra page's binding. A missing row — the page
// number is out of range, or the attachment has no multi-page preview at all
// — is reported as domain.ErrNotFound, the same non-enumerating answer the
// download and preview routes give for anything a caller may not have.
func (s *PGXAttachmentStore) GetPreviewPage(
	ctx context.Context, attachmentID string, page int,
) (service.PreviewPage, error) {
	if s == nil || s.pool == nil {
		return service.PreviewPage{}, domain.ErrDependenciesUnavailable
	}
	var (
		objectID        pgtype.Text
		size            pgtype.Int8
		wrappedDEK      []byte
		kekKeyID        pgtype.Text
		envelopeVersion pgtype.Int2
		keyWrapVersion  pgtype.Int2
		contentType     pgtype.Text
	)
	err := s.pool.QueryRow(ctx, getPreviewPageQuery, attachmentID, page).Scan(
		&objectID, &size, &wrappedDEK, &kekKeyID, &envelopeVersion, &keyWrapVersion, &contentType,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return service.PreviewPage{}, domain.ErrNotFound
	}
	if err != nil {
		return service.PreviewPage{}, fmt.Errorf("read preview page: %w", err)
	}
	return service.PreviewPage{
		PageNumber:      page,
		ObjectID:        objectID.String,
		Size:            size.Int64,
		WrappedDEK:      wrappedDEK,
		KEKKeyID:        kekKeyID.String,
		ContentType:     contentType.String,
		EnvelopeVersion: int(envelopeVersion.Int16),
		KeyWrapVersion:  int(keyWrapVersion.Int16),
	}, nil
}

// Listing queries, one per destination kind.
//
// They are separate static constants rather than one query with a computed
// predicate because each has to line up with its own partial index:
//
//	idx_attachments_channel      (workspace_id, channel_id,      created_at DESC)
//	                             WHERE destination_kind = 'channel' AND deleted_at IS NULL
//	idx_attachments_conversation (workspace_id, conversation_id, created_at DESC)
//	                             WHERE destination_kind = 'dm'      AND deleted_at IS NULL
//
// Each statement is written so that its index *can* apply; whether the planner
// chooses it is the planner's decision, and nothing here asserts a plan. The
// destination column is compared directly, never through a COALESCE over both
// columns, which is an expression neither index covers. destination_kind is a
// literal rather than a bind parameter, which is what allows a partial index's
// WHERE clause to be matched when the statement is planned.
//
// The ORDER BY's leading key is the index's own created_at DESC column, with id
// DESC as a deterministic tie-break for rows sharing a timestamp. LIMIT bounds
// the rows returned (Limit+1, see ListDestinationAttachments), not the rows the
// database may examine: the status and message filters can reject rows first.
//
// The two share their parameter positions, so the caller passes the same
// arguments in the same order whichever one it picks:
//
//	$1 workspace_id   $2 destination id   $3 listable statuses   $4 limit
//	$5 cursor created_at   $6 cursor id   (only with listAttachmentsAfterCursor)
//
// An attachment still waiting for its message is not listed, for its uploader
// either: nothing was sent to this conversation yet.
//
// Each constant is the filter only; listAttachmentsSQL appends the optional
// cursor predicate and the fixed order. Every fragment is a compile-time
// constant, so no request value ever becomes SQL text.
const (
	listChannelAttachmentsQuery = `
		SELECT a.id::text, a.status, a.preview_status, a.original_filename,
		       COALESCE(a.detected_mime, ''), a.size_bytes, a.created_at,
		       COALESCE(a.audio_kind, ''), COALESCE(a.declared_duration_ms, 0)
		FROM files.attachments AS a
		WHERE a.destination_kind = 'channel'
		  AND a.deleted_at IS NULL
		  AND a.workspace_id = $1
		  AND a.channel_id = $2
		  AND a.status = ANY($3)
		  AND a.draft_expires_at IS NULL
		  AND NOT EXISTS (
		      SELECT 1
		      FROM chat.message_attachments AS ma
		      JOIN chat.messages AS m ON m.id = ma.message_id
		      WHERE ma.attachment_id = a.id AND m.status <> 'active'
		  )
`

	listDMAttachmentsQuery = `
		SELECT a.id::text, a.status, a.preview_status, a.original_filename,
		       COALESCE(a.detected_mime, ''), a.size_bytes, a.created_at,
		       COALESCE(a.audio_kind, ''), COALESCE(a.declared_duration_ms, 0)
		FROM files.attachments AS a
		WHERE a.destination_kind = 'dm'
		  AND a.deleted_at IS NULL
		  AND a.workspace_id = $1
		  AND a.conversation_id = $2
		  AND a.status = ANY($3)
		  AND a.draft_expires_at IS NULL
		  AND NOT EXISTS (
		      SELECT 1
		      FROM chat.message_attachments AS ma
		      JOIN chat.messages AS m ON m.id = ma.message_id
		      WHERE ma.attachment_id = a.id AND m.status <> 'active'
		  )
`
)

const (
	// listAttachmentsAfterCursor continues a listing strictly after the last
	// row of the previous page (issue #897). The row comparison is exactly the
	// ORDER BY below read backwards, so it holds for rows sharing a timestamp:
	// the id tie-break decides. Every value in it is a bind parameter.
	listAttachmentsAfterCursor = `
		  AND (a.created_at, a.id) < ($5::timestamptz, $6::uuid)`

	listAttachmentsOrder = `
		ORDER BY a.created_at DESC, a.id DESC
		LIMIT $4`
)

// listAttachmentsSQL assembles one listing statement from constants.
func listAttachmentsSQL(kind domain.DestinationKind, afterCursor bool) (string, error) {
	filter, err := listAttachmentsQueryForKind(kind)
	if err != nil {
		return "", err
	}
	if afterCursor {
		filter += listAttachmentsAfterCursor
	}
	return filter + listAttachmentsOrder, nil
}

// listAttachmentsQueryForKind picks one of the two constants above.
//
// It switches on the validated domain enum and returns one of two strings known
// at compile time — no column name, table name or predicate is ever built from
// a request value, so there is nothing here for a caller to influence.
func listAttachmentsQueryForKind(kind domain.DestinationKind) (string, error) {
	switch kind {
	case domain.DestinationKindChannel:
		return listChannelAttachmentsQuery, nil
	case domain.DestinationKindDM:
		return listDMAttachmentsQuery, nil
	default:
		return "", fmt.Errorf("%w: invalid destination kind", domain.ErrInvalidInput)
	}
}

// ListDestinationAttachments returns a destination's most recent listable
// attachments.
//
// The caller's access has already been settled by AuthorizeDestination, and
// every identifier below comes from that answer — the workspace in particular
// is the destination row's own, never a request value. Each query pins its own
// destination_kind and compares its own destination column, so a channel UUID
// cannot select a conversation's attachments (or the reverse) even if the
// authorization above ever regressed: the two kinds do not share a predicate.
//
// Only the query string varies by kind. Scanning, mapping, error handling and
// row cleanup are shared, so the two paths cannot drift.
func (s *PGXAttachmentStore) ListDestinationAttachments(
	ctx context.Context, query service.ListDestinationAttachmentsQuery,
) (service.ListedAttachmentPage, error) {
	if s == nil || s.pool == nil {
		return service.ListedAttachmentPage{}, domain.ErrDependenciesUnavailable
	}
	// Resolved before any database work, so an unknown kind never reaches the
	// pool and never becomes an unfiltered read.
	sql, err := listAttachmentsSQL(query.Kind, query.Before != nil)
	if err != nil {
		return service.ListedAttachmentPage{}, err
	}
	limit := domain.NormalizeAttachmentListLimit(query.Limit)
	// One row beyond the page is read and never served: its existence is the
	// whole answer to "is there a next page", so the cursor is never offered
	// for a page that would come back empty.
	args := []any{query.WorkspaceID, query.DestinationID, listableStatuses(), limit + 1}
	if query.Before != nil {
		args = append(args, query.Before.CreatedAt, query.Before.ID)
	}
	rows, err := s.pool.Query(ctx, sql, args...)
	if err != nil {
		return service.ListedAttachmentPage{}, fmt.Errorf("list destination attachments: %w", err)
	}
	defer rows.Close()

	listed := make([]service.ListedAttachment, 0, limit+1)
	for rows.Next() {
		record, err := scanListedAttachment(rows)
		if err != nil {
			return service.ListedAttachmentPage{}, err
		}
		listed = append(listed, record)
	}
	if err := rows.Err(); err != nil {
		return service.ListedAttachmentPage{}, fmt.Errorf("iterate destination attachments: %w", err)
	}
	return listedPage(listed, limit), nil
}

// listedPage trims the probe row and, when it existed, points the cursor at the
// last row actually served.
func listedPage(listed []service.ListedAttachment, limit int) service.ListedAttachmentPage {
	if len(listed) <= limit {
		return service.ListedAttachmentPage{Attachments: listed}
	}
	listed = listed[:limit]
	last := listed[limit-1]
	return service.ListedAttachmentPage{
		Attachments: listed,
		Next:        &domain.AttachmentListCursor{CreatedAt: last.CreatedAt, ID: last.ID},
	}
}

// scanListedAttachment reads one listing row.
func scanListedAttachment(rows pgx.Rows) (service.ListedAttachment, error) {
	var (
		record        service.ListedAttachment
		status        string
		previewStatus pgtype.Text
		createdAt     pgtype.Timestamptz
		audioKind     string
		durationMs    int32
	)
	if err := rows.Scan(
		&record.ID, &status, &previewStatus, &record.Filename,
		&record.DetectedMIME, &record.Size, &createdAt,
		&audioKind, &durationMs,
	); err != nil {
		return service.ListedAttachment{}, fmt.Errorf("scan destination attachment: %w", err)
	}
	record.AudioKind = domain.AudioKind(audioKind)
	record.DeclaredDurationMs = durationMs
	attachmentStatus := domain.Status(status)
	if !attachmentStatus.Valid() {
		// A row outside the CHECK's closed set is a data-integrity problem,
		// not something to serve.
		return service.ListedAttachment{}, errors.New("attachment has an unknown status")
	}
	record.Status = attachmentStatus
	record.PreviewStatus = previewStatusOf(previewStatus)
	record.CreatedAt = createdAt.Time.UTC()
	return record, nil
}

// previewStatusOf maps a stored preview state onto the domain enum, failing
// closed: a NULL — which only a row written before migration 000003 can have —
// and any value outside the closed set both read as "unsupported", the state
// that makes a client draw its fallback. It never invents "ready".
func previewStatusOf(stored pgtype.Text) domain.PreviewStatus {
	status := domain.PreviewStatus(stored.String)
	if !stored.Valid || !status.Valid() {
		return domain.PreviewStatusUnsupported
	}
	return status
}

// Failed generations get at most one fresh three-attempt cycle per day.
// updated_at is written by terminal transitions and the CAS below, so cooldown
// survives restarts and concurrent clients. Normal 30-day expiry stays renewable.
const previewRegenerationCooldown = 24 * time.Hour

const regenerateDocumentPreviewQuery = `
	WITH regenerated AS (
		UPDATE files.attachments
		SET preview_lifecycle_status = 'pending',
		    preview_failure_reason = NULL,
		    preview_next_attempt_at = now(),
		    preview_attempts = 0,
		    updated_at = now()
		WHERE id = $1
		  AND deleted_at IS NULL
		  AND status = 'clean'
		  AND preview_lifecycle_status IN ('failed', 'expired')
          AND (preview_lifecycle_status = 'expired'
               OR updated_at <= now() - ($2 * interval '1 second'))
		RETURNING 1
	)
	SELECT EXISTS (SELECT 1 FROM regenerated)
	    OR EXISTS (
		SELECT 1 FROM files.attachments
		WHERE id = $1 AND deleted_at IS NULL AND status = 'clean'
		  AND preview_lifecycle_status = 'pending'
	)`

// renewPreviewExpiryQuery slides a served preview's expiry back to the full
// 30 days of files/000018 (issue #1310). It writes only once less than half
// of that is left, so a preview viewed all day costs one write a fortnight,
// and it leaves updated_at alone: that column times the regeneration
// cooldown, which a view must not reset.
const renewPreviewExpiryQuery = `
	UPDATE files.attachments
	SET preview_expires_at = now() + interval '30 days'
	WHERE id = $1
	  AND deleted_at IS NULL
	  AND preview_lifecycle_status = 'available'
	  AND preview_expires_at < now() + interval '15 days'`

func (s *PGXAttachmentStore) RenewPreviewExpiry(ctx context.Context, attachmentID string) error {
	if s == nil || s.pool == nil {
		return domain.ErrDependenciesUnavailable
	}
	if _, err := s.pool.Exec(ctx, renewPreviewExpiryQuery, attachmentID); err != nil {
		return fmt.Errorf("renew preview expiry: %w", err)
	}
	return nil
}

func (s *PGXAttachmentStore) RegenerateDocumentPreview(ctx context.Context, attachmentID string) error {
	if s == nil || s.pool == nil {
		return domain.ErrDependenciesUnavailable
	}
	var accepted bool
	if err := s.pool.QueryRow(ctx, regenerateDocumentPreviewQuery, attachmentID, int64(previewRegenerationCooldown/time.Second)).Scan(&accepted); err != nil {
		return fmt.Errorf("regenerate document preview: %w", err)
	}
	if !accepted {
		return domain.ErrPreviewUnavailable
	}
	return nil
}

// listableStatuses is the closed set the listing selects, derived from the
// domain predicate so the SQL filter and Status.Listable can never disagree.
func listableStatuses() []string {
	all := []domain.Status{
		domain.StatusPendingUpload, domain.StatusPendingScan, domain.StatusClean,
		domain.StatusRejected, domain.StatusFailed, domain.StatusDeleted,
	}
	values := make([]string, 0, len(all))
	for _, status := range all {
		if status.Listable() {
			values = append(values, string(status))
		}
	}
	return values
}

// authorizedAttachmentQuery applies the same destination visibility rules the
// upload path uses, against the attachment's stored destination. The LEFT JOIN
// onto a one-row source guarantees a single result row so an invalid session
// (401) stays distinguishable from an invisible attachment (404) without a
// second query.
//
// An attachment nobody has sent yet (draft_expires_at is cleared by the message
// that carries it) belongs to its uploader alone: being in the conversation is
// what lets someone read what was sent there, not what is still being written.
const authorizedAttachmentQuery = authsession.ActiveSessionCTE + `,
	authorized AS (
		SELECT a.id, a.workspace_id, a.destination_kind, a.status,
		       a.original_filename, a.declared_mime, a.detected_mime,
		       a.size_bytes, a.storage_object_key, a.envelope_version,
		       a.wrapped_dek, a.kek_key_id, a.dek_wrap_version, a.created_at,
		       a.audio_kind, a.declared_duration_ms,
		       a.preview_status, a.preview_object_id, a.preview_size_bytes,
		       a.preview_wrapped_dek, a.preview_kek_key_id,
		       a.preview_envelope_version, a.preview_dek_wrap_version,
		       a.preview_page_count, a.preview_content_type,
		       a.preview_lifecycle_status, a.preview_expires_at,
		       a.format_id, a.format_policy_version, a.scan_content_sha256,
		       a.preview_width, a.preview_height
		FROM files.attachments AS a
		CROSS JOIN active_session AS active
		WHERE a.id = $3
		  AND a.deleted_at IS NULL
		  AND (a.draft_expires_at IS NULL OR a.uploader_id = active.user_id)
		  AND NOT EXISTS (
		      SELECT 1
		      FROM chat.message_attachments AS ma
		      JOIN chat.messages AS m ON m.id = ma.message_id
		      WHERE ma.attachment_id = a.id AND m.status <> 'active'
		  )
		  AND (
		    (a.destination_kind = 'channel' AND EXISTS (
		        SELECT 1
		        FROM chat.channels AS c
		        JOIN chat.workspaces AS w
		          ON w.id = c.workspace_id AND w.status = 'active'
		        JOIN chat.workspace_members AS wm
		          ON wm.workspace_id = c.workspace_id
		         AND wm.user_id = active.user_id
		         AND wm.status = 'active'
		        WHERE c.id = a.channel_id
		          AND c.workspace_id = a.workspace_id
		          AND c.status = 'active'
		          AND chat.channel_visible_to_user(c.id, active.user_id)
		    ))
		    OR
		    (a.destination_kind = 'dm' AND EXISTS (
		        SELECT 1
		        FROM chat.dm_conversations AS dc
		        JOIN chat.workspaces AS w
		          ON w.id = dc.workspace_id AND w.status = 'active'
		        JOIN chat.workspace_members AS wm
		          ON wm.workspace_id = dc.workspace_id
		         AND wm.user_id = active.user_id
		         AND wm.status = 'active'
		        JOIN chat.dm_members AS dm
		          ON dm.conversation_id = dc.id
		         AND dm.user_id = active.user_id
		         AND dm.status = 'active'
		        WHERE dc.id = a.conversation_id
		          AND dc.workspace_id = a.workspace_id
		          AND dc.status = 'active'
		    ))
		  )
	)
	SELECT
		(SELECT session_expires_at FROM active_session) AS session_expires_at,
		authorized.id::text,
		authorized.workspace_id::text,
		authorized.destination_kind,
		authorized.status,
		authorized.original_filename,
		authorized.declared_mime,
		authorized.detected_mime,
		authorized.size_bytes,
		authorized.storage_object_key,
		authorized.envelope_version,
		authorized.wrapped_dek,
		authorized.kek_key_id,
		authorized.dek_wrap_version,
		authorized.created_at,
		authorized.audio_kind,
		authorized.declared_duration_ms,
		authorized.preview_status,
		authorized.preview_object_id::text,
		authorized.preview_size_bytes,
		authorized.preview_wrapped_dek,
		authorized.preview_kek_key_id,
		authorized.preview_envelope_version,
		authorized.preview_dek_wrap_version,
		authorized.preview_page_count,
		authorized.preview_content_type,
		authorized.preview_lifecycle_status,
		authorized.preview_expires_at,
		authorized.format_id,
		authorized.format_policy_version,
        authorized.scan_content_sha256, COALESCE(files.scan_receipts_enabled(), true),
        authorized.preview_width, authorized.preview_height
	FROM (SELECT 1) AS single_row
	LEFT JOIN authorized ON true`
