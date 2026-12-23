package storage

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/nicrepository/nchat/libs/go/platform/conversationownership"

	"github.com/nicrepository/nchat/services/auth-service/internal/domain"
)

const pgCodeUniqueViolation = "23505"

// UserStore is the persistence interface for user operations.
type UserStore interface {
	CreateUser(ctx context.Context, input domain.CreateUserInput, passwordHash string) (domain.User, error)
	GetPolicySettings(ctx context.Context) (domain.PolicySettings, error)
	GetUserByID(ctx context.Context, id string) (domain.User, error)
	// GetSelfProfile returns the minimal own-profile fields for an active user
	// (id, display_name, avatar_url). ErrNotFound when the user is missing,
	// deleted, or not active.
	GetSelfProfile(ctx context.Context, id string) (domain.SelfProfile, error)
	// ClaimWhatsNew records that an active user has been shown What's New
	// edition seq and reports whether this call is the one that did.
	ClaimWhatsNew(ctx context.Context, userID string, seq int) (bool, error)
	// UpdateDisplayName sets display_name for an active, non-deleted user and
	// returns the resulting self-profile. ErrNotFound when the user is
	// missing, deleted, or not active — the same scope GetSelfProfile reads.
	UpdateDisplayName(ctx context.Context, userID, displayName string) (domain.SelfProfile, error)
	// UpdateProfileFields sets job_title, bio, timezone and custom_status for
	// an active, non-deleted user in a single UPDATE, and
	// returns the resulting self-profile. Each argument is independently
	// optional: nil leaves that column untouched, a non-nil pointer to ""
	// clears it, and a non-nil pointer to a non-empty string sets it. This is
	// what lets two different callers (a display-name-only save and a
	// details-only save) share one PATCH endpoint without either one
	// clobbering fields the other never touched. ErrNotFound when the user is
	// missing, deleted, or not active — the same scope UpdateDisplayName
	// writes under.
	UpdateProfileFields(ctx context.Context, userID string, jobTitle, bio, timezone, customStatus *string) (domain.SelfProfile, error)
	UpdateUserStatus(ctx context.Context, id, status string) (domain.User, error)
	// SetAvatarURL points the user's avatar_url at url and returns the previous
	// value (empty when there was none) so the caller can delete the orphaned
	// file after the row is committed. Only an active, non-deleted user is
	// updated; ErrNotFound otherwise.
	SetAvatarURL(ctx context.Context, userID, url string) (previous string, err error)
	// ClearAvatarURL sets avatar_url to NULL and returns the previous value.
	// It is idempotent: clearing an already-empty avatar returns "" with no
	// error, as long as the user exists and is active.
	ClearAvatarURL(ctx context.Context, userID string) (previous string, err error)
	// GetAdminWorkspaceID returns the workspace userID administers. It is the
	// only source of workspace identity for the admin endpoints: nothing the
	// browser sends reaches it. ErrForbidden when the caller administers no
	// active workspace, which is also the answer for a plain member or guest.
	GetAdminWorkspaceID(ctx context.Context, userID string) (string, error)
	// ListWorkspaceUsers returns at most limit members of workspaceID in user_id
	// order, resuming strictly after afterUserID when it is non-empty. The
	// caller must have obtained workspaceID from GetAdminWorkspaceID.
	ListWorkspaceUsers(ctx context.Context, workspaceID string, limit int, afterUserID string) ([]domain.WorkspaceUser, error)
}

// PGXUserStore implements UserStore using a pgx connection pool.
type PGXUserStore struct {
	pool Pool
}

func NewPGXUserStore(pool Pool) *PGXUserStore {
	return &PGXUserStore{pool: pool}
}

func (s *PGXUserStore) GetPolicySettings(ctx context.Context) (domain.PolicySettings, error) {
	var p domain.PolicySettings
	err := s.pool.QueryRow(ctx, `
		SELECT min_password_length, require_uppercase, require_lowercase,
		       require_number, require_symbol, failed_login_limit,
		       failed_login_window_minutes, failed_login_lockout_minutes,
		       session_idle_timeout_minutes, max_devices_per_user,
		       password_reset_token_ttl_minutes, invite_token_ttl_hours,
		       COALESCE(password_expiration_days, 0)
		FROM auth.auth_policy_settings
		WHERE id = 1`).Scan(
		&p.MinPasswordLength, &p.RequireUppercase, &p.RequireLowercase,
		&p.RequireNumber, &p.RequireSymbol, &p.FailedLoginLimit,
		&p.FailedLoginWindowMinutes, &p.FailedLoginLockoutMinutes,
		&p.SessionIdleTimeoutMinutes, &p.MaxDevicesPerUser,
		&p.PasswordResetTokenTTLMinutes, &p.InviteTokenTTLHours,
		&p.PasswordExpirationDays,
	)
	if err != nil {
		return domain.PolicySettings{}, fmt.Errorf("get policy settings: %w", err)
	}
	return p, nil
}

func (s *PGXUserStore) CreateUser(ctx context.Context, input domain.CreateUserInput, passwordHash string) (domain.User, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return domain.User{}, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx) //nolint:errcheck

	var u domain.User
	err = tx.QueryRow(ctx, `
		INSERT INTO auth.users (email, display_name, full_name, status, auth_source, email_verified_at)
		VALUES ($1, $2, $3, 'active', 'manual', now())
		RETURNING id, email::text, display_name, COALESCE(full_name, ''), status, auth_source,
		          email_verified_at, created_at, updated_at`,
		input.Email, input.DisplayName, nullableString(input.FullName),
	).Scan(
		&u.ID, &u.Email, &u.DisplayName, &u.FullName, &u.Status, &u.AuthSource,
		&u.EmailVerifiedAt, &u.CreatedAt, &u.UpdatedAt,
	)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == pgCodeUniqueViolation {
			return domain.User{}, domain.ErrDuplicateEmail
		}
		return domain.User{}, fmt.Errorf("insert user: %w", err)
	}

	_, err = tx.Exec(ctx, `
		INSERT INTO auth.user_password_credentials (user_id, password_hash, must_change_password)
		VALUES ($1, $2, $3)`,
		u.ID, passwordHash, input.MustChangePassword,
	)
	if err != nil {
		return domain.User{}, fmt.Errorf("insert password credential: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return domain.User{}, fmt.Errorf("commit tx: %w", err)
	}
	return u, nil
}

func (s *PGXUserStore) GetSelfProfile(ctx context.Context, id string) (domain.SelfProfile, error) {
	var p domain.SelfProfile
	var avatar, jobTitle, bio, timezone, customStatus *string
	err := s.pool.QueryRow(ctx, `
		SELECT id, display_name, avatar_url, job_title, bio, timezone, custom_status
		FROM auth.users
		WHERE id = $1
		  AND status = 'active'
		  AND deleted_at IS NULL`,
		id,
	).Scan(&p.ID, &p.DisplayName, &avatar, &jobTitle, &bio, &timezone, &customStatus)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return domain.SelfProfile{}, domain.ErrNotFound
		}
		return domain.SelfProfile{}, fmt.Errorf("get self profile: %w", err)
	}
	applySelfProfileOptionalFields(&p, avatar, jobTitle, bio, timezone, customStatus)
	return p, nil
}

// ClaimWhatsNew moves an active user's What's New marker to edition seq and
// reports whether this call moved it (issue #1362). The UPDATE only matches
// while the stored edition is older, so the marker never goes back and, of two
// devices claiming the same edition at once, the row lock lets exactly one see
// true: the edition is shown once per person, not once per device.
func (s *PGXUserStore) ClaimWhatsNew(ctx context.Context, userID string, seq int) (bool, error) {
	tag, err := s.pool.Exec(ctx, `
		UPDATE auth.users
		SET whats_new_seq = $2
		WHERE id = $1
		  AND status = 'active'
		  AND deleted_at IS NULL
		  AND whats_new_seq < $2`,
		userID, seq,
	)
	if err != nil {
		return false, fmt.Errorf("claim whats new: %w", err)
	}
	return tag.RowsAffected() == 1, nil
}

// applySelfProfileOptionalFields copies the nullable columns every query site
// below scans into their SelfProfile fields, "" when NULL. Kept in one place
// so the query sites can't drift on which column maps to which field.
func applySelfProfileOptionalFields(p *domain.SelfProfile, avatar, jobTitle, bio, timezone, customStatus *string) {
	if avatar != nil {
		p.AvatarURL = *avatar
	}
	if jobTitle != nil {
		p.JobTitle = *jobTitle
	}
	if bio != nil {
		p.Bio = *bio
	}
	if timezone != nil {
		p.Timezone = *timezone
	}
	if customStatus != nil {
		p.CustomStatus = *customStatus
	}
}

// UpdateDisplayName sets display_name for an active, non-deleted user in a
// single UPDATE and returns the resulting profile via RETURNING, so the row
// read back is guaranteed to be the one just persisted — never a stale value
// from a concurrent writer. Two concurrent calls for the same user simply
// serialise on Postgres's normal per-row update lock; the last commit wins,
// same last-write-wins semantics SetAvatarURL already relies on. The other
// optional profile columns are read back but never written by this method —
// display_name and job_title/bio/timezone/custom_status are
// independent writes (see UpdateProfileFields), so this UPDATE's SET clause
// names only display_name.
func (s *PGXUserStore) UpdateDisplayName(ctx context.Context, userID, displayName string) (domain.SelfProfile, error) {
	var p domain.SelfProfile
	var avatar, jobTitle, bio, timezone, customStatus *string
	err := s.pool.QueryRow(ctx, `
		UPDATE auth.users
		SET display_name = $2, updated_at = now()
		WHERE id = $1
		  AND status = 'active'
		  AND deleted_at IS NULL
		RETURNING id, display_name, avatar_url, job_title, bio, timezone, custom_status`,
		userID, displayName,
	).Scan(&p.ID, &p.DisplayName, &avatar, &jobTitle, &bio, &timezone, &customStatus)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return domain.SelfProfile{}, domain.ErrNotFound
		}
		return domain.SelfProfile{}, fmt.Errorf("update display name: %w", err)
	}
	applySelfProfileOptionalFields(&p, avatar, jobTitle, bio, timezone, customStatus)
	return p, nil
}

// UpdateProfileFields sets job_title, bio, timezone and custom_status in a
// single UPDATE and returns the full resulting profile via
// RETURNING — the same read-your-write guarantee UpdateDisplayName provides
// for display_name.
//
// Each argument is independently optional, which the CASE expressions below
// implement directly in SQL rather than by building the query text
// dynamically: a nil pointer leaves its column exactly as it was (the CASE
// falls through to the column's own current value), a pointer to "" clears it
// (stored as NULL, matching how GetSelfProfile/UpdateDisplayName already
// treat NULL as "unset"), and a pointer to a non-empty string sets it. The
// boolean parameters ($6-$9) are what the CASE branches on; they are still
// bind parameters, never interpolated text, so this stays exactly as safe
// against injection as every other query in this file.
func (s *PGXUserStore) UpdateProfileFields(ctx context.Context, userID string, jobTitle, bio, timezone, customStatus *string) (domain.SelfProfile, error) {
	var p domain.SelfProfile
	var avatarOut, jobTitleOut, bioOut, timezoneOut, customStatusOut *string
	err := s.pool.QueryRow(ctx, `
		UPDATE auth.users
		SET job_title     = CASE WHEN $6 THEN $2 ELSE job_title END,
		    bio           = CASE WHEN $7 THEN $3 ELSE bio END,
		    timezone      = CASE WHEN $8 THEN $4 ELSE timezone END,
		    custom_status = CASE WHEN $9 THEN $5 ELSE custom_status END,
		    updated_at = now()
		WHERE id = $1
		  AND status = 'active'
		  AND deleted_at IS NULL
		RETURNING id, display_name, avatar_url, job_title, bio, timezone, custom_status`,
		userID,
		nullableStringPtr(jobTitle), nullableStringPtr(bio), nullableStringPtr(timezone),
		nullableStringPtr(customStatus),
		jobTitle != nil, bio != nil, timezone != nil, customStatus != nil,
	).Scan(&p.ID, &p.DisplayName, &avatarOut, &jobTitleOut, &bioOut, &timezoneOut, &customStatusOut)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return domain.SelfProfile{}, domain.ErrNotFound
		}
		return domain.SelfProfile{}, fmt.Errorf("update profile fields: %w", err)
	}
	applySelfProfileOptionalFields(&p, avatarOut, jobTitleOut, bioOut, timezoneOut, customStatusOut)
	return p, nil
}

func (s *PGXUserStore) GetUserByID(ctx context.Context, id string) (domain.User, error) {
	var u domain.User
	err := s.pool.QueryRow(ctx, `
		SELECT id, email::text, display_name, COALESCE(full_name, ''), status, auth_source,
		       email_verified_at, created_at, updated_at
		FROM auth.users
		WHERE id = $1
		  AND deleted_at IS NULL`,
		id,
	).Scan(&u.ID, &u.Email, &u.DisplayName, &u.FullName, &u.Status, &u.AuthSource,
		&u.EmailVerifiedAt, &u.CreatedAt, &u.UpdatedAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return domain.User{}, domain.ErrNotFound
		}
		return domain.User{}, fmt.Errorf("get user by id: %w", err)
	}
	return u, nil
}

func (s *PGXUserStore) UpdateUserStatus(ctx context.Context, id, newStatus string) (domain.User, error) {
	value, err := conversationownership.Retry(ctx, func() (domain.User, error) { return s.updateUserStatusOnce(ctx, id, newStatus) })
	if conversationownership.SQLState(err) == "P0953" {
		return domain.User{}, domain.ErrConversationOwnershipConflict
	}
	return value, err
}

func (s *PGXUserStore) updateUserStatusOnce(ctx context.Context, id, newStatus string) (domain.User, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return domain.User{}, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx) //nolint:errcheck
	available, err := prepareOwnershipInvalidation(ctx, tx, id)
	if err != nil {
		return domain.User{}, err
	}

	// Lock the user row and read current status to validate the transition atomically.
	var currentStatus string
	err = tx.QueryRow(ctx, `
		SELECT status FROM auth.users
		WHERE id = $1 AND deleted_at IS NULL
		FOR UPDATE`,
		id,
	).Scan(&currentStatus)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return domain.User{}, domain.ErrNotFound
		}
		return domain.User{}, fmt.Errorf("lock user for status update: %w", err)
	}

	if err := domain.ValidateStatusTransition(currentStatus, newStatus); err != nil {
		return domain.User{}, err
	}

	if err := succeedAccountSuspension(ctx, tx, id, newStatus, available); err != nil {
		return domain.User{}, err
	}

	var u domain.User
	err = tx.QueryRow(ctx, `
		UPDATE auth.users
		SET status = $2, updated_at = now()
		WHERE id = $1
		  AND deleted_at IS NULL
		RETURNING id, email::text, display_name, COALESCE(full_name, ''), status, auth_source,
		          email_verified_at, created_at, updated_at`,
		id, newStatus,
	).Scan(&u.ID, &u.Email, &u.DisplayName, &u.FullName, &u.Status, &u.AuthSource,
		&u.EmailVerifiedAt, &u.CreatedAt, &u.UpdatedAt)
	if err != nil {
		return domain.User{}, fmt.Errorf("update user status: %w", err)
	}

	if err := closeOutSuspendedAccess(ctx, tx, id, newStatus); err != nil {
		return domain.User{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return domain.User{}, fmt.Errorf("commit tx: %w", err)
	}
	return u, nil
}

func nullableString(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// nullableStringPtr is nullableString for an optional argument: a nil pointer
// (field not provided) is passed through as NULL too, which is harmless
// because UpdateProfileFields's CASE expressions never select this value for
// a nil pointer in the first place — this only has to be a valid bind
// parameter, not a meaningful one, in that case.
func nullableStringPtr(s *string) any {
	if s == nil {
		return nil
	}
	return nullableString(*s)
}

// SetAvatarURL updates the avatar reference for an active user, returning the
// prior value so the caller can clean up the replaced file. The UPDATE is
// gated on status='active' AND deleted_at IS NULL so a suspended or scrubbed
// user can never (re)acquire an avatar through this path.
func (s *PGXUserStore) SetAvatarURL(ctx context.Context, userID, url string) (string, error) {
	return s.swapAvatarURL(ctx, userID, nullableString(url))
}

// ClearAvatarURL sets avatar_url to NULL for an active user and returns the
// prior value. Clearing an already-null avatar is not an error.
func (s *PGXUserStore) ClearAvatarURL(ctx context.Context, userID string) (string, error) {
	return s.swapAvatarURL(ctx, userID, nil)
}

func (s *PGXUserStore) swapAvatarURL(ctx context.Context, userID string, newValue any) (string, error) {
	// The CTE captures the pre-update avatar_url (RETURNING on the UPDATE would
	// otherwise expose the new value); the row lock also serialises concurrent
	// avatar swaps for the same user.
	var previous *string
	err := s.pool.QueryRow(ctx, `
		WITH target AS (
		    SELECT id, avatar_url
		    FROM auth.users
		    WHERE id = $1 AND status = 'active' AND deleted_at IS NULL
		    FOR UPDATE
		)
		UPDATE auth.users u
		SET avatar_url = $2, updated_at = now()
		FROM target
		WHERE u.id = target.id
		RETURNING target.avatar_url`,
		userID, newValue,
	).Scan(&previous)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", domain.ErrNotFound
		}
		return "", fmt.Errorf("swap avatar url: %w", err)
	}
	if previous == nil {
		return "", nil
	}
	return *previous, nil
}

// GetAdminWorkspaceID resolves the workspace userID administers.
//
// This is the workspace-scoping decision for the whole admin API, taken from
// the caller's own membership row and nothing else. The three conditions are
// each load-bearing: the role check is the authorization (a member, a moderator
// or a guest matches no row and gets ErrForbidden), the membership status check
// keeps a suspended or departed admin out, and the workspace status check keeps
// an archived workspace from being administered.
//
// RF-74 deliberately did not widen this to the workspace moderator. A moderator
// moderates channel structure and channel membership inside chat-service; this
// query gates user administration — listing the workspace's users, inviting
// them, suspending and reactivating them — which is the Admin de Workspace
// capability and nothing less. It mirrors domain.CanManageWorkspace in
// chat-service, not domain.CanModerateWorkspace.
//
// A caller who administers several workspaces resolves to the oldest
// membership, which is stable across calls, so the list and any follow-up
// mutation always agree on one workspace.
func (s *PGXUserStore) GetAdminWorkspaceID(ctx context.Context, userID string) (string, error) {
	var workspaceID string
	err := s.pool.QueryRow(ctx, `
		SELECT wm.workspace_id::text
		FROM chat.workspace_members wm
		JOIN chat.workspaces w
		  ON w.id = wm.workspace_id AND w.status = 'active'
		WHERE wm.user_id = $1::uuid
		  AND wm.status = 'active'
		  AND wm.role IN ('owner', 'admin')
		ORDER BY wm.joined_at, wm.workspace_id
		LIMIT 1`,
		userID,
	).Scan(&workspaceID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", domain.ErrForbidden
		}
		return "", fmt.Errorf("get admin workspace: %w", err)
	}
	return workspaceID, nil
}

// ListWorkspaceUsers returns one page of the members of workspaceID.
//
// The join against chat.workspace_members is the tenant boundary: rows are
// reachable only through a membership of the workspace passed in, so there is
// no result set that spans workspaces even if auth.users holds accounts from
// several — and no cursor value can widen it, because the workspace filter is
// a separate, always-present predicate.
//
// Ordering is wm.user_id alone, which is the second column of the membership
// table's primary key. That is the whole point of ordering on it: the filter
// (workspace_id = $1), the resumption (user_id > $2) and the sort are all
// answered by one range scan of (workspace_id, user_id), so a page costs its
// own rows and nothing more.
//
// It replaced an order by lower(coalesce(display_name, email)). That expression
// was correct but unindexable: no index covers it, so every page sorted the
// workspace's entire membership before returning fifty rows — cost growing with
// the tenant while the response stayed the same size (CWE-1050). User id is not
// a meaningful order to a person; the table sorts what it has client-side, and
// paging is by id.
//
// A single column also makes the keyset a plain > rather than a row-value
// comparison, and being the primary key it is already unique, so no tiebreak is
// needed for the order to be total — which is what keeps a cursor from skipping
// or repeating rows between pages.
//
// Resumption is a range predicate rather than OFFSET, so page N costs the same
// as page 1 and concurrent inserts cannot shift the window.
//
// Members who left are excluded; suspended ones are not, because deciding
// whether to reactivate them is what the screen exists for. Soft-deleted
// accounts never appear.
func (s *PGXUserStore) ListWorkspaceUsers(ctx context.Context, workspaceID string, limit int, afterUserID string) ([]domain.WorkspaceUser, error) {
	// Passed as NULL rather than an empty string: the comparison is against a
	// uuid, and "" is not one. NULL makes the predicate a no-op for page 1.
	var after any
	if afterUserID != "" {
		after = afterUserID
	}

	rows, err := s.pool.Query(ctx, `
		SELECT u.id::text, u.email::text, u.display_name, COALESCE(u.full_name, ''),
		       u.status, u.auth_source, u.created_at
		FROM chat.workspace_members wm
		JOIN auth.users u
		  ON u.id = wm.user_id AND u.deleted_at IS NULL
		WHERE wm.workspace_id = $1::uuid
		  AND wm.status <> 'left'
		  AND ($2::uuid IS NULL OR wm.user_id > $2::uuid)
		ORDER BY wm.user_id
		LIMIT $3`,
		workspaceID, after, limit,
	)
	if err != nil {
		return nil, fmt.Errorf("list workspace users: %w", err)
	}
	defer rows.Close()

	users := make([]domain.WorkspaceUser, 0)
	for rows.Next() {
		var u domain.WorkspaceUser
		if err := rows.Scan(&u.ID, &u.Email, &u.DisplayName, &u.FullName,
			&u.Status, &u.AuthSource, &u.CreatedAt); err != nil {
			return nil, fmt.Errorf("scan workspace user: %w", err)
		}
		users = append(users, u)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate workspace users: %w", err)
	}
	return users, nil
}

func prepareOwnershipInvalidation(ctx context.Context, tx pgx.Tx, userID string) (bool, error) {
	if _, err := tx.Exec(ctx, conversationownership.SerializableSQL); err != nil {
		return false, err
	}
	var available bool
	if err := tx.QueryRow(ctx, conversationownership.AvailabilitySQL).Scan(&available); err != nil {
		return false, err
	}
	if !available {
		return false, nil
	}
	_, err := tx.Exec(ctx, conversationownership.LockUserSQL, userID)
	return true, err
}

// Session revocation and OIDC invalidation remain in the status transaction.
func closeOutSuspendedAccess(ctx context.Context, tx pgx.Tx, id, newStatus string) error {
	if newStatus != "suspended" {
		return nil
	}
	if _, err := tx.Exec(ctx, `
			WITH revoked AS (
			    UPDATE auth.user_sessions
			    SET revoked_at = now(), revoked_reason = 'admin_suspension'
			    WHERE user_id = $1 AND revoked_at IS NULL
			    RETURNING id
			)
			UPDATE auth.refresh_token_history
			SET status = 'revoked', revoked_at = now()
			WHERE session_id IN (SELECT id FROM revoked)
			  AND status = 'active'`,
		id,
	); err != nil {
		return fmt.Errorf("revoke sessions on suspension: %w", err)
	}

	// Invalidate any pending OIDC exchange codes for this user.
	// user_json->>'id' stores the user UUID as text; no migration required.
	// Activation intentionally does NOT reset used_at — a code invalidated by
	// suspension cannot be replayed even if the user is later reactivated.
	if _, err := tx.Exec(ctx, `
			UPDATE auth.oidc_exchange_codes
			SET used_at = now()
			WHERE used_at IS NULL
			  AND expires_at > now()
			  AND user_json->>'id' = $1`,
		id,
	); err != nil {
		return fmt.Errorf("invalidate oidc exchange codes on suspension: %w", err)
	}
	return nil
}
