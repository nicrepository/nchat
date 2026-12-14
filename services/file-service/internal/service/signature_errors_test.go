package service

import (
	"context"
	"errors"
	"testing"

	"github.com/nicrepository/nchat/services/file-service/internal/scanner"
)

func TestGuardianBodyTimeoutKeepsItsOperationalCategory(t *testing.T) {
	for cause, want := range map[error]string{
		context.DeadlineExceeded: scanErrorTimeout,
		context.Canceled:         scanErrorCanceled,
	} {
		// A bounded response read can have both a protocol wrapper and a context cause.
		if got := scanErrorKind(errors.Join(scanner.ErrProtocol, cause)); got != want {
			t.Fatalf("category=%s want=%s", got, want)
		}
	}
}

func TestGuardianNeverReachedHasItsOwnCategory(t *testing.T) {
	unreached := errors.Join(scanner.ErrNotReached, scanner.ErrGuardianUnavailable)
	if got := scanErrorKind(unreached); got != scanErrorClamdUnreached {
		t.Fatalf("never reached category=%s", got)
	}
	if got := scanErrorKind(scanner.ErrGuardianUnavailable); got != scanErrorClamdUnavailable {
		t.Fatalf("reached but unavailable category=%s", got)
	}
	// A cancelled or expired dial keeps the context's category, as before.
	if got := scanErrorKind(errors.Join(unreached, context.Canceled)); got != scanErrorCanceled {
		t.Fatalf("cancelled dial category=%s", got)
	}
}
