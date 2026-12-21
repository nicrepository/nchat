package domain

import (
	"fmt"
	"net/url"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// WebhookDirection is whether a webhook brings messages into a conversation or
// sends the conversation's events out (issue #499).
type WebhookDirection string

const (
	WebhookDirectionIncoming WebhookDirection = "incoming"
	WebhookDirectionOutgoing WebhookDirection = "outgoing"
)

// WebhookConsentStatus is the privacy state of a webhook in a direct message.
// Only direct conversations ever leave not_required: a direct message has two
// people and neither may be integrated with a third system without the other
// one knowing.
type WebhookConsentStatus string

const (
	WebhookConsentNotRequired WebhookConsentStatus = "not_required"
	WebhookConsentPending     WebhookConsentStatus = "pending"
	WebhookConsentApproved    WebhookConsentStatus = "approved"
	WebhookConsentRevoked     WebhookConsentStatus = "revoked"
)

// WebhookHealth is what the delivery history says about an outgoing webhook.
type WebhookHealth string

const (
	WebhookHealthActive       WebhookHealth = "active"
	WebhookHealthFailing      WebhookHealth = "failing"
	WebhookHealthAutoDisabled WebhookHealth = "auto_disabled"
)

// WebhookEventType is a member of the versioned event catalog. The catalog is
// closed: a webhook can only subscribe to what is listed here.
type WebhookEventType string

const (
	WebhookEventMessageCreated      WebhookEventType = "message.created"
	WebhookEventMessageUpdated      WebhookEventType = "message.updated"
	WebhookEventMessageDeleted      WebhookEventType = "message.deleted"
	WebhookEventReactionAdded       WebhookEventType = "reaction.added"
	WebhookEventReactionRemoved     WebhookEventType = "reaction.removed"
	WebhookEventMemberAdded         WebhookEventType = "member.added"
	WebhookEventMemberRemoved       WebhookEventType = "member.removed"
	WebhookEventConversationUpdated WebhookEventType = "conversation.updated"
	// WebhookEventTest exists only for the manual test delivery. It is never
	// subscribable and never produced by chat activity.
	WebhookEventTest WebhookEventType = "webhook.test"
)

// WebhookEventVersion is the envelope version sent in every delivery.
const WebhookEventVersion = "1"

var subscribableWebhookEvents = map[WebhookEventType]struct{}{
	WebhookEventMessageCreated:      {},
	WebhookEventMessageUpdated:      {},
	WebhookEventMessageDeleted:      {},
	WebhookEventReactionAdded:       {},
	WebhookEventReactionRemoved:     {},
	WebhookEventMemberAdded:         {},
	WebhookEventMemberRemoved:       {},
	WebhookEventConversationUpdated: {},
}

const (
	// MaxWebhooksPerConversation bounds how many integrations one conversation
	// may carry, so a manager cannot turn a channel into a fan-out amplifier.
	MaxWebhooksPerConversation = 10
	maxWebhookNameRunes        = 80
	maxWebhookAvatarURLBytes   = 512
	maxWebhookTargetURLBytes   = 2048
	// MaxWebhookIncomingTextRunes is the largest text an incoming webhook may
	// post. It is lower than a person's limit: an integration posts
	// notifications, not documents.
	MaxWebhookIncomingTextRunes = 4000
	// MaxWebhookMetadataKeys and MaxWebhookMetadataValueRunes bound the optional
	// controlled metadata an incoming delivery may carry.
	MaxWebhookMetadataKeys       = 10
	MaxWebhookMetadataValueRunes = 200
	maxWebhookMetadataKeyRunes   = 40
	maxWebhookExternalIDRunes    = 128
	// MaxWebhookMentionsPerMessage bounds how many distinct validated mentions
	// one incoming webhook message may carry (issue #1341). Excess mentions
	// degrade to plain text instead of notifying.
	MaxWebhookMentionsPerMessage = 10
	// MaxWebhookMentionCandidates bounds how many distinct user IDs and emails
	// are extracted for database lookup per incoming delivery, preventing query
	// amplification and bulk member probing.
	MaxWebhookMentionCandidates = 20
	// MaxWebhookAllMentionRecipients bounds how many recipients an @all
	// broadcast from an authorized incoming webhook may notify.
	MaxWebhookAllMentionRecipients = 200
)

// WebhookTarget names the one conversation a webhook belongs to.
type WebhookTarget struct {
	WorkspaceID      string
	ChannelID        string
	DMConversationID string
}

// Type is the conversation type carried in outgoing envelopes: channel or dm.
func (t WebhookTarget) Type() string {
	if t.DMConversationID != "" {
		return "dm"
	}
	return "channel"
}

// ID is the conversation id.
func (t WebhookTarget) ID() string {
	if t.DMConversationID != "" {
		return t.DMConversationID
	}
	return t.ChannelID
}

// ConversationWebhook is a webhook as the API may show it. It deliberately has
// no field that could hold a secret or its hash.
type ConversationWebhook struct {
	ID                  string
	Target              WebhookTarget
	Direction           WebhookDirection
	Name                string
	AvatarURL           string
	TargetURL           string
	Events              []WebhookEventType
	CredentialHint      string
	Enabled             bool
	AllowMassMentions   bool
	ConsentStatus       WebhookConsentStatus
	ConsentedBy         string
	Health              WebhookHealth
	ConsecutiveFailures int
	LastDeliveryAt      time.Time
	LastDeliveryStatus  int
	LastDeliveryError   string
	NextRetryAt         time.Time
	CreatedBy           string
	CreatedAt           time.Time
	UpdatedAt           time.Time
}

// Delivering reports whether the webhook may currently move data: switched on,
// healthy enough, and — in a direct message — consented to by the other person.
func (w ConversationWebhook) Delivering() bool {
	if !w.Enabled || w.Health == WebhookHealthAutoDisabled {
		return false
	}
	return w.ConsentStatus == WebhookConsentNotRequired || w.ConsentStatus == WebhookConsentApproved
}

// Subscribes reports whether the webhook asked for eventType.
func (w ConversationWebhook) Subscribes(eventType WebhookEventType) bool {
	for _, event := range w.Events {
		if event == eventType {
			return true
		}
	}
	return false
}

// WebhookConversationKind classifies the conversation a webhook is attached to.
type WebhookConversationKind string

const (
	WebhookConversationPublicChannel  WebhookConversationKind = "public_channel"
	WebhookConversationPrivateChannel WebhookConversationKind = "private_channel"
	WebhookConversationGroup          WebhookConversationKind = "group"
	WebhookConversationDirect         WebhookConversationKind = "direct"
)

// WebhookActor is the server-resolved standing of the caller in the
// conversation. It is built from the database, never from the request.
type WebhookActor struct {
	UserID        string
	Kind          WebhookConversationKind
	WorkspaceRole WorkspaceRole
	ChannelRole   ChannelRole
	// ConversationRole is the local owner/admin role of a private channel or a
	// group; empty when the ownership model does not apply.
	ConversationRole ConversationRole
	IsCreator        bool
}

// CanManage reports whether the actor may administer integrations of the
// conversation. The caller has already established that the actor can see it.
//
// A direct message has no moderators: either of its two people may.
func (a WebhookActor) CanManage() bool {
	if a.Kind == WebhookConversationDirect {
		return true
	}
	if a.WorkspaceRole == WorkspaceRoleOwner || a.WorkspaceRole == WorkspaceRoleAdmin {
		return true
	}
	if a.IsCreator || a.ChannelRole == ChannelRoleModerator {
		return true
	}
	return a.ConversationRole == ConversationOwner || a.ConversationRole == ConversationAdmin
}

// RequiresConsent reports whether a webhook created here needs the other
// participant's approval before it moves any data.
func (a WebhookActor) RequiresConsent() bool { return a.Kind == WebhookConversationDirect }

// CanChange reports whether the actor may edit, rotate or test the webhook.
// In a direct message that is its author alone: the other person may only
// consent, disable or remove it, never learn or replace its credential.
func (a WebhookActor) CanChange(w ConversationWebhook) bool {
	if !a.CanManage() {
		return false
	}
	return a.Kind != WebhookConversationDirect || w.CreatedBy == a.UserID
}

// CanDecideConsent reports whether the actor is the person whose approval a
// direct-message webhook is waiting for.
func (a WebhookActor) CanDecideConsent(w ConversationWebhook) bool {
	return a.Kind == WebhookConversationDirect && w.CreatedBy != a.UserID
}

// InitialConsent is the consent state a new webhook starts in.
func (a WebhookActor) InitialConsent() WebhookConsentStatus {
	if a.RequiresConsent() {
		return WebhookConsentPending
	}
	return WebhookConsentNotRequired
}

// ConsentAfterChange is the consent state after an edit. Changing where data
// goes or which events go there is a new request to the other person, so an
// approval does not survive it.
func ConsentAfterChange(current WebhookConsentStatus, destinationChanged bool) WebhookConsentStatus {
	if current == WebhookConsentNotRequired || !destinationChanged {
		return current
	}
	return WebhookConsentPending
}

// NormalizeWebhookName trims and validates an integration name. It is shown to
// readers as the author of messages, so control characters are refused.
func NormalizeWebhookName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" || utf8.RuneCountInString(name) > maxWebhookNameRunes {
		return "", fmt.Errorf("%w: webhook name must be 1-%d characters", ErrInvalidInput, maxWebhookNameRunes)
	}
	for _, r := range name {
		if unicode.IsControl(r) {
			return "", fmt.Errorf("%w: webhook name has invalid characters", ErrInvalidInput)
		}
	}
	return name, nil
}

// NormalizeWebhookAvatarURL accepts an empty value or an https URL without
// credentials. The browser fetches it to draw the integration, so nothing else
// is acceptable.
func NormalizeWebhookAvatarURL(raw string) (string, error) {
	value := strings.TrimSpace(raw)
	if value == "" {
		return "", nil
	}
	parsed, err := url.Parse(value)
	if err != nil || len(value) > maxWebhookAvatarURLBytes || parsed.Scheme != "https" ||
		parsed.Host == "" || parsed.User != nil {
		return "", fmt.Errorf("%w: avatar must be an https URL", ErrInvalidInput)
	}
	return value, nil
}

// NormalizeWebhookTargetURLText bounds the destination text. Whether the
// destination is a safe place to connect to is the delivery client's decision.
func NormalizeWebhookTargetURLText(raw string) (string, error) {
	value := strings.TrimSpace(raw)
	if value == "" || len(value) > maxWebhookTargetURLBytes {
		return "", fmt.Errorf("%w: target url is required and at most %d bytes", ErrInvalidInput, maxWebhookTargetURLBytes)
	}
	return value, nil
}

// NormalizeWebhookEvents validates a subscription: non-empty, known, unique,
// returned in a stable order so equal subscriptions compare equal.
func NormalizeWebhookEvents(raw []string) ([]WebhookEventType, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("%w: at least one event is required", ErrInvalidInput)
	}
	seen := make(map[WebhookEventType]struct{}, len(raw))
	events := make([]WebhookEventType, 0, len(raw))
	for _, item := range raw {
		event := WebhookEventType(strings.TrimSpace(item))
		if _, ok := subscribableWebhookEvents[event]; !ok {
			return nil, fmt.Errorf("%w: unsupported webhook event", ErrInvalidInput)
		}
		if _, dup := seen[event]; dup {
			continue
		}
		seen[event] = struct{}{}
		events = append(events, event)
	}
	sort.Slice(events, func(i, j int) bool { return events[i] < events[j] })
	return events, nil
}

// SameWebhookEvents reports whether two subscriptions are equal.
func SameWebhookEvents(a, b []WebhookEventType) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// WebhookIncomingMessage is the validated content of an incoming delivery.
type WebhookIncomingMessage struct {
	SchemaVersion string
	Text          string
	ExternalID    string
	Metadata      map[string]string
	Attachments   []WebhookAttachment
}

// NormalizeWebhookIncoming validates an incoming payload without rich
// attachments, preserving the legacy signature for callers and tests.
func NormalizeWebhookIncoming(text, externalID string, metadata map[string]string) (WebhookIncomingMessage, error) {
	return NormalizeWebhookIncomingV1(WebhookSchemaVersionV1, text, externalID, metadata, nil)
}

// NormalizeWebhookIncomingV1 validates an incoming webhook delivery with
// versioned rich attachments. Text may be omitted when at least one attachment
// is provided, in which case a textual fallback is synthesized.
func NormalizeWebhookIncomingV1(
	schemaVersion, text, externalID string,
	metadata map[string]string,
	attachments []WebhookAttachment,
) (WebhookIncomingMessage, error) {
	version, err := NormalizeWebhookSchemaVersion(schemaVersion)
	if err != nil {
		return WebhookIncomingMessage{}, err
	}
	cleanedAttachments, err := NormalizeWebhookAttachments(attachments)
	if err != nil {
		return WebhookIncomingMessage{}, err
	}
	normalizedText, err := normalizeIncomingText(text, cleanedAttachments)
	if err != nil {
		return WebhookIncomingMessage{}, err
	}
	externalID = strings.TrimSpace(externalID)
	if utf8.RuneCountInString(externalID) > maxWebhookExternalIDRunes {
		return WebhookIncomingMessage{}, fmt.Errorf("%w: external_id is too long", ErrInvalidInput)
	}
	cleaned, err := normalizeWebhookMetadata(metadata)
	if err != nil {
		return WebhookIncomingMessage{}, err
	}
	return WebhookIncomingMessage{
		SchemaVersion: version,
		Text:          normalizedText,
		ExternalID:    externalID,
		Metadata:      cleaned,
		Attachments:   cleanedAttachments,
	}, nil
}

func normalizeIncomingText(raw string, attachments []WebhookAttachment) (string, error) {
	text := strings.TrimSpace(strings.ReplaceAll(raw, "\r\n", "\n"))
	if utf8.RuneCountInString(text) > MaxWebhookIncomingTextRunes || hasControlChars(text, true) {
		return "", fmt.Errorf("%w: text must be at most %d characters", ErrInvalidInput, MaxWebhookIncomingTextRunes)
	}
	if text == "" {
		if len(attachments) == 0 {
			return "", fmt.Errorf("%w: text must be 1-%d characters", ErrInvalidInput, MaxWebhookIncomingTextRunes)
		}
		return SynthesizeWebhookFallbackText(attachments), nil
	}
	return text, nil
}

func normalizeWebhookMetadata(metadata map[string]string) (map[string]string, error) {
	if len(metadata) > MaxWebhookMetadataKeys {
		return nil, fmt.Errorf("%w: too many metadata keys", ErrInvalidInput)
	}
	cleaned := make(map[string]string, len(metadata))
	for key, value := range metadata {
		key = strings.TrimSpace(key)
		if key == "" || utf8.RuneCountInString(key) > maxWebhookMetadataKeyRunes ||
			utf8.RuneCountInString(value) > MaxWebhookMetadataValueRunes {
			return nil, fmt.Errorf("%w: invalid metadata", ErrInvalidInput)
		}
		cleaned[key] = value
	}
	return cleaned, nil
}

// WebhookOutcome is what a delivery attempt amounts to.
type WebhookOutcome int

const (
	// WebhookOutcomeDelivered is a 2xx answer.
	WebhookOutcomeDelivered WebhookOutcome = iota
	// WebhookOutcomeRetry is a failure worth trying again: a timeout, a
	// connection error, 408, 429 or any 5xx.
	WebhookOutcomeRetry
	// WebhookOutcomePermanent is a failure repeating cannot fix: every other
	// status, redirects included (a webhook endpoint is never followed).
	WebhookOutcomePermanent
)

// ClassifyWebhookStatus maps an HTTP status to an outcome. Zero means the
// request never produced a response.
func ClassifyWebhookStatus(status int) WebhookOutcome {
	switch {
	case status >= 200 && status < 300:
		return WebhookOutcomeDelivered
	case status == 0, status == 408, status == 429, status >= 500:
		return WebhookOutcomeRetry
	default:
		return WebhookOutcomePermanent
	}
}

const (
	// WebhookMaxAttempts is how many times one event is tried before it goes to
	// the dead letter state.
	WebhookMaxAttempts = 5
	// WebhookAutoDisableFailures is how many consecutive failed attempts, across
	// events, switch a webhook off on its own.
	WebhookAutoDisableFailures = 20

	webhookBaseDelay = 30 * time.Second
	webhookMaxDelay  = time.Hour
	// webhookJitterSpread is the fraction of the delay that is randomised, so
	// every event that failed together does not retry together.
	webhookJitterSpread = 0.2
)

// NextWebhookRetryDelay is the wait before attempt number attempt+1, after
// attempt failed. It doubles from 30s up to an hour, spread by jitter in
// [0,1) — a parameter so the schedule is deterministic under test.
func NextWebhookRetryDelay(attempt int, jitter float64) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	delay := webhookBaseDelay
	for i := 1; i < attempt && delay < webhookMaxDelay; i++ {
		delay *= 2
	}
	if delay > webhookMaxDelay {
		delay = webhookMaxDelay
	}
	if jitter < 0 {
		jitter = 0
	}
	if jitter >= 1 {
		jitter = 0.999999
	}
	factor := 1 - webhookJitterSpread + 2*webhookJitterSpread*jitter
	return time.Duration(float64(delay) * factor)
}

// WebhookHealthAfter derives the health shown for a webhook from its run of
// consecutive failures.
func WebhookHealthAfter(consecutiveFailures int) WebhookHealth {
	switch {
	case consecutiveFailures >= WebhookAutoDisableFailures:
		return WebhookHealthAutoDisabled
	case consecutiveFailures > 0:
		return WebhookHealthFailing
	default:
		return WebhookHealthActive
	}
}

// WebhookAuditAction names an administrative change recorded in the audit
// trail.
type WebhookAuditAction string

const (
	WebhookAuditCreated         WebhookAuditAction = "created"
	WebhookAuditUpdated         WebhookAuditAction = "updated"
	WebhookAuditEnabled         WebhookAuditAction = "enabled"
	WebhookAuditDisabled        WebhookAuditAction = "disabled"
	WebhookAuditSecretRotated   WebhookAuditAction = "secret_rotated"
	WebhookAuditDeleted         WebhookAuditAction = "deleted"
	WebhookAuditTested          WebhookAuditAction = "tested"
	WebhookAuditConsentApproved WebhookAuditAction = "consent_approved"
	WebhookAuditConsentRevoked  WebhookAuditAction = "consent_revoked"
	WebhookAuditAutoDisabled    WebhookAuditAction = "auto_disabled"
)

// WebhookEnvelope is the versioned body of every outgoing delivery.
type WebhookEnvelope struct {
	ID           string                 `json:"id"`
	Type         WebhookEventType       `json:"type"`
	Version      string                 `json:"version"`
	OccurredAt   time.Time              `json:"occurred_at"`
	WorkspaceID  string                 `json:"workspace_id"`
	Conversation WebhookConversationRef `json:"conversation"`
	Data         map[string]any         `json:"data"`
}

// WebhookConversationRef identifies the conversation an event belongs to.
type WebhookConversationRef struct {
	ID   string `json:"id"`
	Type string `json:"type"`
}
