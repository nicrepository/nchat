package service

import (
	"context"

	"github.com/nicrepository/nchat/libs/go/platform/readreceiptpolicy"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

// ExposureStore commits individual message exposures (issue #1364) and says
// whether any of them was new.
type ExposureStore interface {
	RecordExposures(ctx context.Context, workspaceID, userID, sessionID, targetType, targetID, accessContext string, messageIDs []string) (bool, error)
}

// ReadCountsInvalidator tells a conversation, without saying who read, that its
// read counts may have changed (issue #1222). Inactive by default.
type ReadCountsInvalidator interface {
	InvalidateReadCounts(workspaceID, targetType, targetID string)
}

// ExposureRecorder invalidates read counts for exposures that were committed and
// are new. The cumulative cursor is not one, because it moves
// without anything being shown and stays put when an older message is.
//
// POST …/exposures is its caller, only while the capability is open. A change of
// policy is another source, ReceiptPolicyWatcher, and removing a deleted account
// a third, ExposureRemover.
type ExposureRecorder struct {
	store  ExposureStore
	counts ReadCountsInvalidator
}

func NewExposureRecorder(store ExposureStore, counts ReadCountsInvalidator) *ExposureRecorder {
	return &ExposureRecorder{store: store, counts: counts}
}

// Record stores the exposures and, only after a commit that added any, signals
// the conversation. workspaceID, userID and sessionID come from the session;
// accessContext is the one the sidebar issued, as the client sent it back. It
// says whether anything was new, for the metrics and never for the reader.
func (r *ExposureRecorder) Record(ctx context.Context, workspaceID, userID, sessionID, targetType, targetID, accessContext string, messageIDs []string) (bool, error) {
	recorded, err := r.store.RecordExposures(ctx, workspaceID, userID, sessionID, targetType, targetID, accessContext, messageIDs)
	if err == nil && recorded {
		r.counts.InvalidateReadCounts(workspaceID, targetType, targetID)
	}
	return recorded, err
}

// ReceiptPolicyStore reads what ReceiptPolicyWatcher compares and signals.
type ReceiptPolicyStore interface {
	ReceiptPolicies(ctx context.Context) (map[string]readreceiptpolicy.Policy, error)
	ExposedConversations(ctx context.Context, workspaceID string) ([]domain.ExposedConversation, error)
}

// ReceiptPolicyWatcher invalidates read counts when a workspace's policy changes
// what may be shown (issue #1226). admin-service writes the policy, so this
// compares what is stored with what it saw last instead of hearing about it.
//
// Nothing builds one yet: whoever opens read_counts.invalidated runs Check on a
// ticker, from one goroutine.
type ReceiptPolicyWatcher struct {
	store  ReceiptPolicyStore
	counts ReadCountsInvalidator
	last   map[string]readreceiptpolicy.Policy
}

func NewReceiptPolicyWatcher(store ReceiptPolicyStore, counts ReadCountsInvalidator) *ReceiptPolicyWatcher {
	return &ReceiptPolicyWatcher{store: store, counts: counts}
}

// Check signals the conversations with exposures whose type a change since the
// last Check opened, closed, or allowed or stopped listing readers in. The first
// one only takes note. After an error nothing is forgotten: the next one repeats
// the comparison, and a repeated signal is harmless.
func (w *ReceiptPolicyWatcher) Check(ctx context.Context) error {
	policies, err := w.store.ReceiptPolicies(ctx)
	if err != nil {
		return err
	}
	for workspaceID, now := range policies {
		before, known := w.last[workspaceID]
		if !known || before == now {
			continue
		}
		conversations, err := w.store.ExposedConversations(ctx, workspaceID)
		if err != nil {
			return err
		}
		for _, c := range conversations {
			if before.Mode.Allows(c.Type) != now.Mode.Allows(c.Type) || before.AllowsReaderNames(c.Type) != now.AllowsReaderNames(c.Type) {
				w.counts.InvalidateReadCounts(workspaceID, c.TargetType, c.TargetID)
			}
		}
	}
	w.last = policies
	return nil
}
