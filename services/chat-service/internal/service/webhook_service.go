package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

var (
	// ErrWebhookUnauthorized reports a missing or invalid incoming webhook token.
	ErrWebhookUnauthorized = errors.New("webhook credential is invalid")
	// ErrWebhookInactive reports a delivery to a disabled or unconsented webhook.
	ErrWebhookInactive = errors.New("webhook is inactive")
)

// WebhookMetricsObserver records operational webhook counters without coupling
// the service layer to Prometheus.
type WebhookMetricsObserver interface {
	IncomingAccepted()
	IncomingRejected(reason string)
	IncomingRateLimited(scope string)
	OutgoingEnqueued(eventType string, count int)
	OutgoingDelivered(latency time.Duration)
	OutgoingFailed(permanent bool)
	OutgoingRetried()
	OutgoingAutoDisabled()
	ObserveBacklog(active, pending int64, oldestAgeSeconds float64)
}

// WebhookConversationScope identifies the conversation a management call acts
// on. Exactly one of ChannelID and DMConversationID must be non-empty.
type WebhookConversationScope struct {
	WorkspaceID      string
	ChannelID        string
	DMConversationID string
	ActorID          string
}

func (s WebhookConversationScope) target() (domain.WebhookTarget, error) {
	if s.WorkspaceID == "" || s.ActorID == "" {
		return domain.WebhookTarget{}, fmt.Errorf("%w: workspace and actor are required", domain.ErrInvalidInput)
	}
	hasChannel := s.ChannelID != ""
	hasDM := s.DMConversationID != ""
	if hasChannel == hasDM {
		return domain.WebhookTarget{}, fmt.Errorf("%w: exactly one conversation target is required", domain.ErrInvalidInput)
	}
	return domain.WebhookTarget{
		WorkspaceID:      s.WorkspaceID,
		ChannelID:        s.ChannelID,
		DMConversationID: s.DMConversationID,
	}, nil
}

// WebhookView is a webhook together with the caller's allowed actions.
type WebhookView struct {
	Webhook          domain.ConversationWebhook
	CanEdit          bool
	CanDelete        bool
	CanDecideConsent bool
}

// ListWebhooksOutput is returned to any conversation participant. Only
// managers receive the Webhooks slice; non-managers receive only the counts so
// they still see that the conversation has active integrations.
type ListWebhooksOutput struct {
	CanManage           bool
	IsDM                bool
	ActiveCount         int
	PendingConsentCount int
	Webhooks            []WebhookView
}

// CreateWebhookInput is the service input to create an incoming or outgoing
// webhook.
type CreateWebhookInput struct {
	Scope             WebhookConversationScope
	Direction         domain.WebhookDirection
	Name              string
	AvatarURL         string
	TargetURL         string
	Events            []string
	AllowMassMentions bool
}

// CreateWebhookOutput returns the created webhook and the one-time plaintext
// secret. The secret is never stored and cannot be retrieved again.
type CreateWebhookOutput struct {
	Webhook WebhookView
	Secret  string
}

// UpdateWebhookInput updates mutable properties of an existing webhook. Nil
// pointer fields leave the existing value unchanged.
type UpdateWebhookInput struct {
	Scope             WebhookConversationScope
	WebhookID         string
	Name              *string
	AvatarURL         *string
	TargetURL         *string
	Events            []string
	HasEvents         bool
	Enabled           *bool
	AllowMassMentions *bool
}

// ManualWebhookTestResult is the sanitized summary of a manual test delivery.
type ManualWebhookTestResult struct {
	Success    bool
	StatusCode int
	LatencyMs  int
	Error      string
}

// WebhookService administers conversation webhooks.
type WebhookService struct {
	store     storage.WebhookStore
	secretBox *WebhookSecretBox
	deliverer WebhookDeliverer
	now       func() time.Time
}

// NewWebhookService builds a WebhookService.
func NewWebhookService(store storage.WebhookStore, secretBox *WebhookSecretBox, deliverer WebhookDeliverer) *WebhookService {
	if deliverer == nil {
		deliverer = NewWebhookHTTPClient()
	}
	return &WebhookService{
		store:     store,
		secretBox: secretBox,
		deliverer: deliverer,
		now:       func() time.Time { return time.Now().UTC() },
	}
}

// ListWebhooks lists webhooks and integration indicator counts for a
// conversation. Non-members receive ErrNotFound.
func (s *WebhookService) ListWebhooks(ctx context.Context, scope WebhookConversationScope) (ListWebhooksOutput, error) {
	target, err := scope.target()
	if err != nil {
		return ListWebhooksOutput{}, err
	}
	actor, err := s.store.ResolveActor(ctx, target, scope.ActorID)
	if err != nil {
		return ListWebhooksOutput{}, err
	}
	hooks, err := s.store.ListByConversation(ctx, target)
	if err != nil {
		return ListWebhooksOutput{}, err
	}
	out := ListWebhooksOutput{
		CanManage: actor.CanManage(),
		IsDM:      actor.Kind == domain.WebhookConversationDirect,
		Webhooks:  make([]WebhookView, 0),
	}
	for _, hook := range hooks {
		if hook.Delivering() {
			out.ActiveCount++
		}
		if hook.ConsentStatus == domain.WebhookConsentPending {
			out.PendingConsentCount++
		}
		if out.CanManage {
			out.Webhooks = append(out.Webhooks, webhookViewFor(actor, hook))
		}
	}
	return out, nil
}

// CreateWebhook creates a new incoming or outgoing webhook and returns its
// plaintext secret once.
func (s *WebhookService) CreateWebhook(ctx context.Context, input CreateWebhookInput) (CreateWebhookOutput, error) {
	target, actor, err := s.authorizeManage(ctx, input.Scope)
	if err != nil {
		return CreateWebhookOutput{}, err
	}
	record, plaintext, err := s.buildCreateRecord(target, actor, input)
	if err != nil {
		return CreateWebhookOutput{}, err
	}
	hook, err := s.store.CreateWebhook(ctx, record)
	if err != nil {
		return CreateWebhookOutput{}, err
	}
	return CreateWebhookOutput{
		Webhook: webhookViewFor(actor, hook),
		Secret:  plaintext,
	}, nil
}

func (s *WebhookService) buildCreateRecord(
	target domain.WebhookTarget, actor domain.WebhookActor, input CreateWebhookInput,
) (storage.CreateWebhookRecord, string, error) {
	name, err := domain.NormalizeWebhookName(input.Name)
	if err != nil {
		return storage.CreateWebhookRecord{}, "", err
	}
	avatarURL, err := domain.NormalizeWebhookAvatarURL(input.AvatarURL)
	if err != nil {
		return storage.CreateWebhookRecord{}, "", err
	}
	rec := storage.CreateWebhookRecord{
		ID:                uuid.NewString(),
		Target:            target,
		Direction:         input.Direction,
		Name:              name,
		AvatarURL:         avatarURL,
		AllowMassMentions: input.AllowMassMentions,
		ConsentStatus:     actor.InitialConsent(),
		CreatedBy:         actor.UserID,
	}
	generated, err := GenerateWebhookSecret()
	if err != nil {
		return storage.CreateWebhookRecord{}, "", err
	}
	rec.CredentialHint = generated.Hint
	switch input.Direction {
	case domain.WebhookDirectionIncoming:
		if strings.TrimSpace(input.TargetURL) != "" || len(input.Events) > 0 {
			return storage.CreateWebhookRecord{}, "", fmt.Errorf("%w: incoming webhook cannot set target_url or events", domain.ErrInvalidInput)
		}
		if input.AllowMassMentions && actor.Kind == domain.WebhookConversationDirect {
			return storage.CreateWebhookRecord{}, "", fmt.Errorf("%w: direct message webhooks cannot enable mass mentions", domain.ErrInvalidInput)
		}
		rec.CredentialHash = generated.Hash
	case domain.WebhookDirectionOutgoing:
		if input.AllowMassMentions {
			return storage.CreateWebhookRecord{}, "", fmt.Errorf("%w: outgoing webhook cannot set allow_mass_mentions", domain.ErrInvalidInput)
		}
		if avatarURL != "" {
			return storage.CreateWebhookRecord{}, "", fmt.Errorf("%w: outgoing webhook cannot set avatar_url", domain.ErrInvalidInput)
		}
		if err := populateOutgoingFields(&rec, input.TargetURL, input.Events, s.secretBox, generated.Plaintext); err != nil {
			return storage.CreateWebhookRecord{}, "", err
		}
	default:
		return storage.CreateWebhookRecord{}, "", fmt.Errorf("%w: unsupported webhook direction", domain.ErrInvalidInput)
	}
	return rec, generated.Plaintext, nil
}

func populateOutgoingFields(
	rec *storage.CreateWebhookRecord, rawURL string, rawEvents []string, box *WebhookSecretBox, plaintext string,
) error {
	targetURL, err := domain.NormalizeWebhookTargetURLText(rawURL)
	if err != nil {
		return err
	}
	if _, err := ValidateWebhookTargetURL(targetURL); err != nil {
		return err
	}
	events, err := domain.NormalizeWebhookEvents(rawEvents)
	if err != nil {
		return err
	}
	sealed, err := box.Seal(rec.ID, plaintext)
	if err != nil {
		return err
	}
	rec.TargetURL = targetURL
	rec.Events = events
	rec.SigningKeyEnvelope = sealed
	return nil
}

// UpdateWebhook edits a webhook. In a DM, only the creator can change its
// destination, events, name or secret; either participant may toggle enabled.
func (s *WebhookService) UpdateWebhook(ctx context.Context, input UpdateWebhookInput) (WebhookView, error) {
	target, actor, err := s.authorizeManage(ctx, input.Scope)
	if err != nil {
		return WebhookView{}, err
	}
	current, err := s.store.GetByIDInConversation(ctx, target, input.WebhookID)
	if err != nil {
		return WebhookView{}, err
	}
	if !canApplyWebhookUpdate(actor, current, input) {
		return WebhookView{}, domain.ErrForbidden
	}
	rec, err := buildUpdateRecord(target, actor, current, input)
	if err != nil {
		return WebhookView{}, err
	}
	updated, err := s.store.UpdateWebhook(ctx, rec)
	if err != nil {
		return WebhookView{}, err
	}
	return webhookViewFor(actor, updated), nil
}

func canApplyWebhookUpdate(actor domain.WebhookActor, current domain.ConversationWebhook, input UpdateWebhookInput) bool {
	if actor.CanChange(current) {
		return true
	}
	// The non-author participant of a DM may still toggle enabled (to pause an
	// active integration immediately) without editing URL, events or metadata.
	return input.Name == nil && input.AvatarURL == nil && input.TargetURL == nil && !input.HasEvents && input.AllowMassMentions == nil && input.Enabled != nil
}

func buildUpdateRecord(
	target domain.WebhookTarget, actor domain.WebhookActor, current domain.ConversationWebhook, input UpdateWebhookInput,
) (storage.UpdateWebhookRecord, error) {
	rec := storage.UpdateWebhookRecord{
		Target:            target,
		WebhookID:         current.ID,
		ActorID:           actor.UserID,
		Name:              current.Name,
		AvatarURL:         current.AvatarURL,
		TargetURL:         current.TargetURL,
		Events:            current.Events,
		Enabled:           current.Enabled,
		AllowMassMentions: current.AllowMassMentions,
		ConsentStatus:     current.ConsentStatus,
		AuditAction:       domain.WebhookAuditUpdated,
		AuditSummary:      map[string]any{},
	}
	if err := applyCommonUpdateFields(&rec, current, input); err != nil {
		return storage.UpdateWebhookRecord{}, err
	}
	if err := applyMassMentionUpdate(&rec, actor, current, input); err != nil {
		return storage.UpdateWebhookRecord{}, err
	}
	destinationChanged, err := applyDirectionUpdateFields(&rec, current, input)
	if err != nil {
		return storage.UpdateWebhookRecord{}, err
	}
	rec.ConsentStatus = domain.ConsentAfterChange(current.ConsentStatus, destinationChanged)
	if input.Enabled != nil && *input.Enabled != current.Enabled {
		rec.Enabled = *input.Enabled
		if *input.Enabled {
			rec.ResetHealth = true
			rec.AuditAction = domain.WebhookAuditEnabled
		} else {
			rec.AuditAction = domain.WebhookAuditDisabled
		}
	}
	if destinationChanged {
		rec.ResetHealth = true
		rec.AuditSummary["destination_changed"] = true
	}
	return rec, nil
}

func applyCommonUpdateFields(rec *storage.UpdateWebhookRecord, current domain.ConversationWebhook, input UpdateWebhookInput) error {
	if input.Name != nil {
		name, err := domain.NormalizeWebhookName(*input.Name)
		if err != nil {
			return err
		}
		rec.Name = name
	}
	if input.AvatarURL != nil {
		if current.Direction != domain.WebhookDirectionIncoming {
			return fmt.Errorf("%w: outgoing webhook cannot set avatar_url", domain.ErrInvalidInput)
		}
		avatarURL, err := domain.NormalizeWebhookAvatarURL(*input.AvatarURL)
		if err != nil {
			return err
		}
		rec.AvatarURL = avatarURL
	}
	return nil
}

func applyMassMentionUpdate(
	rec *storage.UpdateWebhookRecord, actor domain.WebhookActor, current domain.ConversationWebhook, input UpdateWebhookInput,
) error {
	if input.AllowMassMentions == nil {
		return nil
	}
	if current.Direction != domain.WebhookDirectionIncoming {
		return fmt.Errorf("%w: outgoing webhook cannot set allow_mass_mentions", domain.ErrInvalidInput)
	}
	if *input.AllowMassMentions && actor.Kind == domain.WebhookConversationDirect {
		return fmt.Errorf("%w: direct message webhooks cannot enable mass mentions", domain.ErrInvalidInput)
	}
	if *input.AllowMassMentions != current.AllowMassMentions {
		rec.AllowMassMentions = *input.AllowMassMentions
		rec.AuditSummary["allow_mass_mentions"] = *input.AllowMassMentions
	}
	return nil
}

func applyDirectionUpdateFields(rec *storage.UpdateWebhookRecord, current domain.ConversationWebhook, input UpdateWebhookInput) (bool, error) {
	destinationChanged := false
	if input.TargetURL != nil {
		if current.Direction != domain.WebhookDirectionOutgoing {
			return false, fmt.Errorf("%w: incoming webhook cannot set target_url", domain.ErrInvalidInput)
		}
		targetURL, err := domain.NormalizeWebhookTargetURLText(*input.TargetURL)
		if err != nil {
			return false, err
		}
		if _, err := ValidateWebhookTargetURL(targetURL); err != nil {
			return false, err
		}
		if targetURL != current.TargetURL {
			destinationChanged = true
		}
		rec.TargetURL = targetURL
	}
	if input.HasEvents {
		if current.Direction != domain.WebhookDirectionOutgoing {
			return false, fmt.Errorf("%w: incoming webhook cannot subscribe to events", domain.ErrInvalidInput)
		}
		events, err := domain.NormalizeWebhookEvents(input.Events)
		if err != nil {
			return false, err
		}
		if !domain.SameWebhookEvents(events, current.Events) {
			destinationChanged = true
		}
		rec.Events = events
	}
	return destinationChanged, nil
}

// RotateSecret replaces the webhook credential immediately and returns the new
// secret once.
func (s *WebhookService) RotateSecret(ctx context.Context, scope WebhookConversationScope, webhookID string) (CreateWebhookOutput, error) {
	target, actor, err := s.authorizeManage(ctx, scope)
	if err != nil {
		return CreateWebhookOutput{}, err
	}
	current, err := s.store.GetByIDInConversation(ctx, target, webhookID)
	if err != nil {
		return CreateWebhookOutput{}, err
	}
	if !actor.CanChange(current) {
		return CreateWebhookOutput{}, domain.ErrForbidden
	}
	generated, err := GenerateWebhookSecret()
	if err != nil {
		return CreateWebhookOutput{}, err
	}
	var credHash, envelope string
	if current.Direction == domain.WebhookDirectionIncoming {
		credHash = generated.Hash
	} else {
		envelope, err = s.secretBox.Seal(current.ID, generated.Plaintext)
		if err != nil {
			return CreateWebhookOutput{}, err
		}
	}
	updated, err := s.store.RotateSecret(ctx, target, webhookID, actor.UserID, credHash, envelope, generated.Hint)
	if err != nil {
		return CreateWebhookOutput{}, err
	}
	return CreateWebhookOutput{
		Webhook: webhookViewFor(actor, updated),
		Secret:  generated.Plaintext,
	}, nil
}

// DecideConsent approves or revokes a direct-message webhook. Only the
// participant who did not create it may approve it; either participant may
// revoke it.
func (s *WebhookService) DecideConsent(ctx context.Context, scope WebhookConversationScope, webhookID string, approve bool) (WebhookView, error) {
	target, actor, err := s.authorizeManage(ctx, scope)
	if err != nil {
		return WebhookView{}, err
	}
	if actor.Kind != domain.WebhookConversationDirect {
		return WebhookView{}, fmt.Errorf("%w: consent is only used for direct messages", domain.ErrInvalidInput)
	}
	current, err := s.store.GetByIDInConversation(ctx, target, webhookID)
	if err != nil {
		return WebhookView{}, err
	}
	if approve && !actor.CanDecideConsent(current) {
		return WebhookView{}, domain.ErrForbidden
	}
	status := domain.WebhookConsentRevoked
	if approve {
		status = domain.WebhookConsentApproved
	}
	updated, err := s.store.UpdateConsent(ctx, target, webhookID, actor.UserID, status)
	if err != nil {
		return WebhookView{}, err
	}
	return webhookViewFor(actor, updated), nil
}

// DeleteWebhook deletes a webhook scoped to the target conversation.
func (s *WebhookService) DeleteWebhook(ctx context.Context, scope WebhookConversationScope, webhookID string) error {
	target, actor, err := s.authorizeManage(ctx, scope)
	if err != nil {
		return err
	}
	return s.store.DeleteWebhook(ctx, target, webhookID, actor.UserID)
}

// TestOutgoingWebhook performs a single signed test delivery (`webhook.test`)
// and returns the HTTP status, latency and a sanitized error category.
func (s *WebhookService) TestOutgoingWebhook(ctx context.Context, scope WebhookConversationScope, webhookID string) (ManualWebhookTestResult, error) {
	target, actor, err := s.authorizeManage(ctx, scope)
	if err != nil {
		return ManualWebhookTestResult{}, err
	}
	rec, err := s.store.GetOutgoingForTest(ctx, target, webhookID)
	if err != nil {
		return ManualWebhookTestResult{}, err
	}
	if !actor.CanChange(rec.Webhook) {
		return ManualWebhookTestResult{}, domain.ErrForbidden
	}
	secret, err := s.secretBox.Open(rec.Webhook.ID, rec.SigningKeyEnvelope)
	if err != nil {
		return ManualWebhookTestResult{}, err
	}
	now := s.now()
	eventID := "evt_test_" + uuid.NewString()
	envelope := domain.WebhookEnvelope{
		ID:          eventID,
		Type:        domain.WebhookEventTest,
		Version:     domain.WebhookEventVersion,
		OccurredAt:  now,
		WorkspaceID: target.WorkspaceID,
		Conversation: domain.WebhookConversationRef{
			ID:   target.ID(),
			Type: target.Type(),
		},
		Data: map[string]any{
			"test":       true,
			"webhook_id": rec.Webhook.ID,
		},
	}
	body, err := json.Marshal(envelope)
	if err != nil {
		return ManualWebhookTestResult{}, fmt.Errorf("marshal test envelope: %w", err)
	}
	delivery := s.deliverer.Deliver(ctx, WebhookDeliveryRequest{
		URL:  rec.Webhook.TargetURL,
		Body: body,
		Headers: map[string]string{
			WebhookSignatureHeader: SignWebhookPayload(secret, now, body),
			WebhookTimestampHeader: strconv.FormatInt(now.Unix(), 10),
			WebhookEventHeader:     string(domain.WebhookEventTest),
			WebhookEventIDHeader:   eventID,
		},
	})
	success := delivery.Error == WebhookErrorNone && domain.ClassifyWebhookStatus(delivery.StatusCode) == domain.WebhookOutcomeDelivered
	errText := summarizeDeliveryError(delivery)
	latencyMs := int(delivery.Latency.Milliseconds())
	_ = s.store.RecordManualTestResult(ctx, target, rec.Webhook.ID, actor.UserID, delivery.StatusCode, errText, latencyMs)
	return ManualWebhookTestResult{
		Success:    success,
		StatusCode: delivery.StatusCode,
		LatencyMs:  latencyMs,
		Error:      errText,
	}, nil
}

func summarizeDeliveryError(res WebhookDeliveryResult) string {
	if res.Error != WebhookErrorNone {
		return string(res.Error)
	}
	if res.StatusCode >= 300 {
		return "http_" + strconv.Itoa(res.StatusCode)
	}
	return ""
}

func (s *WebhookService) authorizeManage(ctx context.Context, scope WebhookConversationScope) (domain.WebhookTarget, domain.WebhookActor, error) {
	target, err := scope.target()
	if err != nil {
		return domain.WebhookTarget{}, domain.WebhookActor{}, err
	}
	actor, err := s.store.ResolveActor(ctx, target, scope.ActorID)
	if err != nil {
		return domain.WebhookTarget{}, domain.WebhookActor{}, err
	}
	if !actor.CanManage() {
		return domain.WebhookTarget{}, domain.WebhookActor{}, domain.ErrForbidden
	}
	return target, actor, nil
}

func webhookViewFor(actor domain.WebhookActor, hook domain.ConversationWebhook) WebhookView {
	return WebhookView{
		Webhook:          hook,
		CanEdit:          actor.CanChange(hook),
		CanDelete:        actor.CanManage(),
		CanDecideConsent: actor.CanDecideConsent(hook),
	}
}
