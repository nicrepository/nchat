package service

import "context"

// ExposureStore commits individual message exposures (issue #1364) and says
// whether any of them was new.
type ExposureStore interface {
	RecordExposures(ctx context.Context, workspaceID, userID, targetType, targetID string, messageIDs []string) (bool, error)
}

// ReadCountsInvalidator tells a conversation, without saying who read, that its
// read counts may have changed (issue #1222). Inactive by default.
type ReadCountsInvalidator interface {
	InvalidateReadCounts(workspaceID, targetType, targetID string)
}

// ExposureRecorder is the one source of read counts invalidation: exposures that
// were committed and are new. The cumulative cursor is not one, because it moves
// without anything being shown and stays put when an older message is.
//
// Nothing builds one yet: the store still lacks the policy and access context
// checks of #1226, and the endpoint (E3) depends on them. Removing a deleted
// account and changing the policy will invalidate too, from #1226.
type ExposureRecorder struct {
	store  ExposureStore
	counts ReadCountsInvalidator
}

func NewExposureRecorder(store ExposureStore, counts ReadCountsInvalidator) *ExposureRecorder {
	return &ExposureRecorder{store: store, counts: counts}
}

// Record stores the exposures and, only after a commit that added any, signals
// the conversation. workspaceID and userID come from the session.
func (r *ExposureRecorder) Record(ctx context.Context, workspaceID, userID, targetType, targetID string, messageIDs []string) error {
	recorded, err := r.store.RecordExposures(ctx, workspaceID, userID, targetType, targetID, messageIDs)
	if err != nil {
		return err
	}
	if recorded {
		r.counts.InvalidateReadCounts(workspaceID, targetType, targetID)
	}
	return nil
}
