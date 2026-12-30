package service_test

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
)

type exposureLog struct {
	recorded bool
	err      error
	steps    []string
}

func (l *exposureLog) RecordExposures(_ context.Context, workspaceID, userID, targetType, targetID string, _ []string) (bool, error) {
	l.steps = append(l.steps, "store "+workspaceID+" "+userID+" "+targetType+" "+targetID)
	return l.recorded, l.err
}

func (l *exposureLog) InvalidateReadCounts(workspaceID, targetType, targetID string) {
	l.steps = append(l.steps, "signal "+workspaceID+" "+targetType+" "+targetID)
}

// Issue #1364, E6: only a committed new exposure signals, after the store has
// answered, and without naming the reader.
func TestExposureRecorder_SignalsOnlyCommittedNewExposures(t *testing.T) {
	stored, signal := "store ws-1 user-1 dm dm-1", "signal ws-1 dm dm-1"
	for _, tc := range []struct {
		name string
		log  exposureLog
		want []string
	}{
		{"new", exposureLog{recorded: true}, []string{stored, signal}},
		{"duplicate or nothing eligible", exposureLog{}, []string{stored}},
		{"write failed", exposureLog{err: errors.New("rolled back")}, []string{stored}},
		{"no access", exposureLog{err: domain.ErrNotFound}, []string{stored}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			log := tc.log
			err := service.NewExposureRecorder(&log, &log).Record(t.Context(), "ws-1", "user-1", "dm", "dm-1", []string{"m-1"})
			if !errors.Is(err, tc.log.err) || !reflect.DeepEqual(log.steps, tc.want) {
				t.Fatalf("err = %v, steps = %v; want %v, %v", err, log.steps, tc.log.err, tc.want)
			}
		})
	}
}
