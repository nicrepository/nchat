package service_test

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"github.com/nicrepository/nchat/libs/go/platform/readreceiptpolicy"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
)

type exposureLog struct {
	recorded bool
	err      error
	steps    []string
}

func (l *exposureLog) RecordExposures(_ context.Context, workspaceID, userID, sessionID, targetType, targetID, accessContext string, _ []string) (bool, error) {
	l.steps = append(l.steps, "store "+workspaceID+" "+userID+" "+sessionID+" "+targetType+" "+targetID+" "+accessContext)
	return l.recorded, l.err
}

func (l *exposureLog) InvalidateReadCounts(workspaceID, targetType, targetID string) {
	l.steps = append(l.steps, "signal "+workspaceID+" "+targetType+" "+targetID)
}

// Issue #1364, E6: only a committed new exposure signals, after the store has
// answered, and without naming the reader.
func TestExposureRecorder_SignalsOnlyCommittedNewExposures(t *testing.T) {
	stored, signal := "store ws-1 user-1 session-1 dm dm-1 context-1", "signal ws-1 dm dm-1"
	for _, tc := range []struct {
		name string
		log  exposureLog
		want []string
	}{
		{"new", exposureLog{recorded: true}, []string{stored, signal}},
		{"duplicate or nothing eligible", exposureLog{}, []string{stored}},
		{"write failed", exposureLog{err: errors.New("rolled back")}, []string{stored}},
		{"no access", exposureLog{err: domain.ErrNotFound}, []string{stored}},
		{"context no longer current", exposureLog{err: domain.ErrExposureContextStale}, []string{stored}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			log := tc.log
			recorded, err := service.NewExposureRecorder(&log, &log).Record(t.Context(), "ws-1", "user-1", "session-1", "dm", "dm-1", "context-1", []string{"m-1"})
			if recorded != tc.log.recorded || !errors.Is(err, tc.log.err) || !reflect.DeepEqual(log.steps, tc.want) {
				t.Fatalf("err = %v, steps = %v; want %v, %v", err, log.steps, tc.log.err, tc.want)
			}
		})
	}
}

type receiptPolicies struct {
	policies map[string]readreceiptpolicy.Policy
	exposed  []domain.ExposedConversation
	err      error
	asked    int
}

func (s *receiptPolicies) ReceiptPolicies(context.Context) (map[string]readreceiptpolicy.Policy, error) {
	return s.policies, s.err
}

func (s *receiptPolicies) ExposedConversations(context.Context, string) ([]domain.ExposedConversation, error) {
	s.asked++
	return s.exposed, s.err
}

// Issue #1226: an effective change signals the conversations it is about, once,
// and never a reader. Only conversations that hold exposures are considered.
func TestReceiptPolicyWatcher_SignalsWhatAChangeAffects(t *testing.T) {
	const direct, group, channel = "signal ws-1 dm d-1", "signal ws-1 dm g-1", "signal ws-1 channel c-1"
	policy := func(mode readreceiptpolicy.Mode, names bool) readreceiptpolicy.Policy {
		return readreceiptpolicy.Policy{Mode: mode, ReaderNames: names}
	}
	for _, tc := range []struct {
		name        string
		before, now readreceiptpolicy.Policy
		want        []string
	}{
		{"nothing changed", policy(readreceiptpolicy.Direct, true), policy(readreceiptpolicy.Direct, true), nil},
		{"turned off", policy(readreceiptpolicy.DirectGroupsAndChannels, false), policy(readreceiptpolicy.Disabled, false), []string{direct, group, channel}},
		{"narrowed", policy(readreceiptpolicy.DirectGroupsAndChannels, false), policy(readreceiptpolicy.DirectAndGroups, false), []string{channel}},
		{"widened", policy(readreceiptpolicy.Direct, false), policy(readreceiptpolicy.DirectAndGroups, false), []string{group}},
		{"names", policy(readreceiptpolicy.DirectAndGroups, false), policy(readreceiptpolicy.DirectAndGroups, true), []string{group}},
		{"names nobody can list", policy(readreceiptpolicy.Direct, false), policy(readreceiptpolicy.Direct, true), nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var log exposureLog
			store := &receiptPolicies{policies: map[string]readreceiptpolicy.Policy{"ws-1": tc.before}, exposed: []domain.ExposedConversation{
				{TargetType: "dm", TargetID: "d-1", Type: "direct"}, {TargetType: "dm", TargetID: "g-1", Type: "group"}, {TargetType: "channel", TargetID: "c-1", Type: "channel"}}}
			watcher := service.NewReceiptPolicyWatcher(store, &log)
			check := func() {
				t.Helper()
				if err := watcher.Check(t.Context()); err != nil {
					t.Fatal(err)
				}
			}
			check()
			if store.asked != 0 || log.steps != nil {
				t.Fatalf("the first look signalled %v", log.steps)
			}
			store.policies = map[string]readreceiptpolicy.Policy{"ws-1": tc.now, "ws-new": tc.now}
			store.err = errors.New("connection lost")
			if err := watcher.Check(t.Context()); !errors.Is(err, store.err) {
				t.Fatalf("err = %v", err)
			}
			store.err = nil
			check()
			check()
			if !reflect.DeepEqual(log.steps, tc.want) {
				t.Fatalf("steps = %v, want %v", log.steps, tc.want)
			}
		})
	}
}

// A change is not forgotten because its conversations could not be listed.
func TestReceiptPolicyWatcher_RepeatsAfterAFailedListing(t *testing.T) {
	var log exposureLog
	store := &failingListing{receiptPolicies: receiptPolicies{policies: map[string]readreceiptpolicy.Policy{"ws-1": {Mode: readreceiptpolicy.Direct}},
		exposed: []domain.ExposedConversation{{TargetType: "dm", TargetID: "d-1", Type: "direct"}}}}
	watcher := service.NewReceiptPolicyWatcher(store, &log)
	if err := watcher.Check(t.Context()); err != nil {
		t.Fatal(err)
	}
	store.policies = map[string]readreceiptpolicy.Policy{"ws-1": {Mode: readreceiptpolicy.Disabled}}
	if err := watcher.Check(t.Context()); err == nil || log.steps != nil {
		t.Fatalf("err = %v, steps = %v", err, log.steps)
	}
	if err := watcher.Check(t.Context()); err != nil || len(log.steps) != 1 {
		t.Fatalf("err = %v, steps = %v", err, log.steps)
	}
}

type failingListing struct {
	receiptPolicies
	failed bool
}

func (s *failingListing) ExposedConversations(ctx context.Context, workspaceID string) ([]domain.ExposedConversation, error) {
	if !s.failed {
		s.failed = true
		return nil, errors.New("connection lost")
	}
	return s.receiptPolicies.ExposedConversations(ctx, workspaceID)
}

type contextSource []string

func (s *contextSource) ExposureContexts(_ context.Context, workspaceID, userID, sessionID string) (map[string]string, error) {
	*s = append(*s, workspaceID+" "+userID+" "+sessionID)
	return map[string]string{"dm\x00d-1": "digest"}, nil
}

// Without the capability there is no source, so there is nothing to ask.
func TestSidebarService_ExposureContextsNeedTheCapability(t *testing.T) {
	sidebar := service.NewSidebarService(nil, nil, nil, nil)
	if got, err := sidebar.ExposureContexts(t.Context(), "ws-1", "user-1", "session-1"); got != nil || err != nil {
		t.Fatalf("closed: %v (%v)", got, err)
	}
	var source contextSource
	got, err := sidebar.WithExposureContexts(&source).ExposureContexts(t.Context(), "ws-1", "user-1", "session-1")
	if err != nil || got["dm\x00d-1"] != "digest" || !reflect.DeepEqual([]string(source), []string{"ws-1 user-1 session-1"}) {
		t.Fatalf("open: %v (%v), asked %v", got, err, source)
	}
}
