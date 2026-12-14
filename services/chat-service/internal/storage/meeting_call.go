package storage

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

// A meeting's call (issue #1060) is authorized by the meeting's own rules,
// read inside the call operation's transaction: the meeting row FOR SHARE, so
// a cancellation either commits before the decision and is seen, or waits for
// it; and the actor's facts as every meeting read takes them. The decision is
// the domain's — AuthorizeMeeting for being in the call, plus the join window
// for entering it — never a second copy of it in SQL.
//
// What a caller learns is the domain's answer, mapped so that a meeting the
// actor may not see is indistinguishable from no meeting at all.

// meetingCallPurpose says which question is asked.
type meetingCallPurpose int

const (
	// meetingCallStay: may the actor be in the call now — renew a lease, read
	// the active call, leave. Visibility and an open meeting; no window, so a
	// meeting running late never drops the people in it.
	meetingCallStay meetingCallPurpose = iota
	// meetingCallEnter: may the actor be admitted now. Adds the window.
	meetingCallEnter
	// meetingCallObserve: may the actor learn the meeting's active call
	// (call.resource.sync). The stay question, read from the transaction's
	// snapshot without locking anything.
	meetingCallObserve
)

// authorizeMeetingCall answers purpose for actorID on meetingID. false with no
// error is "not visible to this actor"; ErrMeetingJoinNotOpen and
// ErrMeetingInvalidState are answers to an actor who may see the meeting.
func authorizeMeetingCall(ctx context.Context, tx queryRower, workspaceID, actorID, meetingID string, purpose meetingCallPurpose) (bool, error) {
	lock := " FOR SHARE"
	if purpose == meetingCallObserve {
		lock = ""
	}
	m, err := scanMeeting(tx.QueryRow(ctx, `SELECT `+meetingColumns+`
 FROM chat.meetings WHERE id = $1 AND workspace_id = $2`+lock, meetingID, workspaceID))
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read meeting for call: %w", err)
	}
	actor, err := loadMeetingActor(ctx, tx, m, actorID)
	if err != nil {
		return false, fmt.Errorf("read meeting actor for call: %w", err)
	}
	if purpose != meetingCallEnter {
		return meetingCallAnswer(domain.AuthorizeMeeting(m, actor, domain.MeetingCapabilityJoin), false)
	}
	var now time.Time
	if err := tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return false, fmt.Errorf("read clock for meeting call: %w", err)
	}
	return meetingCallAnswer(domain.AuthorizeMeetingCallAdmission(m, actor, now), true)
}

// meetingCallAnswer maps the domain's decision. Not visible (ErrNotFound) and
// forbidden collapse into false. For an admission, a closed window and a
// meeting that is over are told as such; for staying, every refusal is false,
// which ends the lease exactly as a lost channel membership does.
func meetingCallAnswer(err error, admission bool) (bool, error) {
	switch {
	case err == nil:
		return true, nil
	case admission && (errors.Is(err, domain.ErrMeetingJoinNotOpen) || errors.Is(err, domain.ErrMeetingInvalidState)):
		return false, err
	default:
		return false, nil
	}
}

// authorizeResourceAdmission decides whether actorID may be admitted into a
// resource target's call now: the target's membership for a channel or group,
// the meeting's rules and window for a meeting.
func authorizeResourceAdmission(ctx context.Context, tx queryRower, workspaceID, actorID string, targetType domain.CallTargetType, targetID string) (bool, error) {
	if targetType == domain.CallTargetMeeting {
		return authorizeMeetingCall(ctx, tx, workspaceID, actorID, targetID, meetingCallEnter)
	}
	return authorizeResourceTarget(ctx, tx, workspaceID, actorID, targetType, targetID)
}

// activeMeetingCall answers call.resource.sync for a meeting: whether the
// actor may know, and the active call if there is one. One REPEATABLE READ
// snapshot, established by the statement that reads observed_at, decides all
// three — the same guarantee the single-statement channel and group queries
// give.
func (s *PGXCallStore) activeMeetingCall(ctx context.Context, workspaceID, actorID, meetingID string) (ActiveResourceCallResult, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ActiveResourceCallResult{}, fmt.Errorf("begin active meeting call: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`); err != nil {
		return ActiveResourceCallResult{}, fmt.Errorf("isolate active meeting call: %w", err)
	}
	var result ActiveResourceCallResult
	if err := tx.QueryRow(ctx, `SELECT statement_timestamp()`).Scan(&result.ObservedAt); err != nil {
		return ActiveResourceCallResult{}, fmt.Errorf("observe active meeting call: %w", err)
	}
	result.ObservedAt = result.ObservedAt.UTC()
	result.Authorized, err = authorizeMeetingCall(ctx, tx, workspaceID, actorID, meetingID, meetingCallObserve)
	if err != nil || !result.Authorized {
		return result, err
	}
	call, err := scanCall(tx.QueryRow(ctx, `SELECT `+callSelectColumns+` FROM chat.calls
 WHERE workspace_id = $1 AND target_type = 'meeting' AND target_id = $2 AND status = 'active'`, workspaceID, meetingID))
	if errors.Is(err, pgx.ErrNoRows) {
		return result, nil
	}
	if err != nil {
		return ActiveResourceCallResult{}, fmt.Errorf("find active meeting call: %w", err)
	}
	result.Call, result.Found = call, true
	return result, nil
}
