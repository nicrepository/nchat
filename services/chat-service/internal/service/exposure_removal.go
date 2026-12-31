package service

import (
	"context"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

// ExposureRemovalStore removes a deleted account's exposures in committed batches.
type ExposureRemovalStore interface {
	RemoveDeletedAccountExposures(ctx context.Context, userID string) ([]domain.ExposedConversation, error)
	HasExposures(ctx context.Context, userID string) (bool, error)
}

// ExposureRemover removes everything a permanently deleted account was shown
// (issue #1226, decision T-5). It deletes no account: the flow that does, which
// does not exist yet, calls it after closing the account's access. The contract
// is docs/architecture/chat-read-exposure-1364.md, §8.3. No route reaches it.
type ExposureRemover struct {
	store  ExposureRemovalStore
	counts ReadCountsInvalidator
}

func NewExposureRemover(store ExposureRemovalStore, counts ReadCountsInvalidator) *ExposureRemover {
	return &ExposureRemover{store: store, counts: counts}
}

// Remove deletes in batches, signals after each commit the conversations that lost
// receipts, without saying whose, and returns nil only once none is left.
//
// After any error it is called again: what was removed stays removed, and it goes
// on from there. A batch whose answer was lost is not signalled again, because
// the signal is a hint and never the source of a count.
func (r *ExposureRemover) Remove(ctx context.Context, userID string) error {
	for {
		affected, err := r.store.RemoveDeletedAccountExposures(ctx, userID)
		if err != nil {
			return err
		}
		if len(affected) == 0 {
			break
		}
		for _, c := range affected {
			r.counts.InvalidateReadCounts(c.WorkspaceID, c.TargetType, c.TargetID)
		}
	}
	left, err := r.store.HasExposures(ctx, userID)
	if err != nil {
		return err
	}
	if left {
		return domain.ErrExposureRemovalIncomplete
	}
	return nil
}
