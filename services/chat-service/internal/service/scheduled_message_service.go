package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

const (
	// MaxPendingScheduledMessages caps what one person keeps waiting (issue #1367).
	MaxPendingScheduledMessages = 100
	// MaxScheduleAhead is the farthest a message can be scheduled.
	MaxScheduleAhead = 180 * 24 * time.Hour
	// scheduleClockSkew accepts a send_at slightly in the past: the client
	// picked a time a moment ago, and its clock is not ours. It is sent at once.
	scheduleClockSkew = time.Minute

	scheduledLease = 2 * time.Minute
	// scheduledSendTimeout bounds one send well inside its lease, so a send
	// still running when the lease ends (and the row is the author's again) is
	// one that has been abandoned.
	scheduledSendTimeout  = time.Minute
	scheduledPollInterval = 5 * time.Second
	scheduledBatchSize    = 20
	// scheduledMaxAttempts: after this many transient failures (a link check
	// that stays unavailable, the send budget, the database) the row is failed
	// as unavailable instead of being retried forever.
	scheduledMaxAttempts = 8
)

var (
	// errScheduledThrottled is the anti-spam budget saying "not now": transient.
	errScheduledThrottled = errors.New("scheduled send throttled")
	// errScheduledClaimLost: the claim ended before the send started (lease ran
	// out, the author edited or cancelled it). Nothing is sent or settled.
	errScheduledClaimLost = errors.New("scheduled claim lost")
	// errScheduledSenderInactive: the author's account is suspended or deleted.
	errScheduledSenderInactive = fmt.Errorf("%w: sender inactive", domain.ErrForbidden)
)

// ScheduledSender is the ordinary send path the scheduled messages go through.
type ScheduledSender interface {
	CreateChannelMessage(ctx context.Context, input CreateChannelMessageInput) (domain.Message, error)
	CreateDMMessage(ctx context.Context, input CreateDMMessageInput) (domain.Message, error)
	CheckSendTarget(ctx context.Context, workspaceID, targetType, targetID, senderID string) error
}

// SendAllower is the RF-19 anti-spam budget (AntiSpamGuard.Allow): a send the
// dispatcher makes on someone's behalf counts against their budget like any
// other, so scheduling is not a way around it.
type SendAllower func(ctx context.Context, userID, workspaceID string) (bool, error)

type ScheduledMessageService struct {
	store  storage.ScheduledMessageStore
	sender ScheduledSender
	allow  SendAllower
	logger *slog.Logger
	now    func() time.Time
}

func NewScheduledMessageService(
	store storage.ScheduledMessageStore, sender ScheduledSender, allow SendAllower, logger *slog.Logger,
) *ScheduledMessageService {
	return &ScheduledMessageService{
		store: store, sender: sender, allow: allow, logger: logger,
		now: func() time.Time { return time.Now().UTC() },
	}
}

type ScheduleMessageInput struct {
	WorkspaceID string
	SenderID    string
	TargetType  string
	TargetID    string
	BodyText    string
	BodyFormat  domain.MessageBodyFormat
	Priority    domain.MessagePriority
	SendAt      time.Time
}

type UpdateScheduledMessageInput struct {
	ID         string
	SenderID   string
	BodyText   string
	BodyFormat domain.MessageBodyFormat
	Priority   domain.MessagePriority
	SendAt     time.Time
}

type scheduledContent struct {
	body     string
	format   domain.MessageBodyFormat
	priority domain.MessagePriority
	sendAt   time.Time
}

// validateContent applies the send's own rules to the text (length, format,
// priority) and bounds the time.
func (s *ScheduledMessageService) validateContent(
	workspaceID, senderID, targetID, body string, format domain.MessageBodyFormat,
	priority domain.MessagePriority, sendAt time.Time,
) (scheduledContent, error) {
	request, err := normalizeCreateRequest(createRequestInput{
		WorkspaceID: workspaceID, TargetID: targetID, TargetField: "target_id", SenderID: senderID,
		BodyText: body, BodyFormat: format, Priority: priority,
	}, 0)
	if err != nil {
		return scheduledContent{}, err
	}
	now := s.now()
	if sendAt.IsZero() || sendAt.Before(now.Add(-scheduleClockSkew)) || sendAt.After(now.Add(MaxScheduleAhead)) {
		return scheduledContent{}, fmt.Errorf("%w: send_at out of range", domain.ErrInvalidInput)
	}
	return scheduledContent{
		body: request.Body, format: request.BodyFormat, priority: request.Priority, sendAt: sendAt.UTC(),
	}, nil
}

func (s *ScheduledMessageService) Schedule(ctx context.Context, in ScheduleMessageInput) (domain.ScheduledMessage, error) {
	if in.TargetType != domain.ScheduledTargetChannel && in.TargetType != domain.ScheduledTargetDM {
		return domain.ScheduledMessage{}, fmt.Errorf("%w: unknown target type", domain.ErrInvalidInput)
	}
	content, err := s.validateContent(in.WorkspaceID, in.SenderID, in.TargetID,
		in.BodyText, in.BodyFormat, in.Priority, in.SendAt)
	if err != nil {
		return domain.ScheduledMessage{}, err
	}
	if err := s.sender.CheckSendTarget(ctx, in.WorkspaceID, in.TargetType, in.TargetID, in.SenderID); err != nil {
		return domain.ScheduledMessage{}, err
	}
	return s.store.CreateScheduled(ctx, storage.CreateScheduledInput{
		WorkspaceID: in.WorkspaceID, SenderID: in.SenderID, TargetType: in.TargetType, TargetID: in.TargetID,
		BodyText: content.body, BodyFormat: content.format, Priority: content.priority, SendAt: content.sendAt,
		MaxPending: MaxPendingScheduledMessages,
	})
}

func (s *ScheduledMessageService) List(
	ctx context.Context, workspaceID, senderID, targetType, targetID string,
) ([]domain.ScheduledMessage, error) {
	return s.store.ListScheduled(ctx, workspaceID, senderID, targetType, targetID)
}

func (s *ScheduledMessageService) Update(ctx context.Context, in UpdateScheduledMessageInput) (domain.ScheduledMessage, error) {
	current, err := s.store.GetScheduled(ctx, in.ID, in.SenderID)
	if err != nil {
		return domain.ScheduledMessage{}, err
	}
	content, err := s.validateContent(current.WorkspaceID, in.SenderID, current.TargetID,
		in.BodyText, in.BodyFormat, in.Priority, in.SendAt)
	if err != nil {
		return domain.ScheduledMessage{}, err
	}
	return s.store.UpdateScheduled(ctx, storage.UpdateScheduledInput{
		ID: in.ID, SenderID: in.SenderID, BodyText: content.body, BodyFormat: content.format,
		Priority: content.priority, SendAt: content.sendAt,
	})
}

func (s *ScheduledMessageService) Cancel(ctx context.Context, id, senderID string) error {
	return s.store.DeleteScheduled(ctx, id, senderID)
}

// SendNow delivers one of the author's rows immediately. The HTTP route has
// already spent the author's send budget, so the dispatcher's is not spent again.
func (s *ScheduledMessageService) SendNow(ctx context.Context, id, senderID string) (domain.Message, error) {
	row, err := s.store.ClaimScheduledNow(ctx, id, senderID, scheduledLease)
	if err != nil {
		return domain.Message{}, err
	}
	return s.deliver(ctx, row, false)
}

// Run is the dispatcher: every replica runs one, and the claim decides who
// sends what.
func (s *ScheduledMessageService) Run(ctx context.Context) {
	ticker := time.NewTicker(scheduledPollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.DispatchDue(ctx)
		}
	}
}

// DispatchDue sends what is due now, batch after batch while batches come back
// full, so a burst (everyone's "amanhã às 09:00") drains in one tick instead of
// one batch every poll. Sequential within a batch: each send already fans out.
func (s *ScheduledMessageService) DispatchDue(ctx context.Context) {
	for ctx.Err() == nil {
		rows, err := s.store.ClaimDueScheduled(ctx, scheduledBatchSize, scheduledLease)
		if err != nil {
			s.warn(ctx, "claim scheduled messages failed", err)
			return
		}
		for _, row := range rows {
			if ctx.Err() != nil {
				return
			}
			if _, err := s.deliver(ctx, row, true); err != nil && !isPermanentScheduledError(err) {
				s.warn(ctx, "scheduled message send deferred", err)
			}
		}
		if len(rows) < scheduledBatchSize {
			return
		}
	}
}

// deliver sends a claimed row through the ordinary path. A delivered row is
// deleted; one that can never be delivered is failed with a reason; anything
// else keeps its lease and is claimed again when the lease runs out. The
// idempotency key makes that retry return the message a crash left behind.
func (s *ScheduledMessageService) deliver(ctx context.Context, row domain.ScheduledMessage, spendBudget bool) (domain.Message, error) {
	// Renewed right before the send, not only at claim: in a batch, a later
	// row's claim may be minutes old by the time its turn comes.
	if live, err := s.store.RenewScheduled(ctx, row.ID, row.ClaimID, scheduledLease); err != nil || !live {
		return domain.Message{}, errors.Join(errScheduledClaimLost, err)
	}
	sendCtx, cancel := context.WithTimeout(ctx, scheduledSendTimeout)
	defer cancel()
	msg, err := s.send(sendCtx, row, spendBudget)
	if err == nil {
		return msg, s.store.CompleteScheduled(ctx, row.ID, row.ClaimID)
	}
	reason := scheduledFailureReason(err)
	if reason == "" && row.Attempts >= scheduledMaxAttempts {
		reason = domain.ScheduledFailureUnavailable
	}
	if reason != "" {
		if failErr := s.store.FailScheduled(ctx, row.ID, row.ClaimID, reason); failErr != nil {
			return domain.Message{}, errors.Join(err, failErr)
		}
	}
	return domain.Message{}, err
}

func (s *ScheduledMessageService) send(ctx context.Context, row domain.ScheduledMessage, spendBudget bool) (domain.Message, error) {
	active, err := s.store.SenderActive(ctx, row.SenderID)
	if err != nil {
		return domain.Message{}, err
	}
	if !active {
		return domain.Message{}, errScheduledSenderInactive
	}
	if spendBudget && s.allow != nil {
		allowed, err := s.allow(ctx, row.SenderID, row.WorkspaceID)
		if err != nil {
			return domain.Message{}, err
		}
		if !allowed {
			return domain.Message{}, errScheduledThrottled
		}
	}
	key := "scheduled:" + row.ID
	if row.TargetType == domain.ScheduledTargetChannel {
		return s.sender.CreateChannelMessage(ctx, CreateChannelMessageInput{
			WorkspaceID: row.WorkspaceID, ChannelID: row.TargetID, SenderID: row.SenderID,
			BodyText: row.BodyText, BodyFormat: row.BodyFormat, Priority: row.Priority, IdempotencyKey: key,
		})
	}
	return s.sender.CreateDMMessage(ctx, CreateDMMessageInput{
		WorkspaceID: row.WorkspaceID, ConversationID: row.TargetID, SenderID: row.SenderID,
		BodyText: row.BodyText, BodyFormat: row.BodyFormat, Priority: row.Priority, IdempotencyKey: key,
	})
}

// scheduledFailureReason names a send error that retrying cannot fix, or ""
// for one that may pass later.
func scheduledFailureReason(err error) string {
	switch {
	case errors.Is(err, domain.ErrNotFound), errors.Is(err, domain.ErrForbidden),
		errors.Is(err, domain.ErrMemberInactive), errors.Is(err, domain.ErrInvalidMessageTarget):
		return domain.ScheduledFailureNoAccess
	case errors.Is(err, domain.ErrMaliciousURL):
		return domain.ScheduledFailureBlockedLink
	case errors.Is(err, domain.ErrInvalidInput), errors.Is(err, domain.ErrConflict),
		errors.Is(err, domain.ErrInvalidMessageReference):
		return domain.ScheduledFailureInvalid
	}
	return ""
}

func isPermanentScheduledError(err error) bool { return scheduledFailureReason(err) != "" }

func (s *ScheduledMessageService) warn(ctx context.Context, msg string, err error) {
	if ctx.Err() == nil && s.logger != nil {
		s.logger.WarnContext(ctx, msg, "error", strings.TrimSpace(err.Error()))
	}
}
