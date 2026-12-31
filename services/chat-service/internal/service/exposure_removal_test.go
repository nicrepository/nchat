package service_test

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
)

type removalLog struct {
	exposureLog
	batches          [][]domain.ExposedConversation
	failAt           int
	left             bool
	removeErr, asked error
}

func (l *removalLog) RemoveDeletedAccountExposures(context.Context, string) ([]domain.ExposedConversation, error) {
	l.steps = append(l.steps, "remove")
	if l.failAt--; l.failAt == 0 {
		return nil, l.removeErr
	}
	if len(l.batches) == 0 {
		return nil, nil
	}
	batch := l.batches[0]
	l.batches = l.batches[1:]
	return batch, nil
}

func (l *removalLog) HasExposures(context.Context, string) (bool, error) {
	l.steps = append(l.steps, "confirm")
	return l.left, l.asked
}

// Issue #1226, P4: each committed batch signals its conversations, without naming
// the reader, and only a confirmed absence is success.
func TestExposureRemover_SignalsEachCommittedBatchAndConfirms(t *testing.T) {
	failure := errors.New("connection lost")
	first := []domain.ExposedConversation{{WorkspaceID: "ws-1", TargetType: "dm", TargetID: "d-1"}, {WorkspaceID: "ws-2", TargetType: "channel", TargetID: "c-1"}}
	second := first[:1]
	const dm, channel = "signal ws-1 dm d-1", "signal ws-2 channel c-1"
	for _, tc := range []struct {
		name string
		log  removalLog
		err  error
		want []string
	}{
		{"nothing to remove", removalLog{}, nil, []string{"remove", "confirm"}},
		{"two batches", removalLog{batches: [][]domain.ExposedConversation{first, second}}, nil, []string{"remove", dm, channel, "remove", dm, "remove", "confirm"}},
		{"refused", removalLog{failAt: 1, removeErr: domain.ErrAccountNotDeleted}, domain.ErrAccountNotDeleted, []string{"remove"}},
		{"failed half way", removalLog{batches: [][]domain.ExposedConversation{first}, failAt: 2, removeErr: failure}, failure, []string{"remove", dm, channel, "remove"}},
		{"something is left", removalLog{left: true}, domain.ErrExposureRemovalIncomplete, []string{"remove", "confirm"}},
		{"not confirmed", removalLog{asked: failure}, failure, []string{"remove", "confirm"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			log := tc.log
			err := service.NewExposureRemover(&log, &log).Remove(t.Context(), "user-1")
			if !errors.Is(err, tc.err) || !slices.Equal(log.steps, tc.want) {
				t.Fatalf("err = %v, steps = %v; want %v, %v", err, log.steps, tc.err, tc.want)
			}
		})
	}
}
