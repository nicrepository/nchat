package storage

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/nicrepository/nchat/libs/go/platform/notificationevent"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

// IncomingWebhookRecord carries the stored digest needed to authenticate an
// incoming delivery alongside the webhook's public attributes.
type IncomingWebhookRecord struct {
	Webhook        domain.ConversationWebhook
	CredentialHash string
}

// OutgoingWebhookTestRecord carries the encrypted signing key needed to sign a
// manual test delivery.
type OutgoingWebhookTestRecord struct {
	Webhook            domain.ConversationWebhook
	SigningKeyEnvelope string
}

// CreateWebhookRecord is the validated persistence input for a new webhook.
type CreateWebhookRecord struct {
	ID                 string
	Target             domain.WebhookTarget
	Direction          domain.WebhookDirection
	Name               string
	AvatarURL          string
	TargetURL          string
	Events             []domain.WebhookEventType
	CredentialHash     string
	SigningKeyEnvelope string
	CredentialHint     string
	AllowMassMentions  bool
	ConsentStatus      domain.WebhookConsentStatus
	CreatedBy          string
}

// UpdateWebhookRecord is the validated persistence input for an edit.
type UpdateWebhookRecord struct {
	Target            domain.WebhookTarget
	WebhookID         string
	ActorID           string
	Name              string
	AvatarURL         string
	TargetURL         string
	Events            []domain.WebhookEventType
	Enabled           bool
	AllowMassMentions bool
	ConsentStatus     domain.WebhookConsentStatus
	ResetHealth       bool
	AuditAction       domain.WebhookAuditAction
	AuditSummary      map[string]any
}

// CreateIncomingMessageInput holds validated content from an incoming webhook.
type CreateIncomingMessageInput struct {
	WebhookID            string
	WorkspaceID          string
	ChannelID            string
	DMConversationID     string
	IntegrationName      string
	IntegrationAvatarURL string
	BodyText             string
	ExternalID           string
	Metadata             map[string]string
	Attachments          []domain.WebhookAttachment
	Mentions             []domain.WebhookMention
	MentionAll           bool
}

// IncomingMessageResult is the persisted message and whether an idempotency key
// matched a prior delivery.
type IncomingMessageResult struct {
	Message  domain.Message
	Replayed bool
}

// EnqueueWebhookEventInput describes one conversation activity to fan out to
// matching outgoing webhooks.
type EnqueueWebhookEventInput struct {
	EventID          string
	WorkspaceID      string
	ChannelID        string
	DMConversationID string
	EventType        domain.WebhookEventType
	// OriginMessageID, when set, suppresses delivery if that message itself
	// originated from an incoming webhook (anti-loop rule).
	OriginMessageID string
	Envelope        domain.WebhookEnvelope
}

// OutboxDeliveryTask is one claimed outgoing webhook delivery attempt.
type OutboxDeliveryTask struct {
	OutboxID           string
	EventID            string
	WebhookID          string
	WorkspaceID        string
	EventType          domain.WebhookEventType
	TargetURL          string
	SigningKeyEnvelope string
	PayloadJSON        []byte
	AttemptCount       int
	MaxAttempts        int
	CreatedAt          time.Time
}

// OutboxDeliveryOutcome records the result of one delivery attempt.
type OutboxDeliveryOutcome struct {
	OutboxID      string
	WebhookID     string
	WorkspaceID   string
	Target        domain.WebhookTarget
	Status        string // "delivered", "pending", "dead_letter"
	AttemptCount  int
	NextAttemptAt time.Time
	StatusCode    *int
	ErrorText     string
	LatencyMs     int
	ResetFailures bool
}

// WebhookOutboxStats summarizes active webhooks and queue depth for metrics.
type WebhookOutboxStats struct {
	ActiveWebhooks          int64
	PendingEvents           int64
	OldestPendingAgeSeconds float64
}

// WebhookAuditInput is a non-secret administrative audit entry.
type WebhookAuditInput struct {
	Target    domain.WebhookTarget
	WebhookID string
	ActorID   string
	Action    domain.WebhookAuditAction
	Summary   map[string]any
}

// WebhookStore persists conversation webhooks, incoming idempotency records,
// outgoing outbox deliveries, and administrative audit entries.
type WebhookStore interface {
	ResolveActor(ctx context.Context, target domain.WebhookTarget, userID string) (domain.WebhookActor, error)
	ListByConversation(ctx context.Context, target domain.WebhookTarget) ([]domain.ConversationWebhook, error)
	GetByIDInConversation(ctx context.Context, target domain.WebhookTarget, webhookID string) (domain.ConversationWebhook, error)
	GetOutgoingForTest(ctx context.Context, target domain.WebhookTarget, webhookID string) (OutgoingWebhookTestRecord, error)
	GetIncomingRecord(ctx context.Context, webhookID string) (IncomingWebhookRecord, error)
	CreateWebhook(ctx context.Context, input CreateWebhookRecord) (domain.ConversationWebhook, error)
	UpdateWebhook(ctx context.Context, input UpdateWebhookRecord) (domain.ConversationWebhook, error)
	RotateSecret(ctx context.Context, target domain.WebhookTarget, webhookID, actorID, credHash, keyEnvelope, hint string) (domain.ConversationWebhook, error)
	UpdateConsent(ctx context.Context, target domain.WebhookTarget, webhookID, actorID string, status domain.WebhookConsentStatus) (domain.ConversationWebhook, error)
	DeleteWebhook(ctx context.Context, target domain.WebhookTarget, webhookID, actorID string) error
	RecordAuditLog(ctx context.Context, input WebhookAuditInput) error
	ResolveIncomingMentionMembers(ctx context.Context, target domain.WebhookTarget, candidates domain.WebhookMentionCandidates) (domain.WebhookMentionDirectory, bool, error)
	CreateIncomingMessage(ctx context.Context, input CreateIncomingMessageInput) (IncomingMessageResult, error)
	ListWebhookAttachments(ctx context.Context, workspaceID string, messageIDs []string) (map[string][]domain.WebhookAttachment, error)
	ListWebhookMentions(ctx context.Context, workspaceID string, messageIDs []string) (map[string][]domain.WebhookMention, error)
	EnqueueEvent(ctx context.Context, input EnqueueWebhookEventInput) (int, error)
	ClaimDueOutboxEvents(ctx context.Context, limit int) ([]OutboxDeliveryTask, error)
	RecordOutboxDeliveryOutcome(ctx context.Context, outcome OutboxDeliveryOutcome) (bool, error)
	RecordManualTestResult(ctx context.Context, target domain.WebhookTarget, webhookID, actorID string, status int, errText string, latencyMs int) error
	OutboxStats(ctx context.Context) (WebhookOutboxStats, error)
}

// PGXWebhookStore implements WebhookStore on PostgreSQL via pgx.
type PGXWebhookStore struct{ pool Pool }

// NewPGXWebhookStore builds a PGXWebhookStore.
func NewPGXWebhookStore(pool Pool) *PGXWebhookStore { return &PGXWebhookStore{pool: pool} }

const webhookPublicColumns = `
	w.id::text, w.workspace_id::text,
	COALESCE(w.channel_id::text, ''), COALESCE(w.dm_conversation_id::text, ''),
	w.direction, w.name, w.avatar_url, w.target_url, w.events, w.credential_hint,
	w.enabled, w.allow_mass_mentions, w.consent_status, COALESCE(w.consented_by::text, ''),
	w.health_status, w.consecutive_failures,
	w.last_delivery_at, w.last_delivery_status, w.last_delivery_error, w.next_retry_at,
	w.created_by::text, w.created_at, w.updated_at`

func scanConversationWebhook(row pgx.Row, extra ...any) (domain.ConversationWebhook, error) {
	var hook domain.ConversationWebhook
	var events []string
	var lastDeliveryAt, nextRetryAt *time.Time
	var lastStatus *int
	dest := []any{
		&hook.ID, &hook.Target.WorkspaceID,
		&hook.Target.ChannelID, &hook.Target.DMConversationID,
		(*string)(&hook.Direction), &hook.Name, &hook.AvatarURL, &hook.TargetURL,
		&events, &hook.CredentialHint, &hook.Enabled, &hook.AllowMassMentions,
		(*string)(&hook.ConsentStatus), &hook.ConsentedBy,
		(*string)(&hook.Health), &hook.ConsecutiveFailures,
		&lastDeliveryAt, &lastStatus, &hook.LastDeliveryError, &nextRetryAt,
		&hook.CreatedBy, &hook.CreatedAt, &hook.UpdatedAt,
	}
	dest = append(dest, extra...)
	if err := row.Scan(dest...); err != nil {
		return domain.ConversationWebhook{}, err
	}
	if len(events) > 0 {
		hook.Events = make([]domain.WebhookEventType, len(events))
		for i, ev := range events {
			hook.Events[i] = domain.WebhookEventType(ev)
		}
	}
	if lastDeliveryAt != nil {
		hook.LastDeliveryAt = *lastDeliveryAt
	}
	if lastStatus != nil {
		hook.LastDeliveryStatus = *lastStatus
	}
	if nextRetryAt != nil {
		hook.NextRetryAt = *nextRetryAt
	}
	return hook, nil
}

func targetScopeArgs(target domain.WebhookTarget) (string, *string, *string) {
	return target.WorkspaceID, nullableUUID(target.ChannelID), nullableUUID(target.DMConversationID)
}

const targetScopePredicate = `
	w.workspace_id = $1::uuid
	AND (($2::uuid IS NOT NULL AND w.channel_id = $2::uuid AND w.dm_conversation_id IS NULL)
	  OR ($3::uuid IS NOT NULL AND w.dm_conversation_id = $3::uuid AND w.channel_id IS NULL))`

// ResolveActor resolves the caller's standing in the target conversation,
// returning domain.ErrNotFound when the workspace, conversation or membership is
// missing or inactive.
func (s *PGXWebhookStore) ResolveActor(ctx context.Context, target domain.WebhookTarget, userID string) (domain.WebhookActor, error) {
	if target.ChannelID != "" {
		return s.resolveChannelActor(ctx, target.WorkspaceID, target.ChannelID, userID)
	}
	return s.resolveDMActor(ctx, target.WorkspaceID, target.DMConversationID, userID)
}

func (s *PGXWebhookStore) resolveChannelActor(ctx context.Context, workspaceID, channelID, userID string) (domain.WebhookActor, error) {
	const query = `
		SELECT wm.role, c.type, COALESCE(cm.role, ''), (c.created_by = $3::uuid), COALESCE(ap.role, '')
		FROM chat.workspaces ws
		JOIN chat.workspace_members wm
		  ON wm.workspace_id = ws.id AND wm.user_id = $3::uuid AND wm.status = 'active'
		JOIN chat.channels c
		  ON c.id = $2::uuid AND c.workspace_id = ws.id AND c.status = 'active'
		LEFT JOIN chat.channel_members cm
		  ON cm.channel_id = c.id AND cm.user_id = $3::uuid
		LEFT JOIN chat.active_ownership_participants ap
		  ON ap.kind = 'channel' AND ap.conversation_id = c.id AND ap.workspace_id = ws.id AND ap.user_id = $3::uuid
		WHERE ws.id = $1::uuid AND ws.status = 'active'
		  AND chat.channel_visible_to_user(c.id, $3::uuid)`
	var wsRole, chType, chRole, ownerRole string
	var isCreator bool
	err := s.pool.QueryRow(ctx, query, workspaceID, channelID, userID).Scan(&wsRole, &chType, &chRole, &isCreator, &ownerRole)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.WebhookActor{}, domain.ErrNotFound
	}
	if err != nil {
		return domain.WebhookActor{}, fmt.Errorf("resolve channel webhook actor: %w", err)
	}
	kind := domain.WebhookConversationPublicChannel
	if chType == string(domain.ChannelTypePrivate) {
		kind = domain.WebhookConversationPrivateChannel
	}
	return domain.WebhookActor{
		UserID:           userID,
		Kind:             kind,
		WorkspaceRole:    domain.WorkspaceRole(wsRole),
		ChannelRole:      domain.ChannelRole(chRole),
		ConversationRole: domain.ConversationRole(ownerRole),
		IsCreator:        isCreator,
	}, nil
}

func (s *PGXWebhookStore) resolveDMActor(ctx context.Context, workspaceID, dmID, userID string) (domain.WebhookActor, error) {
	const query = `
		SELECT wm.role, dc.type, (dc.created_by = $3::uuid), COALESCE(ap.role, '')
		FROM chat.workspaces ws
		JOIN chat.workspace_members wm
		  ON wm.workspace_id = ws.id AND wm.user_id = $3::uuid AND wm.status = 'active'
		JOIN chat.dm_conversations dc
		  ON dc.id = $2::uuid AND dc.workspace_id = ws.id AND dc.status = 'active'
		JOIN chat.dm_members dm
		  ON dm.conversation_id = dc.id AND dm.user_id = $3::uuid AND dm.status = 'active'
		LEFT JOIN chat.active_ownership_participants ap
		  ON ap.kind = 'dm' AND ap.conversation_id = dc.id AND ap.workspace_id = ws.id AND ap.user_id = $3::uuid
		WHERE ws.id = $1::uuid AND ws.status = 'active'`
	var wsRole, dmType, ownerRole string
	var isCreator bool
	err := s.pool.QueryRow(ctx, query, workspaceID, dmID, userID).Scan(&wsRole, &dmType, &isCreator, &ownerRole)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.WebhookActor{}, domain.ErrNotFound
	}
	if err != nil {
		return domain.WebhookActor{}, fmt.Errorf("resolve dm webhook actor: %w", err)
	}
	kind := domain.WebhookConversationDirect
	if dmType == string(domain.DMConversationTypeGroup) {
		kind = domain.WebhookConversationGroup
	}
	return domain.WebhookActor{
		UserID:           userID,
		Kind:             kind,
		WorkspaceRole:    domain.WorkspaceRole(wsRole),
		ConversationRole: domain.ConversationRole(ownerRole),
		IsCreator:        isCreator,
	}, nil
}

func (s *PGXWebhookStore) ListByConversation(ctx context.Context, target domain.WebhookTarget) ([]domain.ConversationWebhook, error) {
	wsID, chID, dmID := targetScopeArgs(target)
	query := `SELECT ` + webhookPublicColumns + `
		FROM chat.conversation_webhooks w
		WHERE ` + targetScopePredicate + `
		ORDER BY w.created_at ASC, w.id ASC`
	rows, err := s.pool.Query(ctx, query, wsID, chID, dmID)
	if err != nil {
		return nil, fmt.Errorf("list webhooks: %w", err)
	}
	defer rows.Close()
	hooks := make([]domain.ConversationWebhook, 0)
	for rows.Next() {
		hook, scanErr := scanConversationWebhook(rows)
		if scanErr != nil {
			return nil, fmt.Errorf("scan webhook: %w", scanErr)
		}
		hooks = append(hooks, hook)
	}
	return hooks, rows.Err()
}

func (s *PGXWebhookStore) GetByIDInConversation(ctx context.Context, target domain.WebhookTarget, webhookID string) (domain.ConversationWebhook, error) {
	wsID, chID, dmID := targetScopeArgs(target)
	query := `SELECT ` + webhookPublicColumns + `
		FROM chat.conversation_webhooks w
		WHERE w.id = $4::uuid AND ` + targetScopePredicate
	hook, err := scanConversationWebhook(s.pool.QueryRow(ctx, query, wsID, chID, dmID, webhookID))
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.ConversationWebhook{}, domain.ErrNotFound
	}
	if err != nil {
		return domain.ConversationWebhook{}, fmt.Errorf("get webhook: %w", err)
	}
	return hook, nil
}

func (s *PGXWebhookStore) GetOutgoingForTest(ctx context.Context, target domain.WebhookTarget, webhookID string) (OutgoingWebhookTestRecord, error) {
	wsID, chID, dmID := targetScopeArgs(target)
	query := `SELECT ` + webhookPublicColumns + `, w.signing_key_envelope
		FROM chat.conversation_webhooks w
		WHERE w.id = $4::uuid AND w.direction = 'outgoing' AND ` + targetScopePredicate
	var rec OutgoingWebhookTestRecord
	hook, err := scanConversationWebhook(s.pool.QueryRow(ctx, query, wsID, chID, dmID, webhookID), &rec.SigningKeyEnvelope)
	if errors.Is(err, pgx.ErrNoRows) {
		return OutgoingWebhookTestRecord{}, domain.ErrNotFound
	}
	if err != nil {
		return OutgoingWebhookTestRecord{}, fmt.Errorf("get outgoing webhook for test: %w", err)
	}
	rec.Webhook = hook
	return rec, nil
}

func (s *PGXWebhookStore) GetIncomingRecord(ctx context.Context, webhookID string) (IncomingWebhookRecord, error) {
	query := `SELECT ` + webhookPublicColumns + `, w.credential_hash
		FROM chat.conversation_webhooks w
		JOIN chat.workspaces ws ON ws.id = w.workspace_id AND ws.status = 'active'
		LEFT JOIN chat.channels c ON c.id = w.channel_id AND c.workspace_id = w.workspace_id
		LEFT JOIN chat.dm_conversations dc ON dc.id = w.dm_conversation_id AND dc.workspace_id = w.workspace_id
		WHERE w.id = $1::uuid
		  AND w.direction = 'incoming'
		  AND ((w.channel_id IS NOT NULL AND c.status = 'active')
		    OR (w.dm_conversation_id IS NOT NULL AND dc.status = 'active'))`
	var rec IncomingWebhookRecord
	hook, err := scanConversationWebhook(s.pool.QueryRow(ctx, query, webhookID), &rec.CredentialHash)
	if errors.Is(err, pgx.ErrNoRows) {
		return IncomingWebhookRecord{}, domain.ErrNotFound
	}
	if err != nil {
		return IncomingWebhookRecord{}, fmt.Errorf("get incoming webhook: %w", err)
	}
	rec.Webhook = hook
	return rec, nil
}

func eventStrings(events []domain.WebhookEventType) []string {
	if len(events) == 0 {
		return []string{}
	}
	out := make([]string, len(events))
	for i, ev := range events {
		out[i] = string(ev)
	}
	return out
}

func (s *PGXWebhookStore) CreateWebhook(ctx context.Context, input CreateWebhookRecord) (domain.ConversationWebhook, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return domain.ConversationWebhook{}, fmt.Errorf("begin create webhook: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	wsID, chID, dmID := targetScopeArgs(input.Target)
	const insertQuery = `
		WITH existing_count AS (
			SELECT count(*) AS cnt
			FROM chat.conversation_webhooks w
			WHERE ` + targetScopePredicate + `
		)
		INSERT INTO chat.conversation_webhooks (
			id, workspace_id, channel_id, dm_conversation_id,
			direction, name, avatar_url, target_url, events,
			credential_hash, signing_key_envelope, credential_hint,
			allow_mass_mentions, consent_status, created_by
		)
		SELECT $4::uuid, $1::uuid, $2::uuid, $3::uuid,
		       $5, $6, $7, $8, $9::text[],
		       $10, $11, $12, $13, $14, $15::uuid
		FROM existing_count
		WHERE existing_count.cnt < $16
		RETURNING id::text, workspace_id::text,
			COALESCE(channel_id::text, ''), COALESCE(dm_conversation_id::text, ''),
			direction, name, avatar_url, target_url, events, credential_hint,
			enabled, allow_mass_mentions, consent_status, COALESCE(consented_by::text, ''),
			health_status, consecutive_failures,
			last_delivery_at, last_delivery_status, last_delivery_error, next_retry_at,
			created_by::text, created_at, updated_at`

	hook, err := scanConversationWebhook(tx.QueryRow(ctx, insertQuery,
		wsID, chID, dmID, input.ID,
		string(input.Direction), input.Name, input.AvatarURL, input.TargetURL, eventStrings(input.Events),
		input.CredentialHash, input.SigningKeyEnvelope, input.CredentialHint,
		input.AllowMassMentions, string(input.ConsentStatus), input.CreatedBy, domain.MaxWebhooksPerConversation,
	))
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.ConversationWebhook{}, fmt.Errorf("%w: webhook limit reached", domain.ErrConflict)
	}
	if err != nil {
		return domain.ConversationWebhook{}, mapWebhookWriteError("create webhook", err)
	}
	if err := insertWebhookAuditTx(ctx, tx, WebhookAuditInput{
		Target: input.Target, WebhookID: hook.ID, ActorID: input.CreatedBy,
		Action:  domain.WebhookAuditCreated,
		Summary: map[string]any{"direction": string(hook.Direction), "name": hook.Name},
	}); err != nil {
		return domain.ConversationWebhook{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return domain.ConversationWebhook{}, fmt.Errorf("commit create webhook: %w", err)
	}
	return hook, nil
}

func (s *PGXWebhookStore) UpdateWebhook(ctx context.Context, input UpdateWebhookRecord) (domain.ConversationWebhook, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return domain.ConversationWebhook{}, fmt.Errorf("begin update webhook: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	wsID, chID, dmID := targetScopeArgs(input.Target)
	const updateQuery = `
		UPDATE chat.conversation_webhooks w
		SET name = $5,
		    avatar_url = $6,
		    target_url = $7,
		    events = $8::text[],
		    enabled = $9,
		    allow_mass_mentions = $10,
		    consent_status = $11,
		    health_status = CASE WHEN $12 THEN 'active' ELSE w.health_status END,
		    consecutive_failures = CASE WHEN $12 THEN 0 ELSE w.consecutive_failures END,
		    last_delivery_error = CASE WHEN $12 THEN '' ELSE w.last_delivery_error END,
		    next_retry_at = CASE WHEN $12 THEN NULL ELSE w.next_retry_at END,
		    updated_at = now()
		WHERE w.id = $4::uuid AND ` + targetScopePredicate + `
		RETURNING ` + webhookPublicColumns
	hook, err := scanConversationWebhook(tx.QueryRow(ctx, updateQuery,
		wsID, chID, dmID, input.WebhookID,
		input.Name, input.AvatarURL, input.TargetURL, eventStrings(input.Events),
		input.Enabled, input.AllowMassMentions, string(input.ConsentStatus), input.ResetHealth,
	))
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.ConversationWebhook{}, domain.ErrNotFound
	}
	if err != nil {
		return domain.ConversationWebhook{}, mapWebhookWriteError("update webhook", err)
	}
	if err := insertWebhookAuditTx(ctx, tx, WebhookAuditInput{
		Target: input.Target, WebhookID: hook.ID, ActorID: input.ActorID,
		Action: input.AuditAction, Summary: input.AuditSummary,
	}); err != nil {
		return domain.ConversationWebhook{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return domain.ConversationWebhook{}, fmt.Errorf("commit update webhook: %w", err)
	}
	return hook, nil
}

func (s *PGXWebhookStore) RotateSecret(ctx context.Context, target domain.WebhookTarget, webhookID, actorID, credHash, keyEnvelope, hint string) (domain.ConversationWebhook, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return domain.ConversationWebhook{}, fmt.Errorf("begin rotate webhook secret: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	wsID, chID, dmID := targetScopeArgs(target)
	const query = `
		UPDATE chat.conversation_webhooks w
		SET credential_hash = CASE WHEN w.direction = 'incoming' THEN $5 ELSE '' END,
		    signing_key_envelope = CASE WHEN w.direction = 'outgoing' THEN $6 ELSE '' END,
		    credential_hint = $7,
		    updated_at = now()
		WHERE w.id = $4::uuid AND ` + targetScopePredicate + `
		RETURNING ` + webhookPublicColumns
	hook, err := scanConversationWebhook(tx.QueryRow(ctx, query, wsID, chID, dmID, webhookID, credHash, keyEnvelope, hint))
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.ConversationWebhook{}, domain.ErrNotFound
	}
	if err != nil {
		return domain.ConversationWebhook{}, fmt.Errorf("rotate webhook secret: %w", err)
	}
	if err := insertWebhookAuditTx(ctx, tx, WebhookAuditInput{
		Target: target, WebhookID: hook.ID, ActorID: actorID,
		Action: domain.WebhookAuditSecretRotated, Summary: map[string]any{"hint": hint},
	}); err != nil {
		return domain.ConversationWebhook{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return domain.ConversationWebhook{}, fmt.Errorf("commit rotate webhook secret: %w", err)
	}
	return hook, nil
}

func (s *PGXWebhookStore) UpdateConsent(ctx context.Context, target domain.WebhookTarget, webhookID, actorID string, status domain.WebhookConsentStatus) (domain.ConversationWebhook, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return domain.ConversationWebhook{}, fmt.Errorf("begin update consent: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	wsID, chID, dmID := targetScopeArgs(target)
	const query = `
		UPDATE chat.conversation_webhooks w
		SET consent_status = $5,
		    consented_by = $6::uuid,
		    consented_at = now(),
		    updated_at = now()
		WHERE w.id = $4::uuid AND ` + targetScopePredicate + `
		  AND w.dm_conversation_id IS NOT NULL
		  AND ($5 <> 'approved' OR w.created_by <> $6::uuid)
		RETURNING ` + webhookPublicColumns
	hook, err := scanConversationWebhook(tx.QueryRow(ctx, query, wsID, chID, dmID, webhookID, string(status), actorID))
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.ConversationWebhook{}, domain.ErrNotFound
	}
	if err != nil {
		return domain.ConversationWebhook{}, fmt.Errorf("update webhook consent: %w", err)
	}
	action := domain.WebhookAuditConsentRevoked
	if status == domain.WebhookConsentApproved {
		action = domain.WebhookAuditConsentApproved
	}
	if err := insertWebhookAuditTx(ctx, tx, WebhookAuditInput{
		Target: target, WebhookID: hook.ID, ActorID: actorID, Action: action,
	}); err != nil {
		return domain.ConversationWebhook{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return domain.ConversationWebhook{}, fmt.Errorf("commit update consent: %w", err)
	}
	return hook, nil
}

func (s *PGXWebhookStore) DeleteWebhook(ctx context.Context, target domain.WebhookTarget, webhookID, actorID string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin delete webhook: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	wsID, chID, dmID := targetScopeArgs(target)
	const delQuery = `DELETE FROM chat.conversation_webhooks w WHERE w.id = $4::uuid AND ` + targetScopePredicate
	tag, err := tx.Exec(ctx, delQuery, wsID, chID, dmID, webhookID)
	if err != nil {
		return fmt.Errorf("delete webhook: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return domain.ErrNotFound
	}
	if err := insertWebhookAuditTx(ctx, tx, WebhookAuditInput{
		Target: target, WebhookID: webhookID, ActorID: actorID, Action: domain.WebhookAuditDeleted,
	}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (s *PGXWebhookStore) RecordAuditLog(ctx context.Context, input WebhookAuditInput) error {
	return insertWebhookAuditExec(ctx, s.pool, input)
}

func insertWebhookAuditTx(ctx context.Context, tx pgx.Tx, input WebhookAuditInput) error {
	return insertWebhookAuditExec(ctx, tx, input)
}

type sqlExecer interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

func insertWebhookAuditExec(ctx context.Context, execer sqlExecer, input WebhookAuditInput) error {
	summaryJSON, err := json.Marshal(nonNilSummary(input.Summary))
	if err != nil {
		return fmt.Errorf("marshal webhook audit summary: %w", err)
	}
	const query = `
		INSERT INTO chat.webhook_audit_logs (
			workspace_id, channel_id, dm_conversation_id, webhook_id, actor_id, action, summary_json
		)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7::jsonb)`
	_, err = execer.Exec(ctx, query,
		input.Target.WorkspaceID,
		nullableUUID(input.Target.ChannelID),
		nullableUUID(input.Target.DMConversationID),
		input.WebhookID,
		nullableUUID(input.ActorID),
		string(input.Action),
		string(summaryJSON),
	)
	if err != nil {
		return fmt.Errorf("insert webhook audit log: %w", err)
	}
	return nil
}

func nonNilSummary(s map[string]any) map[string]any {
	if s == nil {
		return map[string]any{}
	}
	return s
}

func mapWebhookWriteError(op string, err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && (pgErr.Code == "23514" || pgErr.Code == "23502") {
		return domain.ErrInvalidInput
	}
	return fmt.Errorf("%s: %w", op, err)
}

// CreateIncomingMessage atomically inserts an integration message, its origin
// record and (when ExternalID is non-empty) its idempotency record.
func (s *PGXWebhookStore) CreateIncomingMessage(ctx context.Context, input CreateIncomingMessageInput) (IncomingMessageResult, error) {
	if replayed, found, err := s.checkIncomingReplay(ctx, input.WebhookID, input.ExternalID); err != nil || found {
		return replayed, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return IncomingMessageResult{}, fmt.Errorf("begin incoming message: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	msg, err := insertIncomingMessageTx(ctx, tx, input)
	if err != nil {
		return IncomingMessageResult{}, err
	}
	if err := insertWebhookOriginTx(ctx, tx, msg.ID, input); err != nil {
		return IncomingMessageResult{}, err
	}
	if replayed, ok, err := s.recordIncomingIdempotencyOrReplay(ctx, tx, input, msg.ID); err != nil || ok {
		return replayed, err
	}
	if err := insertWebhookMentionNotificationsTx(ctx, tx, msg, input); err != nil {
		return IncomingMessageResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return IncomingMessageResult{}, fmt.Errorf("commit incoming message: %w", err)
	}
	msg.SenderDisplayName = input.IntegrationName
	msg.SenderAvatarURL = input.IntegrationAvatarURL
	msg.IsIntegration = true
	msg.WebhookAttachments = cloneWebhookAttachments(input.Attachments)
	msg.WebhookMentions = cloneWebhookMentions(input.Mentions)
	return IncomingMessageResult{Message: msg}, nil
}

func (s *PGXWebhookStore) checkIncomingReplay(ctx context.Context, webhookID, externalID string) (IncomingMessageResult, bool, error) {
	if externalID == "" {
		return IncomingMessageResult{}, false, nil
	}
	existing, found, err := s.lookupIncomingReplay(ctx, webhookID, externalID)
	if err != nil || !found {
		return IncomingMessageResult{}, false, err
	}
	return IncomingMessageResult{Message: existing, Replayed: true}, true, nil
}

func (s *PGXWebhookStore) recordIncomingIdempotencyOrReplay(
	ctx context.Context, tx pgx.Tx, input CreateIncomingMessageInput, msgID string,
) (IncomingMessageResult, bool, error) {
	if input.ExternalID == "" {
		return IncomingMessageResult{}, false, nil
	}
	won, err := recordIncomingIdempotencyTx(ctx, tx, input.WebhookID, input.ExternalID, msgID)
	if err != nil || won {
		return IncomingMessageResult{}, false, err
	}
	_ = tx.Rollback(ctx)
	replayed, found, lookupErr := s.checkIncomingReplay(ctx, input.WebhookID, input.ExternalID)
	if lookupErr != nil || !found {
		if lookupErr == nil {
			lookupErr = domain.ErrConflict
		}
		return IncomingMessageResult{}, false, lookupErr
	}
	return replayed, true, nil
}

func (s *PGXWebhookStore) lookupIncomingReplay(ctx context.Context, webhookID, externalID string) (domain.Message, bool, error) {
	query := `
		SELECT ` + listMessageWithQuoteColumns("m", "m.sender_id::text", "q") + `,
		       COALESCE(mwo.attachments_json, '[]'::jsonb),
		       COALESCE(mwo.mentions_json, '[]'::jsonb)
		FROM chat.webhook_incoming_deliveries d
		JOIN chat.messages m ON m.id = d.message_id
		LEFT JOIN auth.users u ON u.id = m.sender_id
		LEFT JOIN chat.message_webhook_origins mwo ON mwo.message_id = m.id` + quotedMessageJoin("m", "q") + `
		WHERE d.webhook_id = $1::uuid AND d.idempotency_key = $2`
	var rawAttachments, rawMentions []byte
	msg, err := scanMessageWithSenderAndQuoteExtra(s.pool.QueryRow(ctx, query, webhookID, externalID), &rawAttachments, &rawMentions)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.Message{}, false, nil
	}
	if err != nil {
		return domain.Message{}, false, fmt.Errorf("lookup incoming replay: %w", err)
	}
	attachments, err := unmarshalWebhookAttachments(rawAttachments)
	if err != nil {
		return domain.Message{}, false, fmt.Errorf("decode replay webhook attachments: %w", err)
	}
	mentions, err := unmarshalWebhookMentions(rawMentions)
	if err != nil {
		return domain.Message{}, false, fmt.Errorf("decode replay webhook mentions: %w", err)
	}
	msg.WebhookAttachments = attachments
	msg.WebhookMentions = mentions
	return msg, true, nil
}

func insertIncomingMessageTx(ctx context.Context, tx pgx.Tx, input CreateIncomingMessageInput) (domain.Message, error) {
	const insertQuery = `
		INSERT INTO chat.messages (
			workspace_id, channel_id, dm_conversation_id, sender_id,
			kind, body_text, body_format, status, priority
		)
		SELECT $1::uuid, $2::uuid, $3::uuid, $4::uuid,
		       'user', $5, 'v2', 'active', 'standard'
		FROM chat.conversation_webhooks w
		JOIN chat.workspaces ws ON ws.id = w.workspace_id AND ws.status = 'active'
		LEFT JOIN chat.channels c ON c.id = w.channel_id AND c.workspace_id = w.workspace_id
		LEFT JOIN chat.dm_conversations dc ON dc.id = w.dm_conversation_id AND dc.workspace_id = w.workspace_id
		WHERE w.id = $4::uuid
		  AND w.workspace_id = $1::uuid
		  AND w.direction = 'incoming'
		  AND w.enabled = true
		  AND w.consent_status IN ('not_required', 'approved')
		  AND ((w.channel_id IS NOT NULL AND w.channel_id = $2::uuid AND c.status = 'active')
		    OR (w.dm_conversation_id IS NOT NULL AND w.dm_conversation_id = $3::uuid AND dc.status = 'active'))
		RETURNING id::text, workspace_id::text,
		          COALESCE(channel_id::text, ''), COALESCE(dm_conversation_id::text, ''),
		          sender_id::text, kind, body_text, body_format, status,
		          COALESCE(parent_message_id::text, ''), COALESCE(forwarded_from_message_id::text, ''),
		          COALESCE(referenced_message_id::text, ''),
		          edited_at, edit_count, deleted_at, created_at, updated_at,
		          link_safety_state, COALESCE(event_type, ''), COALESCE(event_payload, '{}'::jsonb),
		          priority, acknowledgement_required, persistent_notifications`
	var msg domain.Message
	var opt messageOptionals
	row := tx.QueryRow(ctx, insertQuery,
		input.WorkspaceID,
		nullableUUID(input.ChannelID),
		nullableUUID(input.DMConversationID),
		input.WebhookID,
		input.BodyText,
	)
	if err := row.Scan(messageScanTargets(&msg, &opt)...); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return domain.Message{}, domain.ErrNotFound
		}
		return domain.Message{}, mapWebhookWriteError("insert incoming message", err)
	}
	if err := opt.apply(&msg); err != nil {
		return domain.Message{}, err
	}
	return msg, nil
}

func insertWebhookOriginTx(ctx context.Context, tx pgx.Tx, messageID string, input CreateIncomingMessageInput) error {
	meta := input.Metadata
	if meta == nil {
		meta = map[string]string{}
	}
	metaJSON, err := json.Marshal(meta)
	if err != nil {
		return fmt.Errorf("marshal webhook metadata: %w", err)
	}
	attachments := input.Attachments
	if attachments == nil {
		attachments = []domain.WebhookAttachment{}
	}
	attachmentsJSON, err := json.Marshal(attachments)
	if err != nil {
		return fmt.Errorf("marshal webhook attachments: %w", err)
	}
	mentions := input.Mentions
	if mentions == nil {
		mentions = []domain.WebhookMention{}
	}
	mentionsJSON, err := json.Marshal(mentions)
	if err != nil {
		return fmt.Errorf("marshal webhook mentions: %w", err)
	}
	const originQuery = `
		INSERT INTO chat.message_webhook_origins (
			message_id, workspace_id, webhook_id, integration_name, integration_avatar_url, external_id, metadata_json, attachments_json, mentions_json
		)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb)`
	_, err = tx.Exec(ctx, originQuery,
		messageID, input.WorkspaceID, input.WebhookID,
		input.IntegrationName, input.IntegrationAvatarURL, input.ExternalID, string(metaJSON), string(attachmentsJSON), string(mentionsJSON),
	)
	if err != nil {
		return fmt.Errorf("insert message webhook origin: %w", err)
	}
	return nil
}

// ResolveIncomingMentionMembers returns active conversation members resolved by
// canonical user ID and lowercase email, and reports whether the target
// conversation supports @all mentions (channels and group DMs; never 1:1 DMs).
func (s *PGXWebhookStore) ResolveIncomingMentionMembers(
	ctx context.Context, target domain.WebhookTarget, candidates domain.WebhookMentionCandidates,
) (domain.WebhookMentionDirectory, bool, error) {
	dir := domain.WebhookMentionDirectory{
		ByUserID: make(map[string]string, len(candidates.UserIDs)),
		ByEmail:  make(map[string]domain.WebhookMentionMember, len(candidates.Emails)),
	}
	if target.ChannelID != "" {
		return s.resolveChannelMentionMembers(ctx, target.WorkspaceID, target.ChannelID, candidates, dir)
	}
	return s.resolveDMMentionMembers(ctx, target.WorkspaceID, target.DMConversationID, candidates, dir)
}

func (s *PGXWebhookStore) resolveChannelMentionMembers(
	ctx context.Context, workspaceID, channelID string, candidates domain.WebhookMentionCandidates, dir domain.WebhookMentionDirectory,
) (domain.WebhookMentionDirectory, bool, error) {
	if len(candidates.UserIDs) > 0 {
		const idQuery = `
			SELECT u.id::text, u.display_name
			FROM unnest($3::text[]) AS ids(id)
			JOIN chat.channel_members cm
			  ON cm.channel_id = $2::uuid AND cm.user_id = ids.id::uuid
			JOIN chat.channels c
			  ON c.id = cm.channel_id AND c.workspace_id = $1::uuid AND c.status = 'active'
			JOIN chat.workspace_members wm
			  ON wm.workspace_id = c.workspace_id AND wm.user_id = cm.user_id AND wm.status = 'active'
			JOIN auth.users u
			  ON u.id = cm.user_id AND u.status = 'active' AND u.deleted_at IS NULL`
		if err := s.scanMentionMembers(ctx, idQuery, dir.ByUserID, workspaceID, channelID, candidates.UserIDs); err != nil {
			return domain.WebhookMentionDirectory{}, false, fmt.Errorf("resolve channel webhook mention members: %w", err)
		}
	}
	if len(candidates.Emails) > 0 {
		const emailQuery = `
			SELECT u.id::text, u.display_name, LOWER(u.email::text)
			FROM unnest($3::text[]) AS emails(email)
			JOIN auth.users u
			  ON u.email = emails.email::citext AND u.status = 'active' AND u.deleted_at IS NULL
			JOIN chat.channel_members cm
			  ON cm.channel_id = $2::uuid AND cm.user_id = u.id
			JOIN chat.channels c
			  ON c.id = cm.channel_id AND c.workspace_id = $1::uuid AND c.status = 'active'
			JOIN chat.workspace_members wm
			  ON wm.workspace_id = c.workspace_id AND wm.user_id = cm.user_id AND wm.status = 'active'`
		if err := s.scanMentionEmailMembers(ctx, emailQuery, dir.ByEmail, workspaceID, channelID, candidates.Emails); err != nil {
			return domain.WebhookMentionDirectory{}, false, fmt.Errorf("resolve channel webhook mention emails: %w", err)
		}
	}
	return dir, true, nil
}

func (s *PGXWebhookStore) resolveDMMentionMembers(
	ctx context.Context, workspaceID, dmID string, candidates domain.WebhookMentionCandidates, dir domain.WebhookMentionDirectory,
) (domain.WebhookMentionDirectory, bool, error) {
	const typeQuery = `
		SELECT dc.type
		FROM chat.dm_conversations dc
		JOIN chat.workspaces ws ON ws.id = dc.workspace_id AND ws.status = 'active'
		WHERE dc.id = $2::uuid AND dc.workspace_id = $1::uuid AND dc.status = 'active'`
	var dmType string
	err := s.pool.QueryRow(ctx, typeQuery, workspaceID, dmID).Scan(&dmType)
	if errors.Is(err, pgx.ErrNoRows) {
		return dir, false, nil
	}
	if err != nil {
		return domain.WebhookMentionDirectory{}, false, fmt.Errorf("resolve dm type for webhook mentions: %w", err)
	}
	allowAllEligible := dmType == string(domain.DMConversationTypeGroup)
	if len(candidates.UserIDs) > 0 {
		const idQuery = `
			SELECT u.id::text, u.display_name
			FROM unnest($3::text[]) AS ids(id)
			JOIN chat.dm_members dm
			  ON dm.conversation_id = $2::uuid AND dm.user_id = ids.id::uuid AND dm.status = 'active'
			JOIN chat.dm_conversations dc
			  ON dc.id = dm.conversation_id AND dc.workspace_id = $1::uuid AND dc.status = 'active'
			JOIN chat.workspace_members wm
			  ON wm.workspace_id = dc.workspace_id AND wm.user_id = dm.user_id AND wm.status = 'active'
			JOIN auth.users u
			  ON u.id = dm.user_id AND u.status = 'active' AND u.deleted_at IS NULL`
		if err := s.scanMentionMembers(ctx, idQuery, dir.ByUserID, workspaceID, dmID, candidates.UserIDs); err != nil {
			return domain.WebhookMentionDirectory{}, false, fmt.Errorf("resolve dm webhook mention members: %w", err)
		}
	}
	if len(candidates.Emails) > 0 {
		const emailQuery = `
			SELECT u.id::text, u.display_name, LOWER(u.email::text)
			FROM unnest($3::text[]) AS emails(email)
			JOIN auth.users u
			  ON u.email = emails.email::citext AND u.status = 'active' AND u.deleted_at IS NULL
			JOIN chat.dm_members dm
			  ON dm.conversation_id = $2::uuid AND dm.user_id = u.id AND dm.status = 'active'
			JOIN chat.dm_conversations dc
			  ON dc.id = dm.conversation_id AND dc.workspace_id = $1::uuid AND dc.status = 'active'
			JOIN chat.workspace_members wm
			  ON wm.workspace_id = dc.workspace_id AND wm.user_id = dm.user_id AND wm.status = 'active'`
		if err := s.scanMentionEmailMembers(ctx, emailQuery, dir.ByEmail, workspaceID, dmID, candidates.Emails); err != nil {
			return domain.WebhookMentionDirectory{}, false, fmt.Errorf("resolve dm webhook mention emails: %w", err)
		}
	}
	return dir, allowAllEligible, nil
}

func (s *PGXWebhookStore) scanMentionMembers(
	ctx context.Context, query string, members map[string]string, workspaceID, targetID string, userIDs []string,
) error {
	rows, err := s.pool.Query(ctx, query, workspaceID, targetID, userIDs)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var userID, displayName string
		if scanErr := rows.Scan(&userID, &displayName); scanErr != nil {
			return scanErr
		}
		members[userID] = displayName
	}
	return rows.Err()
}

func (s *PGXWebhookStore) scanMentionEmailMembers(
	ctx context.Context, query string, byEmail map[string]domain.WebhookMentionMember, workspaceID, targetID string, emails []string,
) error {
	rows, err := s.pool.Query(ctx, query, workspaceID, targetID, emails)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var userID, displayName, email string
		if scanErr := rows.Scan(&userID, &displayName, &email); scanErr != nil {
			return scanErr
		}
		byEmail[email] = domain.WebhookMentionMember{
			UserID:      userID,
			DisplayName: displayName,
		}
	}
	return rows.Err()
}

func insertWebhookMentionNotificationsTx(
	ctx context.Context, tx pgx.Tx, msg domain.Message, input CreateIncomingMessageInput,
) error {
	if len(input.Mentions) == 0 && !input.MentionAll {
		return nil
	}
	userIDs := make([]string, 0, len(input.Mentions))
	for _, m := range input.Mentions {
		if m.Type == "user" {
			userIDs = append(userIDs, m.ID)
		}
	}
	if len(userIDs) == 0 && !input.MentionAll {
		return nil
	}
	query := `
		WITH explicit_users AS (
			SELECT DISTINCT ids.id::uuid AS user_id
			FROM unnest($6::text[]) AS ids(id)
		),
		authorized_explicit AS (
			SELECT cm.user_id
			FROM explicit_users eu
			JOIN chat.channel_members cm
			  ON cm.channel_id = $2::uuid AND cm.user_id = eu.user_id
			JOIN chat.channels c
			  ON c.id = cm.channel_id AND c.workspace_id = $1::uuid AND c.status = 'active'
			JOIN chat.workspace_members wm
			  ON wm.workspace_id = c.workspace_id AND wm.user_id = cm.user_id AND wm.status = 'active'
			JOIN auth.users u
			  ON u.id = cm.user_id AND u.status = 'active' AND u.deleted_at IS NULL
			WHERE $2::uuid IS NOT NULL
			UNION
			SELECT dm.user_id
			FROM explicit_users eu
			JOIN chat.dm_members dm
			  ON dm.conversation_id = $3::uuid AND dm.user_id = eu.user_id AND dm.status = 'active'
			JOIN chat.dm_conversations dc
			  ON dc.id = dm.conversation_id AND dc.workspace_id = $1::uuid AND dc.status = 'active'
			JOIN chat.workspace_members wm
			  ON wm.workspace_id = dc.workspace_id AND wm.user_id = dm.user_id AND wm.status = 'active'
			JOIN auth.users u
			  ON u.id = dm.user_id AND u.status = 'active' AND u.deleted_at IS NULL
			WHERE $3::uuid IS NOT NULL
		),
		all_recipients AS (
			SELECT recipient_id AS user_id
			FROM (
				SELECT cm.user_id AS recipient_id
				FROM chat.channel_members cm
				JOIN chat.channels c
				  ON c.id = cm.channel_id AND c.workspace_id = $1::uuid AND c.status = 'active'
				JOIN chat.workspace_members wm
				  ON wm.workspace_id = c.workspace_id AND wm.user_id = cm.user_id AND wm.status = 'active'
				JOIN auth.users u
				  ON u.id = cm.user_id AND u.status = 'active' AND u.deleted_at IS NULL
				WHERE $7::boolean
				  AND $2::uuid IS NOT NULL
				  AND cm.channel_id = $2::uuid
				UNION ALL
				SELECT dm.user_id AS recipient_id
				FROM chat.dm_members dm
				JOIN chat.dm_conversations dc
				  ON dc.id = dm.conversation_id AND dc.workspace_id = $1::uuid AND dc.type = 'group' AND dc.status = 'active'
				JOIN chat.workspace_members wm
				  ON wm.workspace_id = dc.workspace_id AND wm.user_id = dm.user_id AND wm.status = 'active'
				JOIN auth.users u
				  ON u.id = dm.user_id AND u.status = 'active' AND u.deleted_at IS NULL
				WHERE $7::boolean
				  AND $3::uuid IS NOT NULL
				  AND dm.conversation_id = $3::uuid
				  AND dm.status = 'active'
			) eligible
			ORDER BY recipient_id
			LIMIT $8::int
		),
		recipients AS (
			SELECT user_id FROM authorized_explicit
			UNION
			SELECT user_id FROM all_recipients
		)
		INSERT INTO chat.notification_outbox
			(workspace_id, message_id, recipient_user_id, kind, status,
			 source_type, occurred_at, priority, origin, dedupe_key)
		SELECT $1::uuid, $4::uuid, r.user_id, 'mention', 'pending',
		       'message', $5::timestamptz, 'high', 'live',
		       ` + notificationevent.MessageDedupeKeySQL("$4::uuid", "'mention'") + `
		FROM recipients r
		ON CONFLICT DO NOTHING`
	if _, err := tx.Exec(ctx, query,
		input.WorkspaceID,
		nullableUUID(input.ChannelID),
		nullableUUID(input.DMConversationID),
		msg.ID,
		msg.CreatedAt,
		userIDs,
		input.MentionAll,
		domain.MaxWebhookAllMentionRecipients,
	); err != nil {
		return fmt.Errorf("insert webhook mention notifications: %w", err)
	}
	return nil
}

// ListWebhookAttachments returns structured rich cards stored for integration
// messages in workspaceID. Non-integration messages and cards with empty lists
// are omitted from the returned map.
func (s *PGXWebhookStore) ListWebhookAttachments(ctx context.Context, workspaceID string, messageIDs []string) (map[string][]domain.WebhookAttachment, error) {
	if len(messageIDs) == 0 {
		return map[string][]domain.WebhookAttachment{}, nil
	}
	const query = `
		SELECT message_id::text, attachments_json
		FROM chat.message_webhook_origins
		WHERE workspace_id = $1::uuid
		  AND message_id = ANY($2::uuid[])`
	rows, err := s.pool.Query(ctx, query, workspaceID, messageIDs)
	if err != nil {
		return nil, fmt.Errorf("list webhook attachments: %w", err)
	}
	defer rows.Close()
	out := make(map[string][]domain.WebhookAttachment, len(messageIDs))
	for rows.Next() {
		var messageID string
		var raw []byte
		if err := rows.Scan(&messageID, &raw); err != nil {
			return nil, fmt.Errorf("scan webhook attachment: %w", err)
		}
		attachments, err := unmarshalWebhookAttachments(raw)
		if err != nil {
			return nil, fmt.Errorf("decode webhook attachments: %w", err)
		}
		if len(attachments) > 0 {
			out[messageID] = attachments
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate webhook attachments: %w", err)
	}
	return out, nil
}

func unmarshalWebhookAttachments(raw []byte) ([]domain.WebhookAttachment, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var attachments []domain.WebhookAttachment
	if err := json.Unmarshal(raw, &attachments); err != nil {
		return nil, err
	}
	if len(attachments) == 0 {
		return nil, nil
	}
	return attachments, nil
}

func cloneWebhookAttachments(src []domain.WebhookAttachment) []domain.WebhookAttachment {
	if len(src) == 0 {
		return nil
	}
	out := make([]domain.WebhookAttachment, len(src))
	for i, item := range src {
		out[i] = item
		if len(item.Fields) > 0 {
			out[i].Fields = append([]domain.WebhookAttachmentField(nil), item.Fields...)
		}
		if len(item.Actions) > 0 {
			out[i].Actions = append([]domain.WebhookAttachmentAction(nil), item.Actions...)
		}
	}
	return out
}

// ListWebhookMentions returns server-validated mentions stored for integration
// messages in workspaceID.
func (s *PGXWebhookStore) ListWebhookMentions(ctx context.Context, workspaceID string, messageIDs []string) (map[string][]domain.WebhookMention, error) {
	if len(messageIDs) == 0 {
		return map[string][]domain.WebhookMention{}, nil
	}
	const query = `
		SELECT message_id::text, mentions_json
		FROM chat.message_webhook_origins
		WHERE workspace_id = $1::uuid
		  AND message_id = ANY($2::uuid[])`
	rows, err := s.pool.Query(ctx, query, workspaceID, messageIDs)
	if err != nil {
		return nil, fmt.Errorf("list webhook mentions: %w", err)
	}
	defer rows.Close()
	out := make(map[string][]domain.WebhookMention, len(messageIDs))
	for rows.Next() {
		var messageID string
		var raw []byte
		if err := rows.Scan(&messageID, &raw); err != nil {
			return nil, fmt.Errorf("scan webhook mention: %w", err)
		}
		mentions, err := unmarshalWebhookMentions(raw)
		if err != nil {
			return nil, fmt.Errorf("decode webhook mentions: %w", err)
		}
		if len(mentions) > 0 {
			out[messageID] = mentions
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate webhook mentions: %w", err)
	}
	return out, nil
}

func unmarshalWebhookMentions(raw []byte) ([]domain.WebhookMention, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var mentions []domain.WebhookMention
	if err := json.Unmarshal(raw, &mentions); err != nil {
		return nil, err
	}
	if len(mentions) == 0 {
		return nil, nil
	}
	return mentions, nil
}

func cloneWebhookMentions(src []domain.WebhookMention) []domain.WebhookMention {
	if len(src) == 0 {
		return nil
	}
	return append([]domain.WebhookMention(nil), src...)
}

func recordIncomingIdempotencyTx(ctx context.Context, tx pgx.Tx, webhookID, externalID, messageID string) (bool, error) {
	const idempQuery = `
		INSERT INTO chat.webhook_incoming_deliveries (webhook_id, idempotency_key, message_id)
		VALUES ($1::uuid, $2, $3::uuid)
		ON CONFLICT (webhook_id, idempotency_key) DO NOTHING`
	tag, err := tx.Exec(ctx, idempQuery, webhookID, externalID, messageID)
	if err != nil {
		return false, fmt.Errorf("insert webhook idempotency key: %w", err)
	}
	return tag.RowsAffected() == 1, nil
}

// EnqueueEvent queues outgoing deliveries for every active, consented webhook on
// the target conversation that subscribes to EventType. Events about messages
// written by an incoming webhook are skipped to prevent integration loops.
func (s *PGXWebhookStore) EnqueueEvent(ctx context.Context, input EnqueueWebhookEventInput) (int, error) {
	payloadBytes, err := json.Marshal(input.Envelope)
	if err != nil {
		return 0, fmt.Errorf("marshal outgoing webhook envelope: %w", err)
	}
	const query = `
		INSERT INTO chat.webhook_outbox_events (
			event_id, webhook_id, workspace_id, event_type, payload_json, max_attempts
		)
		SELECT $4, w.id, w.workspace_id, $5, $6::jsonb, $8
		FROM chat.conversation_webhooks w
		WHERE ` + targetScopePredicate + `
		  AND w.direction = 'outgoing'
		  AND w.enabled = true
		  AND w.health_status <> 'auto_disabled'
		  AND w.consent_status IN ('not_required', 'approved')
		  AND $5 = ANY(w.events)
		  AND ($7::uuid IS NULL OR NOT EXISTS (
		      SELECT 1 FROM chat.message_webhook_origins mwo WHERE mwo.message_id = $7::uuid
		  ))
		ON CONFLICT (webhook_id, event_id) DO NOTHING`
	tag, err := s.pool.Exec(ctx, query,
		input.WorkspaceID,
		nullableUUID(input.ChannelID),
		nullableUUID(input.DMConversationID),
		input.EventID,
		string(input.EventType),
		string(payloadBytes),
		nullableUUID(input.OriginMessageID),
		domain.WebhookMaxAttempts,
	)
	if err != nil {
		return 0, fmt.Errorf("enqueue outgoing webhook event: %w", err)
	}
	return int(tag.RowsAffected()), nil
}

// ClaimDueOutboxEvents atomically claims up to limit deliveries due now. A
// processing row stale for more than two minutes is reclaimed so a crashed
// worker does not strand an event.
func (s *PGXWebhookStore) ClaimDueOutboxEvents(ctx context.Context, limit int) ([]OutboxDeliveryTask, error) {
	if limit <= 0 {
		limit = 20
	}
	const query = `
		WITH due AS (
			SELECT e.id
			FROM chat.webhook_outbox_events e
			JOIN chat.conversation_webhooks w ON w.id = e.webhook_id
			WHERE w.direction = 'outgoing'
			  AND w.enabled = true
			  AND w.health_status <> 'auto_disabled'
			  AND w.consent_status IN ('not_required', 'approved')
			  AND ((e.status = 'pending' AND e.next_attempt_at <= now())
			    OR (e.status = 'processing' AND e.claimed_at < now() - interval '2 minutes'))
			ORDER BY e.next_attempt_at ASC, e.created_at ASC
			LIMIT $1
			FOR UPDATE OF e SKIP LOCKED
		),
		claimed AS (
			UPDATE chat.webhook_outbox_events e
			SET status = 'processing',
			    claimed_at = now(),
			    updated_at = now()
			FROM due
			WHERE e.id = due.id
			RETURNING e.id, e.event_id, e.webhook_id, e.workspace_id, e.event_type,
			          e.payload_json, e.attempt_count, e.max_attempts, e.created_at
		)
		SELECT c.id::text, c.event_id, c.webhook_id::text, c.workspace_id::text, c.event_type,
		       w.target_url, w.signing_key_envelope, c.payload_json,
		       c.attempt_count, c.max_attempts, c.created_at
		FROM claimed c
		JOIN chat.conversation_webhooks w ON w.id = c.webhook_id`

	rows, err := s.pool.Query(ctx, query, limit)
	if err != nil {
		return nil, fmt.Errorf("claim webhook outbox events: %w", err)
	}
	defer rows.Close()
	tasks := make([]OutboxDeliveryTask, 0)
	for rows.Next() {
		var task OutboxDeliveryTask
		if scanErr := rows.Scan(
			&task.OutboxID, &task.EventID, &task.WebhookID, &task.WorkspaceID,
			(*string)(&task.EventType), &task.TargetURL, &task.SigningKeyEnvelope,
			&task.PayloadJSON, &task.AttemptCount, &task.MaxAttempts, &task.CreatedAt,
		); scanErr != nil {
			return nil, fmt.Errorf("scan claimed webhook event: %w", scanErr)
		}
		tasks = append(tasks, task)
	}
	return tasks, rows.Err()
}

// RecordOutboxDeliveryOutcome updates the outbox row and the webhook's health
// atomically, disabling the webhook and writing an audit row if consecutive
// failures reach WebhookAutoDisableFailures.
func (s *PGXWebhookStore) RecordOutboxDeliveryOutcome(ctx context.Context, outcome OutboxDeliveryOutcome) (bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, fmt.Errorf("begin record webhook outcome: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if err := updateOutboxRowTx(ctx, tx, outcome); err != nil {
		return false, err
	}
	autoDisabled, err := updateWebhookHealthTx(ctx, tx, outcome)
	if err != nil {
		return false, err
	}
	if autoDisabled {
		if err := insertWebhookAuditTx(ctx, tx, WebhookAuditInput{
			Target:    outcome.Target,
			WebhookID: outcome.WebhookID,
			Action:    domain.WebhookAuditAutoDisabled,
			Summary:   map[string]any{"threshold": domain.WebhookAutoDisableFailures},
		}); err != nil {
			return false, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("commit record webhook outcome: %w", err)
	}
	return autoDisabled, nil
}

func updateOutboxRowTx(ctx context.Context, tx pgx.Tx, outcome OutboxDeliveryOutcome) error {
	var nextAttempt *time.Time
	var deliveredAt *time.Time
	now := time.Now().UTC()
	switch outcome.Status {
	case "pending":
		t := outcome.NextAttemptAt
		nextAttempt = &t
	case "delivered":
		deliveredAt = &now
	}
	const query = `
		UPDATE chat.webhook_outbox_events
		SET status = $2,
		    attempt_count = $3,
		    next_attempt_at = COALESCE($4, next_attempt_at),
		    last_status_code = $5,
		    last_error = $6,
		    last_latency_ms = $7,
		    delivered_at = COALESCE($8, delivered_at),
		    updated_at = now()
		WHERE id = $1::uuid`
	if _, err := tx.Exec(ctx, query,
		outcome.OutboxID, outcome.Status, outcome.AttemptCount, nextAttempt,
		outcome.StatusCode, outcome.ErrorText, outcome.LatencyMs, deliveredAt,
	); err != nil {
		return fmt.Errorf("update webhook outbox event: %w", err)
	}
	return nil
}

func updateWebhookHealthTx(ctx context.Context, tx pgx.Tx, outcome OutboxDeliveryOutcome) (bool, error) {
	var nextRetry *time.Time
	if outcome.Status == "pending" {
		t := outcome.NextAttemptAt
		nextRetry = &t
	}
	const query = `
		UPDATE chat.conversation_webhooks
		SET last_delivery_at = now(),
		    last_delivery_status = $2,
		    last_delivery_error = $3,
		    next_retry_at = $4,
		    consecutive_failures = CASE WHEN $5 THEN 0 ELSE consecutive_failures + 1 END,
		    health_status = CASE
		        WHEN $5 THEN 'active'
		        WHEN consecutive_failures + 1 >= $6 THEN 'auto_disabled'
		        ELSE 'failing'
		    END,
		    enabled = CASE
		        WHEN NOT $5 AND consecutive_failures + 1 >= $6 THEN false
		        ELSE enabled
		    END,
		    updated_at = now()
		WHERE id = $1::uuid
		RETURNING (NOT $5 AND consecutive_failures + 1 >= $6)`
	var autoDisabled bool
	err := tx.QueryRow(ctx, query,
		outcome.WebhookID, outcome.StatusCode, outcome.ErrorText,
		nextRetry, outcome.ResetFailures, domain.WebhookAutoDisableFailures,
	).Scan(&autoDisabled)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("update webhook health: %w", err)
	}
	return autoDisabled, nil
}

func (s *PGXWebhookStore) RecordManualTestResult(ctx context.Context, target domain.WebhookTarget, webhookID, actorID string, status int, errText string, latencyMs int) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin manual test record: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var statusPtr *int
	if status > 0 {
		statusPtr = &status
	}
	wsID, chID, dmID := targetScopeArgs(target)
	const updateQuery = `
		UPDATE chat.conversation_webhooks w
		SET last_delivery_at = now(),
		    last_delivery_status = $5,
		    last_delivery_error = $6,
		    updated_at = now()
		WHERE w.id = $4::uuid AND ` + targetScopePredicate
	if _, err := tx.Exec(ctx, updateQuery, wsID, chID, dmID, webhookID, statusPtr, errText); err != nil {
		return fmt.Errorf("update webhook manual test: %w", err)
	}
	if err := insertWebhookAuditTx(ctx, tx, WebhookAuditInput{
		Target: target, WebhookID: webhookID, ActorID: actorID,
		Action:  domain.WebhookAuditTested,
		Summary: map[string]any{"status_code": status, "latency_ms": latencyMs, "error": errText},
	}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (s *PGXWebhookStore) OutboxStats(ctx context.Context) (WebhookOutboxStats, error) {
	const query = `
		SELECT
			(SELECT count(*) FROM chat.conversation_webhooks WHERE enabled = true AND health_status <> 'auto_disabled'),
			(SELECT count(*) FROM chat.webhook_outbox_events WHERE status IN ('pending', 'processing')),
			COALESCE((SELECT EXTRACT(EPOCH FROM (now() - min(created_at))) FROM chat.webhook_outbox_events WHERE status IN ('pending', 'processing')), 0)`
	var stats WebhookOutboxStats
	if err := s.pool.QueryRow(ctx, query).Scan(&stats.ActiveWebhooks, &stats.PendingEvents, &stats.OldestPendingAgeSeconds); err != nil {
		return WebhookOutboxStats{}, fmt.Errorf("query webhook outbox stats: %w", err)
	}
	return stats, nil
}
