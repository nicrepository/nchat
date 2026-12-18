// Package conversationownership holds the transaction protocol shared by
// account invalidation writers and chat conversation writers.
package conversationownership

import (
	"context"
	"errors"
	"math/rand/v2"
	"time"
)

const SerializableSQL = "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE"

// Auth can deploy before chat's expand migration. Until the helper exists,
// ownership is disabled and invalidation retains its existing semantics.
const AvailabilitySQL = `SELECT to_regprocedure('chat.lock_user_ownership_conversations(uuid,uuid)') IS NOT NULL`
const LockUserSQL = `SELECT chat.lock_user_ownership_conversations($1::uuid,NULL)`

type sqlStateError interface{ SQLState() string }

func SQLState(err error) string {
	var state sqlStateError
	if errors.As(err, &state) {
		return state.SQLState()
	}
	return ""
}

// A retried attempt waits first. Its predecessor's rollback released the writers
// queued behind its conversation lock; starting the next snapshot while they still
// hold the conversation's message sequence counter would fail it again (40001).
// The wait doubles up to a cap, with jitter so concurrent retriers spread out.
const (
	retryAttempts  = 3
	retryBaseDelay = 20 * time.Millisecond
	retryMaxDelay  = 200 * time.Millisecond
)

func Retry[T any](ctx context.Context, operation func() (T, error)) (T, error) {
	return retry(ctx, operation, waitContext)
}

func retry[T any](ctx context.Context, operation func() (T, error), wait func(context.Context, time.Duration) error) (T, error) {
	var value T
	var err error
	for attempt := range retryAttempts {
		if waitErr := pause(ctx, attempt, wait); waitErr != nil {
			return value, waitErr
		}
		value, err = operation()
		state := SQLState(err)
		if state != "40001" && state != "40P01" {
			return value, err
		}
		if ctx.Err() != nil {
			return value, ctx.Err()
		}
	}
	return value, err
}

// The first attempt runs at once; each later one waits for its backoff.
func pause(ctx context.Context, attempt int, wait func(context.Context, time.Duration) error) error {
	if attempt == 0 {
		return nil
	}
	return wait(ctx, retryDelay(attempt, rand.Int64N))
}

// Half the capped exponential ceiling, plus up to the other half at random.
func retryDelay(attempt int, jitter func(int64) int64) time.Duration {
	ceiling := min(retryBaseDelay<<(attempt-1), retryMaxDelay)
	return ceiling/2 + time.Duration(jitter(int64(ceiling/2)+1))
}

func waitContext(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
