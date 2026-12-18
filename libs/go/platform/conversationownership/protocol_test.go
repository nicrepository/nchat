package conversationownership

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"
)

type stateError string

func (e stateError) Error() string    { return string(e) }
func (e stateError) SQLState() string { return string(e) }

func TestRetry(t *testing.T) {
	for _, tc := range []struct {
		name, state        string
		failures, attempts int
	}{
		{"serialization recovers", "40001", 2, 3},
		{"deadlock recovers", "40P01", 1, 2},
		{"bounded", "40001", 4, 3},
		{"domain conflict is final", "P0953", 1, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			value, err := Retry(t.Context(), func() (int, error) {
				calls++
				if calls <= tc.failures {
					return 0, fmt.Errorf("wrapped: %w", stateError(tc.state))
				}
				return 42, nil
			})
			if calls != tc.attempts {
				t.Fatalf("calls=%d", calls)
			}
			if tc.failures < tc.attempts && (err != nil || value != 42) {
				t.Fatalf("value=%d err=%v", value, err)
			}
			if tc.failures >= tc.attempts && SQLState(err) != tc.state {
				t.Fatalf("error=%v", err)
			}
		})
	}
}

func TestRetryCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	calls := 0
	_, err := Retry(ctx, func() (bool, error) { calls++; cancel(); return false, stateError("40001") })
	if calls != 1 || !errors.Is(err, context.Canceled) {
		t.Fatalf("calls=%d error=%v", calls, err)
	}
	if SQLState(errors.New("ordinary")) != "" {
		t.Fatal("ordinary error has SQL state")
	}
}

func TestRetryWaitsBetweenAttempts(t *testing.T) {
	var waits []time.Duration
	calls := 0
	_, err := retry(t.Context(), func() (int, error) { calls++; return 0, stateError("40001") },
		func(_ context.Context, delay time.Duration) error { waits = append(waits, delay); return nil })
	if calls != retryAttempts || len(waits) != retryAttempts-1 || SQLState(err) != "40001" {
		t.Fatalf("calls=%d waits=%v err=%v", calls, waits, err)
	}
	for i, delay := range waits {
		ceiling := retryBaseDelay << i
		if delay < ceiling/2 || delay > ceiling {
			t.Fatalf("wait %d = %v, want within [%v, %v]", i, delay, ceiling/2, ceiling)
		}
	}
}

func TestRetryDelayBounds(t *testing.T) {
	none := func(int64) int64 { return 0 }
	most := func(n int64) int64 { return n - 1 }
	if got := retryDelay(1, none); got != retryBaseDelay/2 {
		t.Fatalf("first floor %v", got)
	}
	if got := retryDelay(2, most); got != 2*retryBaseDelay {
		t.Fatalf("second ceiling %v", got)
	}
	if got := retryDelay(30, most); got != retryMaxDelay {
		t.Fatalf("capped %v", got)
	}
}

func TestRetryCancelledWhileWaiting(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	calls := 0
	_, err := retry(ctx, func() (int, error) { calls++; return 0, stateError("40P01") },
		func(ctx context.Context, delay time.Duration) error { cancel(); return waitContext(ctx, delay) })
	if calls != 1 || !errors.Is(err, context.Canceled) {
		t.Fatalf("calls=%d err=%v", calls, err)
	}
}
