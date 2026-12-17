package service

import (
	"context"
	"errors"
	"log/slog"
	"strings"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

var (
	// ErrWebhookRateLimited reports an incoming delivery refused by rate limits.
	ErrWebhookRateLimited = errors.New("webhook rate limit exceeded")
)

// IncomingWebhookRateLimiter checks whether a key may perform an action.
type IncomingWebhookRateLimiter interface {
	AllowActionWithLimit(ctx context.Context, key, action string, maxActions, windowSeconds int) (bool, error)
}

const (
	incomingWorkspaceRateLimit      = 300
	incomingWorkspaceRateWindowSecs = 60
)

// IncomingWebhookInput is an authenticated delivery request to an incoming
// webhook endpoint.
type IncomingWebhookInput struct {
	WebhookID       string
	PresentedSecret string
	SchemaVersion   string
	Text            string
	ExternalID      string
	Metadata        map[string]string
	Attachments     []domain.WebhookAttachment
}

// IncomingWebhookOutput reports the persisted message and whether it was an
// idempotent replay of an earlier delivery.
type IncomingWebhookOutput struct {
	Message  domain.Message
	Replayed bool
}

// WebhookIncomingService validates incoming webhook deliveries, persists
// integration messages, and emits realtime events after commit.
type WebhookIncomingService struct {
	store     storage.WebhookStore
	publisher MessageEventPublisher
	limiter   IncomingWebhookRateLimiter
	metrics   WebhookMetricsObserver
	logger    *slog.Logger
}

// NewWebhookIncomingService builds a WebhookIncomingService.
func NewWebhookIncomingService(
	store storage.WebhookStore,
	publisher MessageEventPublisher,
	metrics WebhookMetricsObserver,
	logger *slog.Logger,
) *WebhookIncomingService {
	return &WebhookIncomingService{
		store:     store,
		publisher: publisher,
		metrics:   metrics,
		logger:    logger,
	}
}

// WithRateLimiter attaches the shared per-workspace rate limiter.
func (s *WebhookIncomingService) WithRateLimiter(limiter IncomingWebhookRateLimiter) *WebhookIncomingService {
	s.limiter = limiter
	return s
}

// Deliver authenticates the incoming webhook, creates (or replays) the message,
// and broadcasts it to subscribers of the target conversation.
func (s *WebhookIncomingService) Deliver(ctx context.Context, input IncomingWebhookInput) (IncomingWebhookOutput, error) {
	rec, err := s.store.GetIncomingRecord(ctx, strings.TrimSpace(input.WebhookID))
	if err != nil {
		s.reject("not_found")
		return IncomingWebhookOutput{}, err
	}
	if !WebhookSecretMatches(input.PresentedSecret, rec.CredentialHash) {
		s.reject("invalid_secret")
		return IncomingWebhookOutput{}, ErrWebhookUnauthorized
	}
	if !rec.Webhook.Delivering() {
		s.reject("inactive")
		return IncomingWebhookOutput{}, ErrWebhookInactive
	}
	if err := s.checkWorkspaceIncomingRateLimit(ctx, rec.Webhook.Target.WorkspaceID); err != nil {
		return IncomingWebhookOutput{}, err
	}
	cleaned, err := domain.NormalizeWebhookIncomingV1(
		input.SchemaVersion, input.Text, input.ExternalID, input.Metadata, input.Attachments,
	)
	if err != nil {
		s.reject("invalid_payload")
		return IncomingWebhookOutput{}, err
	}
	bodyText, validatedMentions, hasAll, err := s.resolveMentions(ctx, rec.Webhook, cleaned.Text)
	if err != nil {
		s.reject("storage_error")
		return IncomingWebhookOutput{}, err
	}
	res, err := s.store.CreateIncomingMessage(ctx, storage.CreateIncomingMessageInput{
		WebhookID:            rec.Webhook.ID,
		WorkspaceID:          rec.Webhook.Target.WorkspaceID,
		ChannelID:            rec.Webhook.Target.ChannelID,
		DMConversationID:     rec.Webhook.Target.DMConversationID,
		IntegrationName:      rec.Webhook.Name,
		IntegrationAvatarURL: rec.Webhook.AvatarURL,
		BodyText:             bodyText,
		ExternalID:           cleaned.ExternalID,
		Metadata:             cleaned.Metadata,
		Attachments:          cleaned.Attachments,
		Mentions:             validatedMentions,
		MentionAll:           hasAll,
	})
	if err != nil {
		s.reject("storage_error")
		return IncomingWebhookOutput{}, err
	}
	if s.metrics != nil {
		s.metrics.IncomingAccepted()
	}
	if !res.Replayed {
		s.publishCreated(ctx, rec.Webhook.Target, res.Message)
	}
	return IncomingWebhookOutput{Message: res.Message, Replayed: res.Replayed}, nil
}

func (s *WebhookIncomingService) resolveMentions(
	ctx context.Context, webhook domain.ConversationWebhook, text string,
) (string, []domain.WebhookMention, bool, error) {
	if !domain.HasWebhookMentionSyntax(text) {
		return text, nil, false, nil
	}
	candidateIDs := domain.ExtractCandidateWebhookMentionUserIDs(text)
	members, allowAllEligible, err := s.store.ResolveIncomingMentionMembers(ctx, webhook.Target, candidateIDs)
	if err != nil {
		return "", nil, false, err
	}
	allowAll := webhook.AllowMassMentions && allowAllEligible
	rewritten, validated, hasAll := domain.ResolveWebhookMentions(
		text, members, allowAll, domain.MaxWebhookMentionsPerMessage,
	)
	return rewritten, validated, hasAll, nil
}

func (s *WebhookIncomingService) checkWorkspaceIncomingRateLimit(ctx context.Context, workspaceID string) error {
	if s.limiter == nil {
		return nil
	}
	allowed, rlErr := s.limiter.AllowActionWithLimit(
		ctx, workspaceID, "webhook_incoming_workspace",
		incomingWorkspaceRateLimit, incomingWorkspaceRateWindowSecs,
	)
	if rlErr == nil && !allowed {
		if s.metrics != nil {
			s.metrics.IncomingRateLimited("workspace")
		}
		return ErrWebhookRateLimited
	}
	return nil
}

func (s *WebhookIncomingService) publishCreated(ctx context.Context, target domain.WebhookTarget, msg domain.Message) {
	if s.publisher == nil {
		return
	}
	s.publisher.PublishMessageCreated(ctx, target.WorkspaceID, target.Type(), target.ID(), msg)
}

func (s *WebhookIncomingService) reject(reason string) {
	if s.metrics != nil {
		s.metrics.IncomingRejected(reason)
	}
	if s.logger != nil {
		s.logger.Debug("incoming webhook rejected", "reason", reason)
	}
}
