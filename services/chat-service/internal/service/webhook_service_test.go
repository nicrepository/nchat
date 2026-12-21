package service

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/nicrepository/nchat/libs/go/platform/notificationevent"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

type fakeWebhookStore struct {
	mu          sync.Mutex
	actors      map[string]domain.WebhookActor
	hooks       map[string]domain.ConversationWebhook
	credHashes  map[string]string
	envelopes   map[string]string
	idemp       map[string]domain.Message
	members     map[string]map[string]string
	emails      map[string]map[string]domain.WebhookMentionMember
	mentionErr  error
	dmTypes     map[string]domain.DMConversationType
	outbox      []storage.EnqueueWebhookEventInput
	claimed     []storage.OutboxDeliveryTask
	outcomes    []storage.OutboxDeliveryOutcome
	audits      []storage.WebhookAuditInput
	autoDisable bool
}

func newFakeWebhookStore() *fakeWebhookStore {
	return &fakeWebhookStore{
		actors:     make(map[string]domain.WebhookActor),
		hooks:      make(map[string]domain.ConversationWebhook),
		credHashes: make(map[string]string),
		envelopes:  make(map[string]string),
		idemp:      make(map[string]domain.Message),
		members:    make(map[string]map[string]string),
		emails:     make(map[string]map[string]domain.WebhookMentionMember),
		dmTypes:    make(map[string]domain.DMConversationType),
	}
}

func actorKey(target domain.WebhookTarget, userID string) string {
	return target.WorkspaceID + ":" + target.ID() + ":" + userID
}

func (f *fakeWebhookStore) ResolveActor(_ context.Context, target domain.WebhookTarget, userID string) (domain.WebhookActor, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	a, ok := f.actors[actorKey(target, userID)]
	if !ok {
		return domain.WebhookActor{}, domain.ErrNotFound
	}
	return a, nil
}

func (f *fakeWebhookStore) ListByConversation(_ context.Context, target domain.WebhookTarget) ([]domain.ConversationWebhook, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]domain.ConversationWebhook, 0)
	for _, h := range f.hooks {
		if h.Target == target {
			out = append(out, h)
		}
	}
	return out, nil
}

func (f *fakeWebhookStore) GetByIDInConversation(_ context.Context, target domain.WebhookTarget, webhookID string) (domain.ConversationWebhook, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	h, ok := f.hooks[webhookID]
	if !ok || h.Target != target {
		return domain.ConversationWebhook{}, domain.ErrNotFound
	}
	return h, nil
}

func (f *fakeWebhookStore) GetOutgoingForTest(_ context.Context, target domain.WebhookTarget, webhookID string) (storage.OutgoingWebhookTestRecord, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	h, ok := f.hooks[webhookID]
	if !ok || h.Target != target || h.Direction != domain.WebhookDirectionOutgoing {
		return storage.OutgoingWebhookTestRecord{}, domain.ErrNotFound
	}
	return storage.OutgoingWebhookTestRecord{Webhook: h, SigningKeyEnvelope: f.envelopes[webhookID]}, nil
}

func (f *fakeWebhookStore) GetIncomingRecord(_ context.Context, webhookID string) (storage.IncomingWebhookRecord, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	h, ok := f.hooks[webhookID]
	if !ok || h.Direction != domain.WebhookDirectionIncoming {
		return storage.IncomingWebhookRecord{}, domain.ErrNotFound
	}
	return storage.IncomingWebhookRecord{Webhook: h, CredentialHash: f.credHashes[webhookID]}, nil
}

func (f *fakeWebhookStore) CreateWebhook(_ context.Context, input storage.CreateWebhookRecord) (domain.ConversationWebhook, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	h := domain.ConversationWebhook{
		ID: input.ID, Target: input.Target, Direction: input.Direction,
		Name: input.Name, AvatarURL: input.AvatarURL, TargetURL: input.TargetURL,
		Events: input.Events, CredentialHint: input.CredentialHint,
		Enabled: true, AllowMassMentions: input.AllowMassMentions, ConsentStatus: input.ConsentStatus,
		Health: domain.WebhookHealthActive, CreatedBy: input.CreatedBy,
	}
	f.hooks[h.ID] = h
	if input.CredentialHash != "" {
		f.credHashes[h.ID] = input.CredentialHash
	}
	if input.SigningKeyEnvelope != "" {
		f.envelopes[h.ID] = input.SigningKeyEnvelope
	}
	f.audits = append(f.audits, storage.WebhookAuditInput{Target: input.Target, WebhookID: h.ID, ActorID: input.CreatedBy, Action: domain.WebhookAuditCreated})
	return h, nil
}

func (f *fakeWebhookStore) UpdateWebhook(_ context.Context, input storage.UpdateWebhookRecord) (domain.ConversationWebhook, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	h, ok := f.hooks[input.WebhookID]
	if !ok || h.Target != input.Target {
		return domain.ConversationWebhook{}, domain.ErrNotFound
	}
	h.Name, h.AvatarURL, h.TargetURL = input.Name, input.AvatarURL, input.TargetURL
	h.Events, h.Enabled, h.AllowMassMentions, h.ConsentStatus = input.Events, input.Enabled, input.AllowMassMentions, input.ConsentStatus
	if input.ResetHealth {
		h.Health, h.ConsecutiveFailures, h.LastDeliveryError = domain.WebhookHealthActive, 0, ""
	}
	f.hooks[h.ID] = h
	f.audits = append(f.audits, storage.WebhookAuditInput{Target: input.Target, WebhookID: h.ID, ActorID: input.ActorID, Action: input.AuditAction})
	return h, nil
}

func (f *fakeWebhookStore) RotateSecret(_ context.Context, target domain.WebhookTarget, webhookID, actorID, credHash, keyEnvelope, hint string) (domain.ConversationWebhook, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	h, ok := f.hooks[webhookID]
	if !ok || h.Target != target {
		return domain.ConversationWebhook{}, domain.ErrNotFound
	}
	if h.Direction == domain.WebhookDirectionIncoming {
		f.credHashes[webhookID] = credHash
	} else {
		f.envelopes[webhookID] = keyEnvelope
	}
	h.CredentialHint = hint
	f.hooks[webhookID] = h
	f.audits = append(f.audits, storage.WebhookAuditInput{Target: target, WebhookID: webhookID, ActorID: actorID, Action: domain.WebhookAuditSecretRotated})
	return h, nil
}

func (f *fakeWebhookStore) UpdateConsent(_ context.Context, target domain.WebhookTarget, webhookID, actorID string, status domain.WebhookConsentStatus) (domain.ConversationWebhook, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	h, ok := f.hooks[webhookID]
	if !ok || h.Target != target || (status == domain.WebhookConsentApproved && h.CreatedBy == actorID) {
		return domain.ConversationWebhook{}, domain.ErrNotFound
	}
	h.ConsentStatus, h.ConsentedBy = status, actorID
	f.hooks[webhookID] = h
	return h, nil
}

func (f *fakeWebhookStore) DeleteWebhook(_ context.Context, target domain.WebhookTarget, webhookID, actorID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	h, ok := f.hooks[webhookID]
	if !ok || h.Target != target {
		return domain.ErrNotFound
	}
	delete(f.hooks, webhookID)
	f.audits = append(f.audits, storage.WebhookAuditInput{Target: target, WebhookID: webhookID, ActorID: actorID, Action: domain.WebhookAuditDeleted})
	return nil
}

func (f *fakeWebhookStore) RecordAuditLog(_ context.Context, input storage.WebhookAuditInput) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.audits = append(f.audits, input)
	return nil
}

func (f *fakeWebhookStore) CreateIncomingMessage(_ context.Context, input storage.CreateIncomingMessageInput) (storage.IncomingMessageResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if input.ExternalID != "" {
		if existing, ok := f.idemp[input.WebhookID+":"+input.ExternalID]; ok {
			return storage.IncomingMessageResult{Message: existing, Replayed: true}, nil
		}
	}
	msg := domain.Message{
		ID:                 "msg-" + input.WebhookID + "-" + input.ExternalID,
		WorkspaceID:        input.WorkspaceID,
		ChannelID:          input.ChannelID,
		DMConversationID:   input.DMConversationID,
		SenderID:           input.WebhookID,
		SenderDisplayName:  input.IntegrationName,
		SenderAvatarURL:    input.IntegrationAvatarURL,
		IsIntegration:      true,
		WebhookAttachments: input.Attachments,
		WebhookMentions:    input.Mentions,
		Kind:               domain.MessageKindUser,
		BodyText:           input.BodyText,
		BodyFormat:         domain.MessageBodyFormatV2,
		Status:             domain.MessageStatusActive,
	}
	if input.ExternalID != "" {
		f.idemp[input.WebhookID+":"+input.ExternalID] = msg
	}
	return storage.IncomingMessageResult{Message: msg}, nil
}

func (f *fakeWebhookStore) ListWebhookAttachments(_ context.Context, _ string, messageIDs []string) (map[string][]domain.WebhookAttachment, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make(map[string][]domain.WebhookAttachment)
	for _, msg := range f.idemp {
		for _, id := range messageIDs {
			if msg.ID == id && len(msg.WebhookAttachments) > 0 {
				out[id] = msg.WebhookAttachments
			}
		}
	}
	return out, nil
}

func (f *fakeWebhookStore) ResolveIncomingMentionMembers(_ context.Context, target domain.WebhookTarget, candidates domain.WebhookMentionCandidates) (domain.WebhookMentionDirectory, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.mentionErr != nil {
		return domain.WebhookMentionDirectory{}, false, f.mentionErr
	}
	allowAll := true
	if target.DMConversationID != "" {
		allowAll = f.dmTypes[target.DMConversationID] == domain.DMConversationTypeGroup
	}
	convMembers := f.members[target.WorkspaceID+":"+target.ID()]
	convEmails := f.emails[target.WorkspaceID+":"+target.ID()]
	dir := domain.WebhookMentionDirectory{
		ByUserID: make(map[string]string, len(candidates.UserIDs)),
		ByEmail:  make(map[string]domain.WebhookMentionMember, len(candidates.Emails)),
	}
	for _, id := range candidates.UserIDs {
		if name, ok := convMembers[id]; ok {
			dir.ByUserID[id] = name
		}
	}
	for _, email := range candidates.Emails {
		if member, ok := convEmails[email]; ok {
			dir.ByEmail[email] = member
		}
	}
	return dir, allowAll, nil
}

func (f *fakeWebhookStore) ListWebhookMentions(_ context.Context, _ string, messageIDs []string) (map[string][]domain.WebhookMention, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make(map[string][]domain.WebhookMention)
	for _, msg := range f.idemp {
		for _, id := range messageIDs {
			if msg.ID == id && len(msg.WebhookMentions) > 0 {
				out[id] = msg.WebhookMentions
			}
		}
	}
	return out, nil
}

func (f *fakeWebhookStore) EnqueueEvent(_ context.Context, input storage.EnqueueWebhookEventInput) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.outbox = append(f.outbox, input)
	return 1, nil
}

func (f *fakeWebhookStore) ClaimDueOutboxEvents(_ context.Context, _ int) ([]storage.OutboxDeliveryTask, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := f.claimed
	f.claimed = nil
	return out, nil
}

func (f *fakeWebhookStore) RecordOutboxDeliveryOutcome(_ context.Context, outcome storage.OutboxDeliveryOutcome) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.outcomes = append(f.outcomes, outcome)
	return f.autoDisable, nil
}

func (f *fakeWebhookStore) RecordManualTestResult(_ context.Context, target domain.WebhookTarget, webhookID, actorID string, status int, errText string, _ int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if h, ok := f.hooks[webhookID]; ok && h.Target == target {
		h.LastDeliveryStatus, h.LastDeliveryError = status, errText
		f.hooks[webhookID] = h
	}
	f.audits = append(f.audits, storage.WebhookAuditInput{Target: target, WebhookID: webhookID, ActorID: actorID, Action: domain.WebhookAuditTested})
	return nil
}

func (f *fakeWebhookStore) OutboxStats(_ context.Context) (storage.WebhookOutboxStats, error) {
	return storage.WebhookOutboxStats{ActiveWebhooks: int64(len(f.hooks)), PendingEvents: int64(len(f.outbox))}, nil
}

type fakeDeliverer struct {
	mu       sync.Mutex
	requests []WebhookDeliveryRequest
	respond  func(WebhookDeliveryRequest) WebhookDeliveryResult
}

func (d *fakeDeliverer) Deliver(_ context.Context, req WebhookDeliveryRequest) WebhookDeliveryResult {
	d.mu.Lock()
	d.requests = append(d.requests, req)
	d.mu.Unlock()
	return d.respond(req)
}

type fakeMsgPublisher struct {
	mu       sync.Mutex
	messages []domain.Message
}

func (p *fakeMsgPublisher) PublishMessageCreated(_ context.Context, _, _, _ string, msg domain.Message) {
	p.mu.Lock()
	p.messages = append(p.messages, msg)
	p.mu.Unlock()
}

func TestWebhookService_PermissionsAndCrossWorkspaceIsolation(t *testing.T) {
	store := newFakeWebhookStore()
	box := newTestSecretBox(t)
	svc := NewWebhookService(store, box, nil)

	chTarget := domain.WebhookTarget{WorkspaceID: "ws-1", ChannelID: "ch-1"}
	store.actors[actorKey(chTarget, "admin-1")] = domain.WebhookActor{UserID: "admin-1", Kind: domain.WebhookConversationPublicChannel, WorkspaceRole: domain.WorkspaceRoleAdmin}
	store.actors[actorKey(chTarget, "member-1")] = domain.WebhookActor{UserID: "member-1", Kind: domain.WebhookConversationPublicChannel, WorkspaceRole: domain.WorkspaceRoleMember}

	created, err := svc.CreateWebhook(context.Background(), CreateWebhookInput{
		Scope:     WebhookConversationScope{WorkspaceID: "ws-1", ChannelID: "ch-1", ActorID: "admin-1"},
		Direction: domain.WebhookDirectionIncoming, Name: "CI",
	})
	if err != nil || created.Secret == "" {
		t.Fatalf("CreateWebhook: %+v %v", created, err)
	}

	// Plain member cannot create or view admin webhooks, only active indicator.
	if _, err := svc.CreateWebhook(context.Background(), CreateWebhookInput{
		Scope:     WebhookConversationScope{WorkspaceID: "ws-1", ChannelID: "ch-1", ActorID: "member-1"},
		Direction: domain.WebhookDirectionIncoming, Name: "Nope",
	}); !errors.Is(err, domain.ErrForbidden) {
		t.Fatalf("plain member create must be ErrForbidden, got %v", err)
	}
	listedMember, err := svc.ListWebhooks(context.Background(), WebhookConversationScope{WorkspaceID: "ws-1", ChannelID: "ch-1", ActorID: "member-1"})
	if err != nil || listedMember.CanManage || listedMember.ActiveCount != 1 || len(listedMember.Webhooks) != 0 {
		t.Fatalf("member should see indicator only, got %+v %v", listedMember, err)
	}

	// Foreign workspace lookup is ErrNotFound even with a valid webhook ID.
	if err := svc.DeleteWebhook(context.Background(), WebhookConversationScope{WorkspaceID: "ws-2", ChannelID: "ch-1", ActorID: "admin-1"}, created.Webhook.Webhook.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("cross-workspace delete must be ErrNotFound, got %v", err)
	}
}

func TestWebhookService_DMConsentPolicyAndRotation(t *testing.T) {
	store := newFakeWebhookStore()
	box := newTestSecretBox(t)
	del := &fakeDeliverer{respond: func(WebhookDeliveryRequest) WebhookDeliveryResult {
		return WebhookDeliveryResult{StatusCode: 200, Latency: 12 * time.Millisecond}
	}}
	svc := NewWebhookService(store, box, del)

	dmTarget := domain.WebhookTarget{WorkspaceID: "ws-1", DMConversationID: "dm-1"}
	store.actors[actorKey(dmTarget, "alice")] = domain.WebhookActor{UserID: "alice", Kind: domain.WebhookConversationDirect}
	store.actors[actorKey(dmTarget, "bob")] = domain.WebhookActor{UserID: "bob", Kind: domain.WebhookConversationDirect}

	aliceScope := WebhookConversationScope{WorkspaceID: "ws-1", DMConversationID: "dm-1", ActorID: "alice"}
	bobScope := WebhookConversationScope{WorkspaceID: "ws-1", DMConversationID: "dm-1", ActorID: "bob"}

	created, err := svc.CreateWebhook(context.Background(), CreateWebhookInput{
		Scope: aliceScope, Direction: domain.WebhookDirectionOutgoing, Name: "Sync",
		TargetURL: "https://hooks.example.com/dm", Events: []string{"message.created"},
	})
	if err != nil {
		t.Fatal(err)
	}
	id := created.Webhook.Webhook.ID
	if created.Webhook.Webhook.ConsentStatus != domain.WebhookConsentPending {
		t.Fatalf("DM webhook must start pending, got %s", created.Webhook.Webhook.ConsentStatus)
	}

	// Creator cannot self-approve.
	if _, err := svc.DecideConsent(context.Background(), aliceScope, id, true); !errors.Is(err, domain.ErrForbidden) {
		t.Fatalf("creator self-approval must be refused, got %v", err)
	}
	// Other participant approves.
	approved, err := svc.DecideConsent(context.Background(), bobScope, id, true)
	if err != nil || approved.Webhook.ConsentStatus != domain.WebhookConsentApproved {
		t.Fatalf("bob approval failed: %+v %v", approved, err)
	}
	// Non-author cannot edit target URL or rotate secret.
	newURL := "https://evil.example.com/steal"
	if _, err := svc.UpdateWebhook(context.Background(), UpdateWebhookInput{Scope: bobScope, WebhookID: id, TargetURL: &newURL}); !errors.Is(err, domain.ErrForbidden) {
		t.Fatalf("non-author edit must be ErrForbidden, got %v", err)
	}
	if _, err := svc.RotateSecret(context.Background(), bobScope, id); !errors.Is(err, domain.ErrForbidden) {
		t.Fatalf("non-author rotate must be ErrForbidden, got %v", err)
	}
	// Non-author CAN toggle enabled to pause immediately.
	disabled := false
	paused, err := svc.UpdateWebhook(context.Background(), UpdateWebhookInput{Scope: bobScope, WebhookID: id, Enabled: &disabled})
	if err != nil || paused.Webhook.Enabled {
		t.Fatalf("bob must be able to pause DM webhook: %+v %v", paused, err)
	}
	// Changing target_url by author resets consent to pending.
	changedURL := "https://hooks.example.com/dm-v2"
	updated, err := svc.UpdateWebhook(context.Background(), UpdateWebhookInput{Scope: aliceScope, WebhookID: id, TargetURL: &changedURL})
	if err != nil || updated.Webhook.ConsentStatus != domain.WebhookConsentPending {
		t.Fatalf("changing destination must reset consent to pending, got %+v %v", updated, err)
	}

	// Manual test signs with the actual secret and never exposes the secret.
	rotated, err := svc.RotateSecret(context.Background(), aliceScope, id)
	if err != nil || rotated.Secret == "" || rotated.Secret == created.Secret {
		t.Fatalf("RotateSecret failed")
	}
	testRes, err := svc.TestOutgoingWebhook(context.Background(), aliceScope, id)
	if err != nil || !testRes.Success || testRes.StatusCode != 200 {
		t.Fatalf("TestOutgoingWebhook: %+v %v", testRes, err)
	}
	req := del.requests[0]
	if err := VerifyWebhookSignature(rotated.Secret, req.Headers[WebhookSignatureHeader], req.Headers[WebhookTimestampHeader], req.Body, time.Now().UTC(), WebhookSignatureTolerance); err != nil {
		t.Fatalf("manual test must sign with rotated secret: %v", err)
	}
	if err := VerifyWebhookSignature(created.Secret, req.Headers[WebhookSignatureHeader], req.Headers[WebhookTimestampHeader], req.Body, time.Now().UTC(), WebhookSignatureTolerance); err == nil {
		t.Fatal("old secret must no longer verify after rotation")
	}
}

func TestWebhookIncomingService_AuthIdempotencyAndNoImpersonation(t *testing.T) {
	store := newFakeWebhookStore()
	pub := &fakeMsgPublisher{}
	svc := NewWebhookService(store, newTestSecretBox(t), nil)
	incoming := NewWebhookIncomingService(store, pub, nil, nil)

	chTarget := domain.WebhookTarget{WorkspaceID: "ws-1", ChannelID: "ch-1"}
	store.actors[actorKey(chTarget, "admin-1")] = domain.WebhookActor{UserID: "admin-1", Kind: domain.WebhookConversationPublicChannel, WorkspaceRole: domain.WorkspaceRoleAdmin}

	created, err := svc.CreateWebhook(context.Background(), CreateWebhookInput{
		Scope:     WebhookConversationScope{WorkspaceID: "ws-1", ChannelID: "ch-1", ActorID: "admin-1"},
		Direction: domain.WebhookDirectionIncoming, Name: "DeployBot", AvatarURL: "https://cdn.example.com/bot.png",
	})
	if err != nil {
		t.Fatal(err)
	}
	id := created.Webhook.Webhook.ID

	// Invalid secret.
	if _, err := incoming.Deliver(context.Background(), IncomingWebhookInput{WebhookID: id, PresentedSecret: "wrong", Text: "hi"}); !errors.Is(err, ErrWebhookUnauthorized) {
		t.Fatalf("wrong secret must fail with ErrWebhookUnauthorized, got %v", err)
	}
	// Valid delivery.
	res, err := incoming.Deliver(context.Background(), IncomingWebhookInput{WebhookID: id, PresentedSecret: created.Secret, Text: "Deployed", ExternalID: "dep-1"})
	if err != nil || res.Replayed || !res.Message.IsIntegration || res.Message.SenderID != id || len(pub.messages) != 1 {
		t.Fatalf("valid incoming failed: %+v %v pub=%d", res, err, len(pub.messages))
	}
	// Idempotent replay does not broadcast twice.
	replay, err := incoming.Deliver(context.Background(), IncomingWebhookInput{WebhookID: id, PresentedSecret: created.Secret, Text: "Deployed", ExternalID: "dep-1"})
	if err != nil || !replay.Replayed || replay.Message.ID != res.Message.ID || len(pub.messages) != 1 {
		t.Fatalf("replay failed: %+v %v pub=%d", replay, err, len(pub.messages))
	}
	// Rich card payload without top-level text persists synthesized fallback and card.
	rich, err := incoming.Deliver(context.Background(), IncomingWebhookInput{
		WebhookID: id, PresentedSecret: created.Secret, ExternalID: "dep-rich",
		Attachments: []domain.WebhookAttachment{{
			Type:        domain.WebhookAttachmentTypeCard,
			Title:       "Alert",
			Severity:    domain.WebhookSeverityError,
			Description: "CPU > 95%",
			Actions:     []domain.WebhookAttachmentAction{{Type: domain.WebhookActionTypeLink, Label: "Runbook", URL: "https://runbooks.example.com/cpu"}},
		}},
	})
	if err != nil || rich.Message.BodyFormat != domain.MessageBodyFormatV2 || len(rich.Message.WebhookAttachments) != 1 || rich.Message.BodyText == "" {
		t.Fatalf("rich delivery failed: %+v %v", rich, err)
	}

	// MessageService.hydrateWebhookAttachments enriches integration messages without touching human ones.
	msgSvc := NewMessageService(nil, nil, nil).WithWebhookAttachmentReader(store)
	msgs := []domain.Message{
		{ID: rich.Message.ID, IsIntegration: true, Status: domain.MessageStatusActive},
		{ID: "human-1", IsIntegration: false, Status: domain.MessageStatusActive},
		{ID: rich.Message.ID, IsIntegration: true, Status: domain.MessageStatusDeleted},
	}
	if err := msgSvc.hydrateWebhookAttachments(context.Background(), "ws-1", msgs); err != nil {
		t.Fatalf("hydrateWebhookAttachments failed: %v", err)
	}
	if len(msgs[0].WebhookAttachments) != 1 || len(msgs[1].WebhookAttachments) != 0 || len(msgs[2].WebhookAttachments) != 0 {
		t.Fatalf("unexpected hydrated messages: %+v", msgs)
	}
	// Disabled webhook rejects delivery.
	disabled := false
	if _, err := svc.UpdateWebhook(context.Background(), UpdateWebhookInput{
		Scope:     WebhookConversationScope{WorkspaceID: "ws-1", ChannelID: "ch-1", ActorID: "admin-1"},
		WebhookID: id, Enabled: &disabled,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := incoming.Deliver(context.Background(), IncomingWebhookInput{WebhookID: id, PresentedSecret: created.Secret, Text: "hi"}); !errors.Is(err, ErrWebhookInactive) {
		t.Fatalf("disabled webhook must fail with ErrWebhookInactive, got %v", err)
	}
}

type fakeWebhookMetrics struct {
	accepted        int
	rejected        []string
	rateLimited     []string
	enqueued        int
	delivered       int
	failedPermanent int
	retried         int
	autoDisabled    int
	backlogCalls    int
}

func (f *fakeWebhookMetrics) IncomingAccepted()              { f.accepted++ }
func (f *fakeWebhookMetrics) IncomingRejected(reason string) { f.rejected = append(f.rejected, reason) }
func (f *fakeWebhookMetrics) IncomingRateLimited(scope string) {
	f.rateLimited = append(f.rateLimited, scope)
}
func (f *fakeWebhookMetrics) OutgoingEnqueued(_ string, n int) { f.enqueued += n }
func (f *fakeWebhookMetrics) OutgoingDelivered(time.Duration)  { f.delivered++ }
func (f *fakeWebhookMetrics) OutgoingFailed(perm bool) {
	if perm {
		f.failedPermanent++
	}
}
func (f *fakeWebhookMetrics) OutgoingRetried()                     { f.retried++ }
func (f *fakeWebhookMetrics) OutgoingAutoDisabled()                { f.autoDisabled++ }
func (f *fakeWebhookMetrics) ObserveBacklog(_, _ int64, _ float64) { f.backlogCalls++ }

type denyWorkspaceLimiter struct{}

func (denyWorkspaceLimiter) AllowActionWithLimit(context.Context, string, string, int, int) (bool, error) {
	return false, nil
}

func TestWebhookServices_UpdatesRateLimitAndEnqueuerMetrics(t *testing.T) {
	store := newFakeWebhookStore()
	metrics := &fakeWebhookMetrics{}
	svc := NewWebhookService(store, newTestSecretBox(t), nil)
	target := domain.WebhookTarget{WorkspaceID: "ws-1", ChannelID: "ch-1"}
	store.actors[actorKey(target, "admin-1")] = domain.WebhookActor{UserID: "admin-1", Kind: domain.WebhookConversationPublicChannel, WorkspaceRole: domain.WorkspaceRoleAdmin}
	scope := WebhookConversationScope{WorkspaceID: "ws-1", ChannelID: "ch-1", ActorID: "admin-1"}

	// Create incoming webhook and update name + avatar.
	inHook, err := svc.CreateWebhook(context.Background(), CreateWebhookInput{
		Scope: scope, Direction: domain.WebhookDirectionIncoming, Name: "BotA",
	})
	if err != nil {
		t.Fatal(err)
	}
	newName := "BotB"
	avatar := "https://cdn.example.com/a.png"
	updated, err := svc.UpdateWebhook(context.Background(), UpdateWebhookInput{
		Scope: scope, WebhookID: inHook.Webhook.Webhook.ID, Name: &newName, AvatarURL: &avatar,
	})
	if err != nil || updated.Webhook.Name != "BotB" || updated.Webhook.AvatarURL != avatar {
		t.Fatalf("update incoming failed: %+v %v", updated, err)
	}

	// Workspace rate limiter denies incoming delivery and records metrics.
	incoming := NewWebhookIncomingService(store, nil, metrics, nil).WithRateLimiter(denyWorkspaceLimiter{})
	if _, err := incoming.Deliver(context.Background(), IncomingWebhookInput{
		WebhookID: inHook.Webhook.Webhook.ID, PresentedSecret: inHook.Secret, Text: "blocked",
	}); !errors.Is(err, ErrWebhookRateLimited) || len(metrics.rateLimited) != 1 {
		t.Fatalf("expected rate limit error & metric, got %v %+v", err, metrics.rateLimited)
	}

	// Create outgoing webhook and update target URL + events.
	outHook, err := svc.CreateWebhook(context.Background(), CreateWebhookInput{
		Scope: scope, Direction: domain.WebhookDirectionOutgoing, Name: "OutA",
		TargetURL: "https://hooks.example.com/a", Events: []string{string(domain.WebhookEventMessageCreated)},
	})
	if err != nil {
		t.Fatal(err)
	}
	newURL := "https://hooks.example.com/b"
	updatedOut, err := svc.UpdateWebhook(context.Background(), UpdateWebhookInput{
		Scope: scope, WebhookID: outHook.Webhook.Webhook.ID,
		TargetURL: &newURL, HasEvents: true, Events: []string{string(domain.WebhookEventReactionAdded)},
	})
	if err != nil || updatedOut.Webhook.TargetURL != newURL {
		t.Fatalf("update outgoing failed: %+v %v", updatedOut, err)
	}

	// Enqueuer emits metrics and handles nil Data cleanly.
	enqueuer := NewOutboxWebhookEnqueuer(store, nil, metrics)
	enqueuer.EnqueueConversationEvent(context.Background(), EnqueueConversationWebhookInput{
		WorkspaceID: "ws-1", ChannelID: "ch-1", EventType: domain.WebhookEventMessageCreated, Data: nil,
	})
	if metrics.enqueued != 1 || len(store.outbox) != 1 {
		t.Fatalf("expected enqueued metric & outbox item, got metrics=%+v outbox=%d", metrics, len(store.outbox))
	}

	// Non-manager cannot view webhooks list but sees active count; scope validation errors.
	memberScope := WebhookConversationScope{WorkspaceID: "ws-1", ChannelID: "ch-1", ActorID: "member-1"}
	store.actors[actorKey(target, "member-1")] = domain.WebhookActor{UserID: "member-1", Kind: domain.WebhookConversationPublicChannel, WorkspaceRole: domain.WorkspaceRoleMember}
	listOut, err := svc.ListWebhooks(context.Background(), memberScope)
	if err != nil || listOut.CanManage || len(listOut.Webhooks) != 0 || listOut.ActiveCount == 0 {
		t.Fatalf("non-manager ListWebhooks got %+v %v", listOut, err)
	}
	if _, err := svc.ListWebhooks(context.Background(), WebhookConversationScope{}); !errors.Is(err, domain.ErrInvalidInput) {
		t.Fatalf("empty scope got %v", err)
	}
	if _, err := svc.ListWebhooks(context.Background(), WebhookConversationScope{WorkspaceID: "ws-1", ActorID: "admin-1"}); !errors.Is(err, domain.ErrInvalidInput) {
		t.Fatalf("missing target got %v", err)
	}

	// Validation guards across direction updates and consent on channels.
	if _, err := svc.DecideConsent(context.Background(), scope, inHook.Webhook.Webhook.ID, true); !errors.Is(err, domain.ErrInvalidInput) {
		t.Fatalf("channel DecideConsent got %v", err)
	}
	badURL := "http://insecure.example.com"
	if _, err := svc.UpdateWebhook(context.Background(), UpdateWebhookInput{Scope: scope, WebhookID: outHook.Webhook.Webhook.ID, AvatarURL: &avatar}); !errors.Is(err, domain.ErrInvalidInput) {
		t.Fatalf("outgoing avatar update got %v", err)
	}
	if _, err := svc.UpdateWebhook(context.Background(), UpdateWebhookInput{Scope: scope, WebhookID: inHook.Webhook.Webhook.ID, TargetURL: &badURL}); !errors.Is(err, domain.ErrInvalidInput) {
		t.Fatalf("incoming target update got %v", err)
	}
	if _, err := svc.UpdateWebhook(context.Background(), UpdateWebhookInput{Scope: scope, WebhookID: inHook.Webhook.Webhook.ID, HasEvents: true, Events: []string{"message.created"}}); !errors.Is(err, domain.ErrInvalidInput) {
		t.Fatalf("incoming events update got %v", err)
	}
	if err := svc.DeleteWebhook(context.Background(), memberScope, inHook.Webhook.Webhook.ID); !errors.Is(err, domain.ErrForbidden) {
		t.Fatalf("member DeleteWebhook got %v", err)
	}

	// Incoming delivery not_found + invalid_payload rejection metrics.
	if _, err := incoming.Deliver(context.Background(), IncomingWebhookInput{WebhookID: "missing", PresentedSecret: "x", Text: "hi"}); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("missing incoming got %v", err)
	}
	incomingUnlimited := NewWebhookIncomingService(store, nil, metrics, nil)
	if _, err := incomingUnlimited.Deliver(context.Background(), IncomingWebhookInput{WebhookID: inHook.Webhook.Webhook.ID, PresentedSecret: inHook.Secret, Text: "   "}); !errors.Is(err, domain.ErrInvalidInput) {
		t.Fatalf("empty text got %v", err)
	}
}

func TestWebhookIncomingService_MentionsAndMassMentionPermission(t *testing.T) {
	store := newFakeWebhookStore()
	pub := &fakeMsgPublisher{}
	svc := NewWebhookService(store, newTestSecretBox(t), nil)
	incoming := NewWebhookIncomingService(store, pub, nil, nil)

	chTarget := domain.WebhookTarget{WorkspaceID: "ws-1", ChannelID: "ch-1"}
	dmTarget := domain.WebhookTarget{WorkspaceID: "ws-1", DMConversationID: "dm-1"}
	store.actors[actorKey(chTarget, "admin-1")] = domain.WebhookActor{UserID: "admin-1", Kind: domain.WebhookConversationPublicChannel, WorkspaceRole: domain.WorkspaceRoleAdmin}
	store.actors[actorKey(dmTarget, "alice")] = domain.WebhookActor{UserID: "alice", Kind: domain.WebhookConversationDirect}
	store.dmTypes["dm-1"] = domain.DMConversationTypeDirect

	aliceID := "11111111-1111-4111-8111-111111111111"
	outsiderID := "22222222-2222-4222-8222-222222222222"
	store.members["ws-1:ch-1"] = map[string]string{aliceID: "Alice Real"}
	store.emails["ws-1:ch-1"] = map[string]domain.WebhookMentionMember{
		"alice@empresa.com": {UserID: aliceID, DisplayName: "Alice Real"},
	}

	scope := WebhookConversationScope{WorkspaceID: "ws-1", ChannelID: "ch-1", ActorID: "admin-1"}

	// Outgoing and 1:1 DM cannot enable allow_mass_mentions.
	if _, err := svc.CreateWebhook(context.Background(), CreateWebhookInput{
		Scope: scope, Direction: domain.WebhookDirectionOutgoing, Name: "Out",
		TargetURL: "https://hooks.example.com/a", Events: []string{"message.created"}, AllowMassMentions: true,
	}); !errors.Is(err, domain.ErrInvalidInput) {
		t.Fatalf("outgoing allow_mass_mentions must fail with ErrInvalidInput, got %v", err)
	}
	if _, err := svc.CreateWebhook(context.Background(), CreateWebhookInput{
		Scope:     WebhookConversationScope{WorkspaceID: "ws-1", DMConversationID: "dm-1", ActorID: "alice"},
		Direction: domain.WebhookDirectionIncoming, Name: "DM", AllowMassMentions: true,
	}); !errors.Is(err, domain.ErrInvalidInput) {
		t.Fatalf("1:1 DM allow_mass_mentions must fail with ErrInvalidInput, got %v", err)
	}

	hook, err := svc.CreateWebhook(context.Background(), CreateWebhookInput{
		Scope: scope, Direction: domain.WebhookDirectionIncoming, Name: "SupportBot",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Valid member label is rewritten; outsider and @all (without permission) degrade to plain text.
	res, err := incoming.Deliver(context.Background(), IncomingWebhookInput{
		WebhookID: hook.Webhook.Webhook.ID, PresentedSecret: hook.Secret, ExternalID: "m-1",
		Text: "Ei @[Spoof](mention:user:" + aliceID + "), @[Outsider](mention:user:" + outsiderID + ") e @[all](mention:all:" + uuid.Nil.String() + ")",
	})
	if err != nil {
		t.Fatal(err)
	}
	wantText := "Ei @[Alice Real](mention:user:" + aliceID + "), @Outsider e @all"
	if res.Message.BodyText != wantText {
		t.Fatalf("BodyText = %q, want %q", res.Message.BodyText, wantText)
	}
	if len(res.Message.WebhookMentions) != 1 || res.Message.WebhookMentions[0].Label != "Alice Real" {
		t.Fatalf("WebhookMentions = %+v", res.Message.WebhookMentions)
	}

	// Hydrating from MessageService restores WebhookMentions for active integration messages only.
	msgSvc := NewMessageService(nil, nil, nil).WithWebhookAttachmentReader(store)
	msgs := []domain.Message{
		{ID: res.Message.ID, IsIntegration: true, Status: domain.MessageStatusActive},
		{ID: res.Message.ID, IsIntegration: true, Status: domain.MessageStatusDeleted},
	}
	if err := msgSvc.hydrateWebhookAttachments(context.Background(), "ws-1", msgs); err != nil {
		t.Fatal(err)
	}
	if len(msgs[0].WebhookMentions) != 1 || len(msgs[1].WebhookMentions) != 0 {
		t.Fatalf("hydrated mentions mismatch: %+v", msgs)
	}

	// Enabling allow_mass_mentions unlocks @all and classifies channel notification as mention.
	allowAll := true
	updated, err := svc.UpdateWebhook(context.Background(), UpdateWebhookInput{
		Scope: scope, WebhookID: hook.Webhook.Webhook.ID, AllowMassMentions: &allowAll,
	})
	if err != nil || !updated.Webhook.AllowMassMentions {
		t.Fatalf("UpdateWebhook allow_mass_mentions failed: %+v %v", updated, err)
	}
	allRes, err := incoming.Deliver(context.Background(), IncomingWebhookInput{
		WebhookID: hook.Webhook.Webhook.ID, PresentedSecret: hook.Secret, ExternalID: "m-2",
		Text: "Aviso @[todos](mention:all:" + uuid.Nil.String() + ")",
	})
	if err != nil || !strings.Contains(allRes.Message.BodyText, "@[all](mention:all:"+uuid.Nil.String()+")") {
		t.Fatalf("authorized @all failed: %+v %v", allRes, err)
	}
	if got := NotificationEventTypeFor(allRes.Message, "any-member", nil, true); got != notificationevent.EventTypeMention {
		t.Fatalf("NotificationEventTypeFor integration @all = %q, want mention", got)
	}

	// Email mention resolves case-insensitively, deduplicates against UUID, and degrades outsiders without exposing email.
	emailRes, err := incoming.Deliver(context.Background(), IncomingWebhookInput{
		WebhookID: hook.Webhook.Webhook.ID, PresentedSecret: hook.Secret, ExternalID: "m-email",
		Text: "Ei @[](mention:email:Alice@Empresa.COM), @[Spoof](mention:user:" + aliceID + ") e @[](mention:email:fora@empresa.com)",
	})
	if err != nil {
		t.Fatal(err)
	}
	wantEmailText := "Ei @[Alice Real](mention:user:" + aliceID + "), @[Alice Real](mention:user:" + aliceID + ") e @fora"
	if emailRes.Message.BodyText != wantEmailText {
		t.Fatalf("email BodyText = %q, want %q", emailRes.Message.BodyText, wantEmailText)
	}
	if len(emailRes.Message.WebhookMentions) != 1 || emailRes.Message.WebhookMentions[0].ID != aliceID {
		t.Fatalf("expected 1 deduplicated mention, got %+v", emailRes.Message.WebhookMentions)
	}
	if strings.Contains(emailRes.Message.BodyText, "@empresa.com") || strings.Contains(emailRes.Message.BodyText, "mention:email:") {
		t.Fatalf("email leaked into persisted message: %q", emailRes.Message.BodyText)
	}

	// Storage error during mention resolution is propagated explicitly.
	store.mentionErr = errors.New("lookup failed")
	if _, err := incoming.Deliver(context.Background(), IncomingWebhookInput{
		WebhookID: hook.Webhook.Webhook.ID, PresentedSecret: hook.Secret, ExternalID: "m-err",
		Text: "Ei @[](mention:email:alice@empresa.com)",
	}); err == nil {
		t.Fatal("expected mention lookup error to propagate")
	}
	store.mentionErr = nil
}
