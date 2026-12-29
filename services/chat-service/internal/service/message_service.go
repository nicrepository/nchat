package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/nicrepository/nchat/libs/go/platform/urlsafety"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

const (
	// DefaultPublishTimeout caps how long a detached post-persist broadcast
	// goroutine may wait on hub or broker backpressure.
	DefaultPublishTimeout = 5 * time.Second
	// DefaultPublishQueueCapacity bounds concurrent detached broadcasts so
	// bursts cannot accumulate unobserved goroutines behind broker backpressure.
	DefaultPublishQueueCapacity = 64
	// defaultMentionLabelCacheTTL is used when SetMentionLabelCacheTTL is never
	// called (e.g. in tests). Production wiring overrides it from
	// config.Config.MentionLabelCacheTTLSeconds.
	defaultMentionLabelCacheTTL = 45 * time.Second
)

// MentionLabelCache caches current mention labels for message read paths.
// Implementations must scope entries by workspaceID.
type MentionLabelCache interface {
	Get(ctx context.Context, workspaceID string, refs []string) (map[string]string, error)
	Set(ctx context.Context, workspaceID string, labels map[string]string, ttl time.Duration) error
}

// MessageEventPublisher publishes message lifecycle events.
// It is satisfied by *ws.Hub (via an adapter in app/) to avoid a circular import.
// All methods must be safe for concurrent use.
type MessageEventPublisher interface {
	// PublishMessageCreated broadcasts a message.created event to subscribers of
	// the given target. targetType must be "channel" or "dm". Callers must only
	// invoke this after the message has been committed to the database.
	// msg must be the full domain.Message returned by storage (including sender info).
	PublishMessageCreated(ctx context.Context, workspaceID, targetType, targetID string, msg domain.Message)
}

type messageUpdatedPublisher interface {
	PublishMessageUpdated(ctx context.Context, workspaceID, targetType, targetID string, msg domain.Message)
}

type conversationEventPublisher interface {
	PublishConversationEvent(ctx context.Context, workspaceID, targetType, targetID, messageID string)
}

type membershipEventPublisher interface {
	PublishMembersAdded(ctx context.Context, workspaceID, targetType, targetID, actorUserID string, addedCount, memberCount int)
	PublishConversationAvailable(ctx context.Context, workspaceID, targetType, targetID string, userIDs []string)
}

// acknowledgementUpdatedPublisher announces that one message's acknowledgement
// changed (issue #824). Optional, like messageUpdatedPublisher: a publisher
// that does not implement it simply announces nothing, and clients reconcile on
// their next subscription.
type acknowledgementUpdatedPublisher interface {
	PublishAcknowledgementUpdated(ctx context.Context, workspaceID, targetType, targetID, messageID string)
}

const maxMessageBodyRunes = 40_000
const maxEditHistoryOffset = 10_000
const MaxMessageReferenceBatchSize = 100
const MaxMessageSecuritySnapshotBatchSize = 100

// MaxLinkSafetyStatusBatchSize bounds one reconnect reconciliation.
//
// The same ceiling as a reference batch, because it is the same kind of request:
// a client asking about the ids on one screen. A client holds a withheld message
// only between sending it and its scan resolving, so a hundred at once is already
// far more than the flow produces — the bound is here so a caller cannot turn a
// reconnect into an arbitrarily large query.
const MaxLinkSafetyStatusBatchSize = 100

// normalizeMessageIDBatch validates and canonicalises a batch of message ids.
//
// Shared by every endpoint that takes a list of ids from a client: it bounds the
// batch, rejects anything that is not a UUID before a query runs, and collapses
// duplicates so a caller cannot multiply the work by repeating one id.
func normalizeMessageIDBatch(rawIDs []string, maxSize int) ([]string, error) {
	if len(rawIDs) == 0 || len(rawIDs) > maxSize {
		return nil, fmt.Errorf("%w: message_ids must contain 1-%d values", domain.ErrInvalidInput, maxSize)
	}
	ids := make([]string, 0, len(rawIDs))
	seen := make(map[string]struct{}, len(rawIDs))
	for _, rawID := range rawIDs {
		parsed, err := uuid.Parse(strings.TrimSpace(rawID))
		if err != nil {
			return nil, fmt.Errorf("%w: invalid message id", domain.ErrInvalidInput)
		}
		id := parsed.String()
		if _, exists := seen[id]; exists {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	return ids, nil
}

// LinkSafetyStatusInput asks what became of messages the caller sent.
type LinkSafetyStatusInput struct {
	WorkspaceID string
	SenderID    string
	MessageIDs  []string
}

// MessageSecuritySnapshot is the minimum authoritative projection needed to
// repair a visible timeline after a missed link-safety event. Bodies, URLs and
// scan identifiers never leave this endpoint.
type MessageSecuritySnapshot struct {
	MessageID       string
	Available       bool
	Status          domain.MessageStatus
	LinkSafetyState domain.MessageLinkSafety
	UpdatedAt       time.Time
	Quoted          *QuotedMessageSecuritySnapshot
	// Links is the per-link state (issue #807). Bodies still never leave this
	// endpoint: a condemned link arrives with no text and no URL, and the client
	// re-reads the message to obtain its redacted body.
	Links []domain.MessageLink
}

type QuotedMessageSecuritySnapshot struct {
	MessageID       string
	Status          domain.MessageStatus
	LinkSafetyState domain.MessageLinkSafety
	UpdatedAt       time.Time
}

type MessageSecuritySnapshotsInput struct {
	WorkspaceID      string
	ChannelID        string
	DMConversationID string
	CallerID         string
	MessageIDs       []string
}

// MessageSecuritySnapshots re-authorizes one visible target and returns only
// the security axes for requested messages. Invisible, missing and wrong-target
// ids all return the same Available=false sentinel, so the client can withdraw
// stale content without the batch becoming an existence oracle.
func (s *MessageService) MessageSecuritySnapshots(
	ctx context.Context, input MessageSecuritySnapshotsInput,
) ([]MessageSecuritySnapshot, error) {
	workspaceID := strings.TrimSpace(input.WorkspaceID)
	callerID := strings.TrimSpace(input.CallerID)
	channelID := strings.TrimSpace(input.ChannelID)
	dmConversationID := strings.TrimSpace(input.DMConversationID)
	if workspaceID == "" || callerID == "" || (channelID == "") == (dmConversationID == "") {
		return nil, fmt.Errorf("%w: workspace_id, caller_id, and exactly one target are required", domain.ErrInvalidInput)
	}
	messageIDs, err := normalizeMessageIDBatch(input.MessageIDs, MaxMessageSecuritySnapshotBatchSize)
	if err != nil {
		return nil, err
	}
	if err := s.authorizeTarget(ctx, workspaceID, channelID, dmConversationID, callerID); err != nil {
		return nil, err
	}

	stored, err := s.messages.ListMessageSecuritySnapshots(
		ctx, workspaceID, callerID, channelID, dmConversationID, messageIDs,
	)
	if err != nil {
		return nil, fmt.Errorf("list message security snapshots: %w", err)
	}
	result := make([]MessageSecuritySnapshot, 0, len(stored))
	for _, message := range stored {
		snapshot := MessageSecuritySnapshot{
			MessageID: message.MessageID, Available: message.Available,
			Status: message.Status, LinkSafetyState: message.LinkSafetyState, UpdatedAt: message.UpdatedAt,
		}
		if message.Available && message.Quoted != nil {
			snapshot.Quoted = &QuotedMessageSecuritySnapshot{
				MessageID: message.Quoted.MessageID, Status: message.Quoted.Status,
				LinkSafetyState: message.Quoted.LinkSafetyState, UpdatedAt: message.Quoted.UpdatedAt,
			}
		}
		result = append(result, snapshot)
	}
	return result, s.attachSnapshotLinks(ctx, workspaceID, result)
}

// attachSnapshotLinks hydrates the per-link state of the available, published
// snapshots (issue #807), through the same funnel the message reads use.
func (s *MessageService) attachSnapshotLinks(ctx context.Context, workspaceID string, snapshots []MessageSecuritySnapshot) error {
	ids := publishedSnapshotIDs(snapshots)
	if s.linkEntities == nil || len(ids) == 0 {
		return nil
	}
	bodies, err := s.linkEntities.LoadMessageBodies(ctx, ids)
	if err != nil {
		return fmt.Errorf("load bodies for security snapshots: %w", err)
	}
	messages := make([]domain.Message, 0, len(ids))
	for _, id := range ids {
		messages = append(messages, domain.Message{ID: id, Kind: domain.MessageKindUser, BodyText: bodies[id]})
	}
	if err := s.hydrateMessageLinks(ctx, workspaceID, messages); err != nil {
		return err
	}
	links := make(map[string][]domain.MessageLink, len(messages))
	for _, message := range messages {
		links[message.ID] = message.Links
	}
	for i := range snapshots {
		snapshots[i].Links = links[snapshots[i].MessageID]
	}
	return nil
}

// publishedSnapshotIDs lists the snapshots whose body a reader may see.
func publishedSnapshotIDs(snapshots []MessageSecuritySnapshot) []string {
	var ids []string
	for _, snapshot := range snapshots {
		if snapshot.Available && snapshot.Status == domain.MessageStatusActive {
			ids = append(ids, snapshot.MessageID)
		}
	}
	return ids
}

// MessageLinkSafetyStates reports the authoritative state of the caller's own
// withheld messages (RF-21).
//
// This is the client's recovery path, not an alternative to realtime. A verdict
// is announced over the websocket as it happens; this exists because that
// announcement is best-effort and an author whose connection was down while
// their message was refused would otherwise wait on an event that already came
// and went.
//
// It answers only about messages the caller wrote, and answers with a state and
// nothing else: no body, no URL, no verdict detail, no scan identifier. An id it
// will not talk about is absent from the result rather than reported as denied.
func (s *MessageService) MessageLinkSafetyStates(
	ctx context.Context, input LinkSafetyStatusInput,
) ([]domain.MessageLinkSafetyState, error) {
	workspaceID := strings.TrimSpace(input.WorkspaceID)
	senderID := strings.TrimSpace(input.SenderID)
	if workspaceID == "" || senderID == "" {
		return nil, fmt.Errorf("%w: workspace_id and sender_id are required", domain.ErrInvalidInput)
	}
	messageIDs, err := normalizeMessageIDBatch(input.MessageIDs, MaxLinkSafetyStatusBatchSize)
	if err != nil {
		return nil, err
	}
	states, err := s.messages.LinkSafetyStates(ctx, workspaceID, senderID, messageIDs)
	if err != nil {
		return nil, fmt.Errorf("read link safety states: %w", err)
	}
	return states, nil
}

// CreateChannelMessageInput is the caller-provided input for posting to a channel.
// Status, timestamps, edited_at, deleted_at, and workspace_id are not caller-settable.
type CreateChannelMessageInput struct {
	WorkspaceID     string
	ChannelID       string
	SenderID        string
	BodyText        string
	BodyFormat      domain.MessageBodyFormat
	ParentMessageID string
	// ForwardedFromMessageID remains reserved for RF-08 and is not exposed via HTTP.
	ForwardedFromMessageID string
	ReferencedMessageID    string
	// AttachmentIDs are candidate files.attachments ids supplied by the client
	// (RF-32). Everything about them is re-derived server-side; see
	// normalizeAttachmentIDs and the storage layer's invalid_attachments CTE.
	AttachmentIDs []string
	// IdempotencyKey makes a retried send return the original message. Optional,
	// and supplied by the client through the Idempotency-Key header — the same
	// contract forwarding already uses.
	IdempotencyKey string
	// Priority is the author's stated message priority (issue #821). Empty means
	// standard, so a client written before this field existed is not made to
	// spell out the default; anything outside the three declared values is
	// refused rather than quietly demoted.
	Priority domain.MessagePriority
	// AcknowledgementRequired asks this message's recipients to confirm receipt
	// explicitly (issue #824). Independent of Priority in the domain even though
	// the first release's composer only offers it on an urgent message.
	AcknowledgementRequired bool
	// PersistentNotifications asks this message to keep reminding the recipients
	// who have neither confirmed nor answered it (issue #825). Refused unless
	// Priority is urgent; the schedule itself is not caller-settable.
	PersistentNotifications bool
}

// CreateDMMessageInput is the caller-provided input for posting to a DM conversation.
// Status, timestamps, edited_at, deleted_at, and workspace_id are not caller-settable.
type CreateDMMessageInput struct {
	WorkspaceID     string
	ConversationID  string
	SenderID        string
	BodyText        string
	BodyFormat      domain.MessageBodyFormat
	ParentMessageID string
	// ForwardedFromMessageID remains reserved for RF-08 and is not exposed via HTTP.
	ForwardedFromMessageID string
	ReferencedMessageID    string
	// AttachmentIDs are candidate files.attachments ids supplied by the client
	// (RF-32), validated exactly as the channel path validates them.
	AttachmentIDs []string
	// IdempotencyKey makes a retried send return the original message, exactly as
	// on the channel path.
	IdempotencyKey string
	// Priority is the author's stated message priority, on the same terms as the
	// channel path's (issue #821).
	Priority domain.MessagePriority
	// AcknowledgementRequired asks for explicit confirmation, on the same terms
	// as the channel path's (issue #824).
	AcknowledgementRequired bool
	// PersistentNotifications asks for persistent reminders, on the same terms
	// as the channel path's (issue #825).
	PersistentNotifications bool
}

type ForwardChannelMessageInput struct {
	WorkspaceID          string
	DestinationChannelID string
	ActorID              string
	SourceMessageID      string
	IdempotencyKey       string
}

type ForwardChannelMessageOutput struct {
	Message  domain.Message
	Replayed bool
}

// ListChannelMessagesInput identifies the channel and caller for a message list.
type ListChannelMessagesInput struct {
	WorkspaceID  string
	ChannelID    string
	CallerID     string
	BeforeCursor string // opaque encoded cursor; empty = most recent page
	Limit        int    // 0 = default (50); capped at 100
}

// ListDMMessagesInput identifies the DM conversation and caller for a message list.
type ListDMMessagesInput struct {
	WorkspaceID    string
	ConversationID string
	CallerID       string
	BeforeCursor   string // opaque encoded cursor; empty = most recent page
	Limit          int    // 0 = default (50); capped at 100
}

// ListChannelMessagesOutput is the result of a paginated channel message list.
// Messages are sorted oldest-first. NextCursor is non-empty when an older page exists.
type ListChannelMessagesOutput struct {
	Messages   []domain.Message
	NextCursor string
}

// ListDMMessagesOutput is the result of a paginated DM message list.
// Messages are sorted oldest-first. NextCursor is non-empty when an older page exists.
type ListDMMessagesOutput struct {
	Messages   []domain.Message
	NextCursor string
}

// GetChannelMessageInput identifies a single channel message to fetch.
type GetChannelMessageInput struct {
	WorkspaceID string
	ChannelID   string
	CallerID    string
	MessageID   string
}

// GetDMMessageInput identifies a single DM message to fetch.
type GetDMMessageInput struct {
	WorkspaceID    string
	ConversationID string
	CallerID       string
	MessageID      string
}

// ResolveMessageReferencesInput identifies destination messages whose RF-09
// references must be re-authorized for the current caller.
type ResolveMessageReferencesInput struct {
	WorkspaceID      string
	ChannelID        string
	DMConversationID string
	CallerID         string
	MessageIDs       []string
}

type MessageReferenceResolution struct {
	MessageID string
	Reference domain.MessageReference
}

type EditMessageInput struct {
	WorkspaceID string
	MessageID   string
	EditorID    string
	Body        string
	BodyFormat  domain.MessageBodyFormat
}

type DeleteMessageInput struct {
	WorkspaceID string
	MessageID   string
	RequesterID string
}

type GetMessageEditHistoryInput struct {
	WorkspaceID string
	MessageID   string
	CallerID    string
	Limit       int
	Offset      int
}

// MessageService handles message creation and listing for channels and DM conversations.
type MessageService struct {
	channels         storage.ChannelStore
	dms              storage.DMStore
	messages         storage.MessageStore
	mentionLabels    MentionLabelCache
	mentionLabelsTTL time.Duration
	publisherMu      sync.RWMutex
	publisher        MessageEventPublisher // optional; nil means no broadcast

	publishSlots      chan struct{}
	droppedPublishCnt atomic.Int64

	// linkSafety is the RF-21 gate. Nil means the deployment did not enable the
	// check and every path behaves exactly as it did before it existed.
	linkSafety URLSafetyChecker
	// linkEntities is the per-link read model (issue #807): targets, previews
	// and the bodies the projection withheld. Nil means links are not hydrated.
	linkEntities LinkEntityStore
	// linkPreviewEnabled gates whether stored previews are served at all.
	linkPreviewEnabled bool
	// linkScanCapacity is what a workspace, and the deployment, may spend on new
	// provider work. Zero values disable the corresponding ceiling.
	linkScanCapacity storage.LinkScanCapacity
	// admissionMetrics reports capacity decisions. Nil is the no-op reporter.
	admissionMetrics          *urlsafety.PipelineMetrics
	maxMessageAttachments     int
	maxMessageAttachmentBytes int64
	webhookEnqueuer           WebhookEventEnqueuer
	webhookAttachments        WebhookAttachmentReader
	// sequences is set while timelines are in message_seq order (issue #1221).
	sequences MessageSequenceReader
}

// WebhookAttachmentReader loads structured rich cards attached to incoming
// webhook messages so message reads hydrate them without N+1 queries.
type WebhookAttachmentReader interface {
	ListWebhookAttachments(ctx context.Context, workspaceID string, messageIDs []string) (map[string][]domain.WebhookAttachment, error)
}

// WebhookMentionReader optionally loads server-validated mentions stored for
// incoming webhook messages on read paths.
type WebhookMentionReader interface {
	ListWebhookMentions(ctx context.Context, workspaceID string, messageIDs []string) (map[string][]domain.WebhookMention, error)
}

// MessageSequenceReader reads one message's position in its conversation.
type MessageSequenceReader interface {
	MessageSequence(ctx context.Context, workspaceID, messageID string) (*int64, error)
}

// WithMessageSequences puts timelines in message_seq order (issue #1221): a
// listing without a cursor starts in it, and a message served on its own says
// where it goes. Without it every timeline is in (created_at, id) order.
func (s *MessageService) WithMessageSequences(reader MessageSequenceReader) *MessageService {
	s.sequences = reader
	return s
}

// loadSequence fills msg.Seq while timelines are in message_seq order.
func (s *MessageService) loadSequence(ctx context.Context, msg *domain.Message) error {
	if s.sequences == nil {
		return nil
	}
	seq, err := s.sequences.MessageSequence(ctx, msg.WorkspaceID, msg.ID)
	if err != nil {
		return fmt.Errorf("load message sequence: %w", err)
	}
	msg.Seq = seq
	return nil
}

// WithWebhookAttachmentReader attaches the reader used to hydrate
// integration message rich cards on read paths.
func (s *MessageService) WithWebhookAttachmentReader(reader WebhookAttachmentReader) *MessageService {
	s.webhookAttachments = reader
	return s
}

// SetMentionLabelCache enables the optional read-through cache. Configure it
// during application startup, before serving requests.
func (s *MessageService) SetMentionLabelCache(cache MentionLabelCache) {
	s.mentionLabels = cache
}

// SetMentionLabelCacheTTL overrides the cache entry lifetime (default 45s).
// Lower values propagate display-name changes and account deactivation
// ("right to be forgotten") faster, at the cost of more load on Valkey.
func (s *MessageService) SetMentionLabelCacheTTL(ttl time.Duration) {
	if ttl <= 0 {
		return
	}
	s.mentionLabelsTTL = ttl
}

// NewMessageService creates a MessageService backed by the provided stores.
func NewMessageService(channels storage.ChannelStore, dms storage.DMStore, messages storage.MessageStore) *MessageService {
	return &MessageService{
		channels:                  channels,
		dms:                       dms,
		messages:                  messages,
		mentionLabelsTTL:          defaultMentionLabelCacheTTL,
		publishSlots:              make(chan struct{}, DefaultPublishQueueCapacity),
		maxMessageAttachments:     domain.MaxMessageAttachments,
		maxMessageAttachmentBytes: domain.DefaultMaxMessageAttachmentBytes,
	}
}

func (s *MessageService) WithMessageAttachmentLimits(count int, bytes int64) *MessageService {
	if count > 0 && count <= domain.MaxMessageAttachments {
		s.maxMessageAttachments = count
	}
	if bytes > 0 {
		s.maxMessageAttachmentBytes = bytes
	}
	return s
}

// SetPublisher attaches an event publisher. Call after creating both the service
// and the hub (e.g. in app.New). Safe for concurrent use with message creation.
func (s *MessageService) SetPublisher(p MessageEventPublisher) {
	s.publisherMu.Lock()
	defer s.publisherMu.Unlock()
	s.publisher = p
}

func (s *MessageService) getPublisher() MessageEventPublisher {
	s.publisherMu.RLock()
	defer s.publisherMu.RUnlock()
	return s.publisher
}

// SetWebhookEnqueuer attaches the best-effort outgoing webhook outbox enqueuer.
func (s *MessageService) SetWebhookEnqueuer(enqueuer WebhookEventEnqueuer) {
	s.webhookEnqueuer = enqueuer
}

// DroppedPublishCount returns how many post-persist broadcasts were dropped
// because the bounded async publish queue was saturated. Message persistence is
// not rolled back when this counter increments.
func (s *MessageService) DroppedPublishCount() int64 {
	return s.droppedPublishCnt.Load()
}

// CreateChannelMessage posts a message to a channel.
// The sender must be an active workspace member visible to the channel.
// Private channels additionally require active channel membership.
// Archived channels are denied. Cross-workspace targets are denied.
// The caller cannot set status, timestamps, edited_at, or deleted_at.
func (s *MessageService) CreateChannelMessage(ctx context.Context, input CreateChannelMessageInput) (domain.Message, error) {
	workspaceID := strings.TrimSpace(input.WorkspaceID)
	request, err := normalizeCreateRequest(createRequestInput{
		WorkspaceID: workspaceID, TargetID: input.ChannelID, TargetField: "channel_id",
		SenderID: input.SenderID, BodyText: input.BodyText,
		BodyFormat: input.BodyFormat, AttachmentIDs: input.AttachmentIDs,
		Priority: input.Priority, AcknowledgementRequired: input.AcknowledgementRequired,
		PersistentNotifications: input.PersistentNotifications,
	}, s.maxMessageAttachments)
	if err != nil {
		return domain.Message{}, err
	}
	channelID, senderID := request.TargetID, request.SenderID
	body, bodyFormat, attachmentIDs := request.Body, request.BodyFormat, request.AttachmentIDs

	// SQL-enforce channel visibility: workspace active + workspace member active +
	// channel active + private-channel membership. Returns ErrNotFound for all
	// invisible targets (non-enumerating).
	//
	// This is the authorization a replay needs too, which is why it stays here
	// rather than moving below with the fan-out bound: a sender who has since
	// lost access to the channel must not be able to read their old message back
	// by presenting its key.
	if _, err := s.channels.GetVisibleChannelByID(ctx, workspaceID, channelID, senderID); err != nil {
		return domain.Message{}, err
	}
	// RF-21, after authorization and before anything is written. After, so an
	// unauthorized caller cannot spend provider quota on a channel they cannot
	// post to; before, so a refusal leaves no row, no attachment binding and no
	// broadcast — the publish below is reached only by a message that committed.
	// Idempotency first, before anything external: a retry asks for the message
	// that already exists, not for a second one.
	replayInput := channelReplayInput(workspaceID, request, input)
	existing, replayed, err := s.resolveCreateReplayOrAdmit(ctx, replayInput, acknowledgementFanout{
		WorkspaceID: workspaceID, ChannelID: channelID, SenderID: senderID,
		Required: request.asksPerRecipient(),
	})
	if err != nil || replayed {
		return existing, err
	}
	mentions, err := s.resolveOutgoingMentions(ctx, workspaceID, channelID, "", false, senderID, body, bodyFormat)
	if err != nil {
		return domain.Message{}, err
	}
	// persistedBody is the one representation from here on: mentions have been
	// resolved and rewritten, and this exact text is what is classified,
	// fingerprinted and stored, so the link occurrences the store associates
	// are the ones every later read re-derives from the body it finds. A label
	// the client typed inside a mention never becomes a target.
	persistedBody := mentions.Body
	mentionedUserIDs, mentionedChannelIDs := mentions.UserIDs, mentions.ChannelIDs
	// RF-21 is asynchronous, so this yields one of three outcomes: publish now,
	// withhold, or refuse. Only the refusal returns here.
	links, err := s.classifyBodyLinks(ctx, workspaceID, persistedBody)
	if err != nil {
		return domain.Message{}, err
	}

	refs, err := s.validateCreateReferences(ctx, createReferenceInput{
		WorkspaceID: workspaceID, ChannelID: channelID, SenderID: senderID,
		TargetType: "channel", TargetID: channelID,
		ParentMessageID: input.ParentMessageID, ForwardedFromMessageID: input.ForwardedFromMessageID,
		ReferencedMessageID: input.ReferencedMessageID,
	})
	if err != nil {
		return domain.Message{}, err
	}
	parentID, forwardedID, referencedID := refs.ParentID, refs.ForwardedID, refs.ReferencedID

	msg, err := s.persistMessage(ctx, storage.CreateMessageInput{
		WorkspaceID:             workspaceID,
		ChannelID:               channelID,
		SenderID:                senderID,
		Kind:                    domain.MessageKindUser,
		BodyText:                persistedBody,
		BodyFormat:              bodyFormat,
		ParentMessageID:         parentID,
		ForwardedFromMessageID:  forwardedID,
		ReferencedMessageID:     referencedID,
		MentionedUserIDs:        mentionedUserIDs,
		MentionedChannelIDs:     mentionedChannelIDs,
		AttachmentIDs:           attachmentIDs,
		MaxAttachmentBytes:      s.maxMessageAttachmentBytes,
		Priority:                request.Priority,
		AcknowledgementRequired: request.AcknowledgementRequired,
		PersistentNotifications: request.PersistentNotifications,
	}, links, persistedBody, replayInput, "create channel message")
	if err != nil {
		return domain.Message{}, err
	}
	return s.announceCreatedMessage(ctx, workspaceID, senderID, "channel", channelID, msg, links), nil
}

// The four steps a send goes through before it is a row, extracted because both
// create paths perform each one identically and were carrying their own copy.
//
// The split follows what the steps actually are, not an arbitrary line count:
// normalise the request, resolve the mentions in it, validate the messages it
// points at, and — after persistence — decide whether anybody is told about it.
// Authorization is deliberately *not* among them: a channel and a DM authorize
// differently, and folding two different rules into one helper is how the wrong
// one gets applied.

// createRequestInput is the raw, untrusted shape of a send.
// CheckScheduled reports whether the sender may currently post this message to
// the channel or DM/group conversation, with the same rules (and the same
// non-enumerating not found) as a send: the target, then the messages it points
// at, then how many people it would ask to confirm. Scheduling (issue #1367)
// uses it to refuse up front what the send would refuse later, and to name what
// a refused send ran into. The attachments are the store's to check: it reads
// them under the same lock that keeps them.
func (s *MessageService) CheckScheduled(ctx context.Context, in ScheduleMessageInput) error {
	refs := createReferenceInput{
		WorkspaceID: in.WorkspaceID, SenderID: in.SenderID, TargetType: in.TargetType, TargetID: in.TargetID,
		ParentMessageID: in.ParentMessageID, ReferencedMessageID: in.ReferencedMessageID,
	}
	var err error
	switch in.TargetType {
	case domain.ScheduledTargetChannel:
		refs.ChannelID = in.TargetID
		_, err = s.channels.GetVisibleChannelByID(ctx, in.WorkspaceID, in.TargetID, in.SenderID)
	case domain.ScheduledTargetDM:
		refs.DMConversationID = in.TargetID
		_, err = s.dms.GetVisibleConversationByID(ctx, in.WorkspaceID, in.TargetID, in.SenderID)
	default:
		err = fmt.Errorf("%w: unknown target type", domain.ErrInvalidInput)
	}
	if err != nil {
		return err
	}
	if _, err := s.validateCreateReferences(ctx, refs); err != nil {
		return err
	}
	return s.assertAcknowledgementFanoutAllowed(ctx, acknowledgementFanout{
		WorkspaceID: in.WorkspaceID, ChannelID: refs.ChannelID, ConversationID: refs.DMConversationID,
		SenderID: in.SenderID, Required: in.AcknowledgementRequired || in.PersistentNotifications,
	})
}

// AttachmentLimits is how many files one message may carry, and their total size.
func (s *MessageService) AttachmentLimits() (int, int64) {
	return s.maxMessageAttachments, s.maxMessageAttachmentBytes
}

type createRequestInput struct {
	WorkspaceID string
	TargetID    string
	// TargetField names the target in the error message, so a caller is told
	// which field they omitted rather than a generic one.
	TargetField   string
	SenderID      string
	BodyText      string
	BodyFormat    domain.MessageBodyFormat
	AttachmentIDs []string
	Priority      domain.MessagePriority
	// AcknowledgementRequired is the author asking for explicit confirmation
	// (issue #824), exactly as the request stated it. Nothing normalises it:
	// absence and false are the same request.
	AcknowledgementRequired bool
	// PersistentNotifications is the author asking for reminders (issue #825),
	// exactly as the request stated it. Validated against the priority rather
	// than normalised — see normalizeCreateRequest.
	PersistentNotifications bool
}

// createRequest is the same send after normalisation: trimmed, bounded, and with
// every value in the form the rest of the path expects.
type createRequest struct {
	TargetID      string
	SenderID      string
	Body          string
	BodyFormat    domain.MessageBodyFormat
	AttachmentIDs []string
	Priority      domain.MessagePriority
	// AcknowledgementRequired travels with the normalised send so the bound
	// check and the replay fingerprint read it from one shape rather than from
	// two differently-typed input structs.
	AcknowledgementRequired bool
	// PersistentNotifications travels with it for the same reason, and matters
	// to the same two readers: reminders write the same per-recipient rows the
	// bound counts, and a send that asks for them is a different operation from
	// one that does not.
	PersistentNotifications bool
}

// asksPerRecipient reports whether this send writes a per-recipient row for
// everyone it reaches — because it asked for confirmation, because it asked for
// reminders, or both (issues #824, #825).
//
// One question, because there is one set of rows and therefore one fan-out to
// bound. Asking the two flags separately at each call site is how one of them
// ends up bounded and the other does not.
func (r createRequest) asksPerRecipient() bool {
	return r.AcknowledgementRequired || r.PersistentNotifications
}

// normalizeCreateRequest applies the rules that hold for any send, before
// anything is authorized, queried or written.
//
// Everything here is decidable from the request alone — required fields,
// attachment count and shape, body length, body format — which is why it runs
// first: input that could never name a valid message costs no query and no
// provider quota.
func normalizeCreateRequest(input createRequestInput, maxAttachments int) (createRequest, error) {
	request := createRequest{
		TargetID: strings.TrimSpace(input.TargetID),
		SenderID: strings.TrimSpace(input.SenderID),
		Body:     strings.TrimSpace(input.BodyText),
	}
	if strings.TrimSpace(input.WorkspaceID) == "" || request.TargetID == "" || request.SenderID == "" {
		return createRequest{}, fmt.Errorf("%w: workspace_id, %s, and sender_id are required",
			domain.ErrInvalidInput, input.TargetField)
	}
	attachmentIDs, err := normalizeAttachmentIDs(input.AttachmentIDs, maxAttachments)
	if err != nil {
		return createRequest{}, err
	}
	if err := validateMessageContent(request.Body, len(attachmentIDs)); err != nil {
		return createRequest{}, err
	}
	bodyFormat, err := normalizeBodyFormat(input.BodyFormat)
	if err != nil {
		return createRequest{}, err
	}
	// The domain owns which priorities exist; this is the one call that applies
	// that rule to a send, for both targets, before anything is authorized or
	// written (issue #821).
	priority, err := domain.NormalizeMessagePriority(input.Priority)
	if err != nil {
		return createRequest{}, err
	}
	// The one rule binding reminders to the priority axis (issue #825), applied
	// here so both create paths are held to it and neither can forget: the
	// composer only offers the toggle on an urgent message, and a request that
	// ignores that is refused rather than quietly sent without reminders.
	if err := domain.ValidatePersistentNotifications(priority, input.PersistentNotifications); err != nil {
		return createRequest{}, err
	}
	request.AttachmentIDs, request.BodyFormat, request.Priority = attachmentIDs, bodyFormat, priority
	request.AcknowledgementRequired = input.AcknowledgementRequired
	request.PersistentNotifications = input.PersistentNotifications
	return request, nil
}

// acknowledgementFanout names the conversation whose recipient bound a *new*
// send must respect (issue #824). Exactly one of ChannelID and ConversationID
// is set, which is what lets the two create paths describe their own target
// without a second assertion function apiece.
type acknowledgementFanout struct {
	WorkspaceID    string
	ChannelID      string
	ConversationID string
	SenderID       string
	// Required is the send's own flag — either of them. A message that asks for
	// confirmation and a message that asks for reminders write the same
	// per-recipient rows, so they are bounded by the same ceiling and a send
	// that asks for reminders alone must not slip past it (issue #825). When
	// neither was asked for there is no bound to check and no query to spend,
	// which is almost every message.
	Required bool
}

// resolveCreateReplayOrAdmit answers a retried send from what is already
// persisted and, only when there is nothing to replay, checks the preconditions
// that belong to creating a new message.
//
// The two live in one function because their order is the correctness property,
// not a preference. A replay returns a message that already exists: it creates
// nothing, asks nobody to confirm anything and writes no recipient rows, so
// re-deciding whether a *new* fan-out would be allowed has nothing to decide.
// Worse, it is a decision over mutable state — the conversation's membership —
// so applying it to a replay makes a retry's success depend on who joined since
// the original send. A message created when the conversation had 199 eligible
// recipients would stop being retrievable the moment it had 201, which is
// exactly the idempotency contract this path exists to keep.
//
// Writing it as two statements at each call site would leave that ordering to
// whoever edits the function next. Writing it here makes the guard unreachable
// on a replay by construction.
//
// Authorization is deliberately *not* part of this: whether the sender may
// still reach the target at all is decided by the caller, before this runs, and
// a replay is subject to it exactly as a new send is.
func (s *MessageService) resolveCreateReplayOrAdmit(
	ctx context.Context, replayInput storage.CreateReplayInput, fanout acknowledgementFanout,
) (domain.Message, bool, error) {
	existing, replayed, err := s.resolveCreateReplay(ctx, replayInput)
	if err != nil || replayed {
		return existing, replayed, err
	}
	return domain.Message{}, false, s.assertAcknowledgementFanoutAllowed(ctx, fanout)
}

// assertAcknowledgementFanoutAllowed refuses a send that would ask more than
// domain.MaxAcknowledgementRecipients people to confirm receipt (issue #824).
//
// It is a precondition of creating a message and of nothing else. It runs after
// authorization, so a caller who cannot post here cannot use it to measure a
// conversation they have no access to, and after the replay lookup, so a retry
// of a send that already succeeded is never judged against a membership that
// has grown since — the same position #776's @all bound already occupies on the
// DM path, and for the same reason.
//
// It costs a query only for a send that actually asked for something, and the
// count stops one row past the bound rather than walking the roster — so an
// oversized channel is judged as cheaply as a barely-oversized one and the
// number that comes back is never its real size.
//
// It is a pre-flight and not the authority. CreateMessage re-applies the
// identical, equally early-stopped rule inside the same statement as the INSERT
// (invalid_acknowledgement_fanout), over the very snapshot that materialises the
// rows — so a conversation that grows past the bound in the gap between this
// call and that statement is caught there, and the count and the write can never
// describe different sets. What this adds is the specific answer: a caller told
// "too many" learns so from here, where the refusal can carry
// ErrAcknowledgementRecipientsExceeded, rather than from the statement, whose
// only vocabulary for "wrote nothing" is the non-enumerating ErrNotFound it owes
// every other refusal. The same division of labour #776 uses for @all.
func (s *MessageService) assertAcknowledgementFanoutAllowed(
	ctx context.Context, fanout acknowledgementFanout,
) error {
	if !fanout.Required {
		return nil
	}
	eligible, err := s.messages.CountAcknowledgementRecipientsUpTo(
		ctx, fanout.WorkspaceID, fanout.ChannelID, fanout.ConversationID, fanout.SenderID,
		domain.MaxAcknowledgementRecipients+1,
	)
	if err != nil {
		return fmt.Errorf("count acknowledgement recipients: %w", err)
	}
	if eligible > domain.MaxAcknowledgementRecipients {
		return domain.ErrAcknowledgementRecipientsExceeded
	}
	return nil
}

// outgoingMentions is a body with its mentions resolved: the ids the message
// records, and the text rewritten to carry the labels those ids currently have.
type outgoingMentions struct {
	Body       string
	UserIDs    []string
	ChannelIDs []string
	// AllMention is set when the body carries an "all" token in a group DM
	// (issue #776) — the one case where @all must expand into real recipients.
	// It is never set for a channel: channel @all keeps its existing, purely
	// textual behavior, so this field is the entire delta between the two.
	AllMention bool
}

// canonicalAllMentionLabel is the only label a canonical "all" token may ever
// render with. It is forced onto every valid token below regardless of what
// the client sent, the same unconditional overwrite rewriteMentionLabels
// already applies to every resolved user/channel label — a client's claimed
// label has never been trusted here, "all" is not an exception.
const canonicalAllMentionLabel = "all"

// canonicalizeAllMentionTokens is the group-DM authoritative gate against a
// forged "all" token (issue #776, SR-001).
//
// The codec's grammar accepts any UUID as an "all" token's id — @[Ana](mention:all:<uuid>)
// parses just as validly as the canonical @[all](mention:all:00000000-0000-0000-0000-000000000000)
// — but only the reserved nil UUID actually names the group-wide broadcast;
// nothing else does. Two things follow:
//
//   - an "all" token whose id is not that sentinel names nothing this build
//     recognizes and is refused outright, the same way an unauthorized
//     user/channel id already is by validateMentionRefs;
//   - every token whose id *is* the sentinel has its label forced to "all" via
//     the very same rewriteMentionLabels every other mention already goes
//     through, so a client cannot dress the group-wide broadcast up as an
//     ordinary mention of somebody named "Ana": whatever a forger writes for
//     the label is discarded, not merely validated.
//
// Only called on the authoritative group-DM send/edit path — never for a
// channel, where "all" stays exactly the purely textual token it always was,
// and never for a 1:1 DM, which rejects "all" before this is reached.
func canonicalizeAllMentionTokens(body string) (string, error) {
	ids := allMentionTokenIDs(body)
	if len(ids) == 0 {
		return body, nil
	}
	for _, id := range ids {
		if id != uuid.Nil.String() {
			return "", fmt.Errorf("%w: invalid mention", domain.ErrInvalidInput)
		}
	}
	return rewriteMentionLabels(body, map[string]string{"all:" + uuid.Nil.String(): canonicalAllMentionLabel}), nil
}

// resolveOutgoingMentions authorizes the mentions in a body and rewrites their
// labels.
//
// Only v3 bodies carry mention tokens, and a body with none does no work at all
// — no query, no rewrite. The authorization is the point: a mention is resolved
// against what the *sender* may see in this target, so naming a private channel
// or a user they cannot reach is refused here rather than leaking a label.
//
// isGroupDM is meaningless (and ignored) for a channel body, where
// dmConversationID is always empty; for a DM it is the caller's own freshly
// re-derived DMConversation.Type, never the client's say-so. @all reaches a
// 1:1 DM the same way it always has — rejected outright — and reaches a group
// DM only by setting outgoingMentions.AllMention, never by joining UserIDs:
// the actual recipient set is resolved from chat.dm_members inside the same
// statement that inserts the message (storage.CreateMessage), under that
// statement's own database snapshot — not from anything computed here, and
// not a promise that the send blocks on a concurrent membership write; see
// the CreateMessageInput.MentionAllGroupMembers doc for the precise claim.
func (s *MessageService) resolveOutgoingMentions(
	ctx context.Context, workspaceID, channelID, dmConversationID string, isGroupDM bool, senderID, body string,
	bodyFormat domain.MessageBodyFormat,
) (outgoingMentions, error) {
	mentions := outgoingMentions{Body: body}
	if bodyFormat != domain.MessageBodyFormatV3 {
		return mentions, nil
	}
	hasAllMention := hasMentionKind(body, "all")
	if dmConversationID != "" && hasAllMention && !isGroupDM {
		return outgoingMentions{}, fmt.Errorf("%w: invalid mention", domain.ErrInvalidInput)
	}
	mentions.AllMention = dmConversationID != "" && isGroupDM && hasAllMention
	if mentions.AllMention {
		canonicalBody, err := canonicalizeAllMentionTokens(body)
		if err != nil {
			return outgoingMentions{}, err
		}
		body = canonicalBody
		mentions.Body = body
	}
	mentions.UserIDs, mentions.ChannelIDs = extractMentionIDs(body)
	if len(mentions.UserIDs)+len(mentions.ChannelIDs) == 0 {
		return mentions, nil
	}
	labels, err := s.messages.ResolveAuthorizedMentionLabels(
		ctx, workspaceID, channelID, dmConversationID, senderID, mentions.UserIDs, mentions.ChannelIDs,
	)
	if err != nil {
		return outgoingMentions{}, fmt.Errorf("resolve authorized mention labels: %w", err)
	}
	if err := validateMentionRefs(mentions.UserIDs, mentions.ChannelIDs, labels); err != nil {
		return outgoingMentions{}, err
	}
	mentions.Body = rewriteMentionLabels(mentions.Body, labels)
	return mentions, nil
}

// createReferenceInput names the three messages a send may point at, and the
// target it is being posted to.
type createReferenceInput struct {
	WorkspaceID      string
	ChannelID        string
	DMConversationID string
	SenderID         string
	// TargetType and TargetID describe where this message is going, and exist
	// only to refuse a reference that points back at it.
	TargetType             string
	TargetID               string
	ParentMessageID        string
	ForwardedFromMessageID string
	ReferencedMessageID    string
}

// createReferences is the validated result: ids that exist, belong to this
// workspace, and are readable by the sender. Empty means "none given".
type createReferences struct {
	ParentID     string
	ForwardedID  string
	ReferencedID string
}

// validateCreateReferences checks every message a send points at.
//
// Each is validated against the sender's current access, so a reference cannot
// be used to pull content out of somewhere they cannot read — and every failure
// is the same non-enumerating error, so a caller cannot tell "does not exist"
// from "exists but is not yours".
//
// The last rule is the one that needs the target: a cross-target reference to
// the conversation the message is already being posted to is not a reference,
// it is a self-link, and RF-09 refuses it.
func (s *MessageService) validateCreateReferences(
	ctx context.Context, input createReferenceInput,
) (createReferences, error) {
	parentID, err := s.validateRefMessage(ctx, input.WorkspaceID, input.ChannelID,
		input.DMConversationID, input.SenderID, strings.TrimSpace(input.ParentMessageID))
	if err != nil {
		return createReferences{}, err
	}
	forwardedID, err := s.validateRefMessage(ctx, input.WorkspaceID, input.ChannelID,
		input.DMConversationID, input.SenderID, strings.TrimSpace(input.ForwardedFromMessageID))
	if err != nil {
		return createReferences{}, err
	}
	referencedID, reference, err := s.validateReferencedMessage(ctx, input.WorkspaceID,
		input.SenderID, strings.TrimSpace(input.ReferencedMessageID))
	if err != nil {
		return createReferences{}, err
	}
	if reference != nil && reference.TargetType == input.TargetType && reference.TargetID == input.TargetID {
		return createReferences{}, domain.ErrInvalidMessageReference
	}
	return createReferences{ParentID: parentID, ForwardedID: forwardedID, ReferencedID: referencedID}, nil
}

// announceCreatedMessage completes a persisted message and decides who learns
// about it.
//
// Two things, and they belong together because the second depends on the first
// being finished. The reference preview is resolved *again*, after the write,
// because the one obtained during validation describes a moment that has passed:
// authorization and source state may both have changed while the row was being
// persisted, and the response must never serialize the older answer.
//
// Since issue #807 every created message is announced: its links carry their
// own states, and a link nobody has cleared yet is simply not clickable. The
// URLs that already hold a fresh clearance are queued for a preview here, so a
// card for a well-known link appears without waiting for a worker pass.
func (s *MessageService) announceCreatedMessage(
	ctx context.Context, workspaceID, senderID, targetType, targetID string,
	msg domain.Message, links linkDecision,
) domain.Message {
	s.queueLinkPreviews(ctx, workspaceID, links.SafeURLs)
	created := []domain.Message{msg}
	if err := s.enrichMessages(ctx, workspaceID, senderID, created); err != nil {
		msg.Reference = &domain.MessageReference{Available: false}
	} else {
		msg = created[0]
	}
	// The message is committed whatever this answers. Without its position a
	// client asks for the message, which carries it.
	_ = s.loadSequence(ctx, &msg)
	s.publishMessageCreated(ctx, workspaceID, targetType, targetID, msg)
	s.enqueueMessageWebhook(ctx, domain.WebhookEventMessageCreated, msg, map[string]any{
		"message_id": msg.ID,
		"sender_id":  msg.SenderID,
		"text":       msg.BodyText,
	})
	// A published reply resolves its author's own pending request on the parent
	// (issue #824), so the person who asked is exactly the one holding a summary
	// that just went stale. Empty for a message that answers nothing, which the
	// helper treats as nothing to announce.
	s.publishAcknowledgementUpdated(ctx, msg, msg.ParentMessageID)
	return msg
}

// createIdentity is everything about a send that makes it *this* send.
//
// The previous round compared only the body, which meant a key reused with the
// same text but a different attachment, format, parent or reference replayed the
// original — the caller believed their new message had been created, and it had
// not. Every field the create statement persists is here; a field that changes
// what gets written must be added, and the version tag below is how that change
// is made visible rather than silent.
type createIdentity struct {
	DestinationType     string
	DestinationID       string
	BodyText            string
	BodyFormat          string
	ParentMessageID     string
	ForwardedFromID     string
	ReferencedMessageID string
	AttachmentIDs       []string
	// Priority is part of the identity because it changes what gets written
	// (issue #821). Without it a key reused for the same body at a different
	// priority would replay as the original — the one case where a caller asked
	// for something different and would be told nothing.
	Priority domain.MessagePriority
	// AcknowledgementRequired is part of the identity for the same reason
	// Priority is (issue #824): the same text sent once plainly and once asking
	// for confirmation are two different sends, and a key reused across them
	// must conflict rather than replay the one that asked for nothing.
	AcknowledgementRequired bool
	// PersistentNotifications is part of the identity for the same reason again
	// (issue #825): the same urgent text sent once quietly and once with
	// reminders are two different sends, and a key reused across them must
	// conflict rather than replay the silent one.
	PersistentNotifications bool
}

// createIdentityVersion tags the fingerprint's construction, so adding a field
// invalidates old values rather than letting a request that differs in the new
// field compare equal to one recorded before it existed.
const createIdentityVersion = "create.v1"
const orderedAttachmentIdentityVersion = "create.v2"

// priorityIdentityVersion tags a send that states a non-default priority
// (issue #821).
//
// Only such a send uses it. A standard-priority message — every message any
// released client can produce — hashes exactly as it did before this field
// existed, so keys already in flight when this ships still replay instead of
// becoming conflicts. The version is what keeps that compatibility honest: a
// v1 fingerprint now provably means "standard", because anything else is v3.
const priorityIdentityVersion = "create.v3"

// acknowledgementIdentityVersion tags a send that asks for acknowledgement
// (issue #824).
//
// Only such a send uses it, on exactly the terms v3 established: a send that
// asks for nothing hashes as it did before this field existed, so keys already
// in flight when this ships still replay. A v1, v2 or v3 fingerprint now
// provably means "asked for no acknowledgement", because anything else is v4.
const acknowledgementIdentityVersion = "create.v4"

// persistentNotificationsIdentityVersion tags a send that asks for persistent
// reminders (issue #825).
//
// Only such a send uses it, on exactly the terms v3 and v4 established: a send
// that asks for no reminders hashes as it did before this field existed, so keys
// already in flight when this ships still replay. Anything below v5 now provably
// means "asked for no reminders".
const persistentNotificationsIdentityVersion = "create.v5"

// fingerprint serialises the identity deterministically.
//
// Length-prefixed rather than delimited, so no combination of fields can be
// confused with a different one by concatenation — ("ab","c") and ("a","bc")
// must not hash alike. Zero and one attachment retain create.v1 compatibility;
// a multi-attachment message uses create.v2 and preserves order because that
// order is rendered to every recipient; a send that states a non-default
// priority uses create.v3 and appends it; one that asks for acknowledgement
// uses create.v4 and appends that. Everything else is taken in a fixed order.
func (i createIdentity) fingerprint() string {
	fields := []string{
		i.version(),
		i.DestinationType, i.DestinationID,
		i.BodyText, i.BodyFormat,
		i.ParentMessageID, i.ForwardedFromID, i.ReferencedMessageID,
	}
	if i.statesPriority() {
		fields = append(fields, string(i.Priority))
	}
	if i.AcknowledgementRequired {
		fields = append(fields, "acknowledgement")
	}
	if i.PersistentNotifications {
		fields = append(fields, "persistent_notifications")
	}
	fields = append(fields, i.AttachmentIDs...)

	digest := sha256.New()
	for _, field := range fields {
		writeFingerprintField(digest, field)
	}
	return hex.EncodeToString(digest.Sum(nil))
}

// statesPriority reports whether this send asked for something other than the
// default. A standard or omitted priority states nothing, which is what keeps
// its fingerprint identical to one recorded before the field existed.
func (i createIdentity) statesPriority() bool {
	return i.Priority != "" && i.Priority != domain.MessagePriorityStandard
}

// version names the construction this identity is hashed under, most specific
// first. Each implies the ones below it: every version appends a field the
// earlier ones do not have, so naming the outermost already describes a
// distinct serialisation.
func (i createIdentity) version() string {
	switch {
	case i.PersistentNotifications:
		return persistentNotificationsIdentityVersion
	case i.AcknowledgementRequired:
		return acknowledgementIdentityVersion
	case i.statesPriority():
		return priorityIdentityVersion
	case len(i.AttachmentIDs) > 1:
		return orderedAttachmentIdentityVersion
	default:
		return createIdentityVersion
	}
}

// persistMessage writes the message and resolves a concurrent replay.
//
// It carries the three things both create paths must get right and were
// repeating verbatim: the link-safety decision (initial status, the URLs to wait
// on, and the fingerprint binding the eventual promotion to this content), the
// idempotency key and its operation identity, and the read-back when two
// identical sends race and this one loses.
//
// The caller keeps everything that genuinely differs between a channel and a DM
// — authorization, references, mentions — and hands over only the part that is
// the same.
func (s *MessageService) persistMessage(
	ctx context.Context, input storage.CreateMessageInput, links linkDecision,
	body string, replayInput storage.CreateReplayInput, operation string,
) (domain.Message, error) {
	input.Status = links.messageStatus()
	input.LinkSafetyState = links.aggregateState()
	input.LinkScanURLs = links.URLs
	input.LinkSafetyFingerprint = links.fingerprint(body)
	input.IdempotencyKey = replayInput.IdempotencyKey
	input.RequestFingerprint = replayInput.RequestFingerprint

	msg, err := s.messages.CreateMessage(ctx, input)
	switch {
	case errors.Is(err, storage.ErrCreateReplay):
		return s.readBackRaceWinner(ctx, replayInput)
	case err != nil:
		return domain.Message{}, fmt.Errorf("%s: %w", operation, err)
	}
	return msg, nil
}

// channelReplayInput describes a channel send as an idempotent operation.
//
// The key alone is not the identity: the destination, the sender and every field
// that changes what gets written are, so a key reused for a different send is a
// conflict rather than a replay of something the caller did not ask for.
func channelReplayInput(
	workspaceID string, request createRequest, input CreateChannelMessageInput,
) storage.CreateReplayInput {
	return storage.CreateReplayInput{
		WorkspaceID: workspaceID, ChannelID: request.TargetID, SenderID: request.SenderID,
		IdempotencyKey: strings.TrimSpace(input.IdempotencyKey),
		RequestFingerprint: createIdentity{
			DestinationType: "channel", DestinationID: request.TargetID,
			BodyText: request.Body, BodyFormat: string(request.BodyFormat),
			ParentMessageID:         strings.TrimSpace(input.ParentMessageID),
			ForwardedFromID:         strings.TrimSpace(input.ForwardedFromMessageID),
			ReferencedMessageID:     strings.TrimSpace(input.ReferencedMessageID),
			AttachmentIDs:           request.AttachmentIDs,
			Priority:                request.Priority,
			AcknowledgementRequired: request.AcknowledgementRequired,
			PersistentNotifications: request.PersistentNotifications,
		}.fingerprint(),
	}
}

// dmReplayInput is channelReplayInput for a DM. Kept separate rather than
// generalised: the two carry different destination fields and different input
// types, and collapsing them would mean a shape that is neither.
func dmReplayInput(
	workspaceID string, request createRequest, input CreateDMMessageInput,
) storage.CreateReplayInput {
	return storage.CreateReplayInput{
		WorkspaceID: workspaceID, DMConversationID: request.TargetID, SenderID: request.SenderID,
		IdempotencyKey: strings.TrimSpace(input.IdempotencyKey),
		RequestFingerprint: createIdentity{
			DestinationType: "dm", DestinationID: request.TargetID,
			BodyText: request.Body, BodyFormat: string(request.BodyFormat),
			ParentMessageID:         strings.TrimSpace(input.ParentMessageID),
			ForwardedFromID:         strings.TrimSpace(input.ForwardedFromMessageID),
			ReferencedMessageID:     strings.TrimSpace(input.ReferencedMessageID),
			AttachmentIDs:           request.AttachmentIDs,
			Priority:                request.Priority,
			AcknowledgementRequired: request.AcknowledgementRequired,
			PersistentNotifications: request.PersistentNotifications,
		}.fingerprint(),
	}
}

// resolveCreateReplay answers a retried send from what is already persisted.
//
// It runs before the link classification for the same reason the forward's does:
// a replay creates nothing, so it must not queue a scan, spend provider quota or
// depend on the provider agreeing a second time. A message withheld for a scan
// is exactly the case a client is most likely to retry — it sees no delivery —
// so this is what stops a flaky connection from producing five withheld copies
// and five scans.
//
// The body is compared here rather than in SQL: only this layer knows what the
// caller was about to write, and a key reused for different content is a
// conflict rather than a replay.
func (s *MessageService) resolveCreateReplay(
	ctx context.Context, input storage.CreateReplayInput,
) (domain.Message, bool, error) {
	if input.IdempotencyKey == "" {
		return domain.Message{}, false, nil
	}
	existing, err := s.messages.LookupCreateReplay(ctx, input)
	switch {
	case errors.Is(err, domain.ErrNotFound):
		return domain.Message{}, false, nil
	case err != nil:
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return domain.Message{}, false, err
		}
		return domain.Message{}, false, fmt.Errorf("lookup create replay: %w", err)
	case existing.CreateFingerprint != input.RequestFingerprint:
		// Same key, different operation. Reporting a conflict rather than
		// silently returning the old message is what keeps the key honest: a
		// client that reused it by mistake learns so instead of losing a send.
		//
		// The comparison is over the whole operation, not just the body — that
		// was the finding: an attachment, a format or a parent could differ and
		// still replay.
		return domain.Message{}, false, domain.ErrConflict
	}
	return existing, true, nil
}

// readBackRaceWinner resolves two identical sends that raced.
//
// The unique index is the authority: exactly one message exists, and the loser's
// INSERT is the one that collided. Reading back what the winner wrote is what
// turns that collision into the answer the client asked for, rather than a
// failure it cannot act on and would only retry into the same race.
//
// A collision with nothing to read back is a genuine conflict — the key belongs
// to a different message — and is reported as one.
func (s *MessageService) readBackRaceWinner(
	ctx context.Context, replayInput storage.CreateReplayInput,
) (domain.Message, error) {
	existing, replayed, err := s.resolveCreateReplay(ctx, replayInput)
	switch {
	case err != nil:
		return domain.Message{}, err
	case replayed:
		return existing, nil
	}
	return domain.Message{}, domain.ErrConflict
}

// passThrough decides which failures reach the caller unchanged.
//
// The distinction it preserves: a domain error is an *answer* — not found, not
// allowed, conflicting — and the HTTP layer maps it to a status directly, so
// prefixing it with an internal operation name only adds noise to what the
// client is told. Anything else is an internal failure, and the operation that
// produced it is the most useful thing to record about it.
//
// The sentinel list is per call site rather than a blanket rule, because which
// answers a step can legitimately produce is part of what that step means. It
// was written out three times in the forward path, identically enough to be
// worth stating once and differently enough to be worth passing in.
func passThrough(err error, operation string, unchanged ...error) error {
	for _, sentinel := range unchanged {
		if errors.Is(err, sentinel) {
			return err
		}
	}
	return fmt.Errorf("%s: %w", operation, err)
}

// ForwardChannelMessage creates a server-side snapshot of an authorized source
// message in another authorized channel. Source provenance never leaves the API.
func (s *MessageService) ForwardChannelMessage(ctx context.Context, input ForwardChannelMessageInput) (ForwardChannelMessageOutput, error) {
	forward, err := parseForwardInput(input)
	if err != nil {
		return ForwardChannelMessageOutput{}, err
	}
	replay, replayed, err := s.lookupForwardReplay(ctx, forward)
	if err != nil {
		return ForwardChannelMessageOutput{}, err
	}
	if replayed {
		return ForwardChannelMessageOutput{Message: replay, Replayed: true}, nil
	}
	return s.forwardSnapshot(ctx, forward)
}

// forwardRequest is a validated, trimmed ForwardChannelMessageInput.
type forwardRequest struct {
	workspaceID, destinationChannelID, actorID, sourceMessageID, idempotencyKey string
}

func parseForwardInput(input ForwardChannelMessageInput) (forwardRequest, error) {
	forward := forwardRequest{
		workspaceID:          strings.TrimSpace(input.WorkspaceID),
		destinationChannelID: strings.TrimSpace(input.DestinationChannelID),
		actorID:              strings.TrimSpace(input.ActorID),
		sourceMessageID:      strings.TrimSpace(input.SourceMessageID),
		idempotencyKey:       strings.TrimSpace(input.IdempotencyKey),
	}
	if forward.workspaceID == "" || forward.destinationChannelID == "" || forward.actorID == "" || forward.sourceMessageID == "" {
		return forwardRequest{}, fmt.Errorf("%w: forwarding identifiers are required", domain.ErrInvalidInput)
	}
	return forward, nil
}

// lookupForwardReplay answers a retried forward from the message that already
// exists, before anything leaves this process.
//
// A retried forward is a request for the message that already exists, not a
// request to create one, so it must not depend on a third party agreeing
// twice: a verdict that flipped to malicious after the original send, or a
// provider that is simply down, would otherwise turn a legitimate retry of an
// already-persisted message into a refusal. Nothing new is published here, so
// nothing new needs checking.
//
// Two concurrent *first* attempts can both miss this and both check. That is
// allowed: the unique index is still the only thing that decides which one
// inserts, one message is created, and the other is told it replayed. A
// duplicate provider lookup in a rare race is not worth a distributed lock.
func (s *MessageService) lookupForwardReplay(ctx context.Context, forward forwardRequest) (domain.Message, bool, error) {
	if forward.idempotencyKey == "" {
		return domain.Message{}, false, nil
	}
	replay, err := s.messages.LookupForwardReplay(ctx, storage.ForwardReplayInput{
		WorkspaceID: forward.workspaceID, DestinationChannelID: forward.destinationChannelID,
		ActorID: forward.actorID, SourceMessageID: forward.sourceMessageID,
		IdempotencyKey: forward.idempotencyKey,
	})
	switch {
	case err == nil:
		return replay, true, nil
	case errors.Is(err, domain.ErrNotFound):
		// No earlier forward under this key: carry on and create one.
		return domain.Message{}, false, nil
	default:
		return domain.Message{}, false, passThrough(err, "lookup forward replay",
			domain.ErrConflict, context.Canceled, context.DeadlineExceeded)
	}
}

// forwardSnapshot creates the forwarded message from a snapshot of the source.
//
// RF-21. A forward creates a *new* message, so it is a way to publish content
// that was written before the check existed — or while it was switched off —
// into a channel where it never passed one. It goes through the same gate.
//
// The order is what makes it correct rather than decorative. The snapshot is
// read first, outside any transaction and holding no row lock, so the
// provider call never happens with a database connection pinned; the snapshot
// is then what is checked *and* what the statement writes, so a concurrent
// edit of the source cannot swap the content between the two. The source-side
// authorization the snapshot query applies is the same one the forwarding
// statement applies, and the destination-side authorization is untouched — it
// still lives in the atomic statement.
func (s *MessageService) forwardSnapshot(ctx context.Context, forward forwardRequest) (ForwardChannelMessageOutput, error) {
	snapshot, err := s.messages.SnapshotForwardableMessage(ctx, storage.ForwardSnapshotInput{
		WorkspaceID: forward.workspaceID, DestinationChannelID: forward.destinationChannelID,
		ActorID: forward.actorID, SourceMessageID: forward.sourceMessageID,
	})
	if err != nil {
		return ForwardChannelMessageOutput{}, passThrough(err, "snapshot forwardable message",
			domain.ErrNotFound, context.Canceled, context.DeadlineExceeded)
	}
	links, err := s.classifyBodyLinks(ctx, forward.workspaceID, snapshot.BodyText)
	if err != nil {
		return ForwardChannelMessageOutput{}, err
	}
	result, err := s.messages.ForwardChannelMessage(ctx, storage.ForwardChannelMessageInput{
		WorkspaceID: forward.workspaceID, DestinationChannelID: forward.destinationChannelID,
		ActorID: forward.actorID, SourceMessageID: forward.sourceMessageID,
		IdempotencyKey:        forward.idempotencyKey,
		BodyText:              snapshot.BodyText,
		BodyFormat:            snapshot.BodyFormat,
		Status:                links.messageStatus(),
		LinkSafetyState:       links.aggregateState(),
		LinkScanURLs:          links.URLs,
		LinkSafetyFingerprint: links.fingerprint(snapshot.BodyText),
	})
	if err != nil {
		return ForwardChannelMessageOutput{}, passThrough(err, "forward channel message",
			domain.ErrInvalidInput, domain.ErrNotFound, domain.ErrConflict,
			context.Canceled, context.DeadlineExceeded)
	}
	if !result.Replayed {
		result.Message = s.announceCreatedMessage(ctx, forward.workspaceID, forward.actorID, "channel",
			forward.destinationChannelID, result.Message, links)
	}
	return ForwardChannelMessageOutput{Message: result.Message, Replayed: result.Replayed}, nil
}

// CreateDMMessage posts a message to a DM conversation.
// The sender must be an active workspace member and an active DM participant.
// Archived DM conversations are denied. Cross-workspace targets are denied.
// The caller cannot set status, timestamps, edited_at, or deleted_at.
func (s *MessageService) CreateDMMessage(ctx context.Context, input CreateDMMessageInput) (domain.Message, error) {
	workspaceID := strings.TrimSpace(input.WorkspaceID)
	request, err := normalizeCreateRequest(createRequestInput{
		WorkspaceID: workspaceID, TargetID: input.ConversationID, TargetField: "conversation_id",
		SenderID: input.SenderID, BodyText: input.BodyText,
		BodyFormat: input.BodyFormat, AttachmentIDs: input.AttachmentIDs,
		Priority: input.Priority, AcknowledgementRequired: input.AcknowledgementRequired,
		PersistentNotifications: input.PersistentNotifications,
	}, s.maxMessageAttachments)
	if err != nil {
		return domain.Message{}, err
	}
	conversationID, senderID := request.TargetID, request.SenderID
	body, bodyFormat, attachmentIDs := request.Body, request.BodyFormat, request.AttachmentIDs

	// SQL-enforce DM visibility: workspace active + workspace member active +
	// DM conversation active + active DM membership. Returns ErrNotFound for all
	// invisible targets (non-enumerating). Before the replay for the same reason
	// the channel path's is: leaving the conversation must close the door on
	// reading an old message back through its key.
	conversation, err := s.dms.GetVisibleConversationByID(ctx, workspaceID, conversationID, senderID)
	if err != nil {
		return domain.Message{}, err
	}
	// RF-21, on the same terms as the channel path: after authorization, before
	// persistence. A DM is the likelier phishing vector of the two, not the
	// lesser one.
	replayInput := dmReplayInput(workspaceID, request, input)
	existing, replayed, err := s.resolveCreateReplayOrAdmit(ctx, replayInput, acknowledgementFanout{
		WorkspaceID: workspaceID, ConversationID: conversationID, SenderID: senderID,
		Required: request.asksPerRecipient(),
	})
	if err != nil || replayed {
		return existing, err
	}

	mentions, err := s.resolveDMMentions(ctx, dmMentionInput{
		WorkspaceID: workspaceID, ConversationID: conversationID, SenderID: senderID,
		Body: body, BodyFormat: bodyFormat,
		IsGroup: conversation.Type == domain.DMConversationTypeGroup,
	})
	if err != nil {
		return domain.Message{}, err
	}
	// persistedBody: the same rule as the channel path — classified,
	// fingerprinted and stored from one representation, after the mentions
	// were rewritten (issue #807).
	persistedBody := mentions.Body
	links, err := s.classifyBodyLinks(ctx, workspaceID, persistedBody)
	if err != nil {
		return domain.Message{}, err
	}

	refs, err := s.validateCreateReferences(ctx, createReferenceInput{
		WorkspaceID: workspaceID, DMConversationID: conversationID, SenderID: senderID,
		TargetType: "dm", TargetID: conversationID,
		ParentMessageID: input.ParentMessageID, ForwardedFromMessageID: input.ForwardedFromMessageID,
		ReferencedMessageID: input.ReferencedMessageID,
	})
	if err != nil {
		return domain.Message{}, err
	}
	parentID, forwardedID, referencedID := refs.ParentID, refs.ForwardedID, refs.ReferencedID

	msg, err := s.persistMessage(ctx, storage.CreateMessageInput{
		WorkspaceID:             workspaceID,
		DMConversationID:        conversationID,
		SenderID:                senderID,
		Kind:                    domain.MessageKindUser,
		BodyText:                persistedBody,
		BodyFormat:              bodyFormat,
		ParentMessageID:         parentID,
		ForwardedFromMessageID:  forwardedID,
		ReferencedMessageID:     referencedID,
		MentionedUserIDs:        mentions.UserIDs,
		MentionedChannelIDs:     mentions.ChannelIDs,
		MentionAllGroupMembers:  mentions.AllMention,
		AttachmentIDs:           attachmentIDs,
		MaxAttachmentBytes:      s.maxMessageAttachmentBytes,
		Priority:                request.Priority,
		AcknowledgementRequired: request.AcknowledgementRequired,
		PersistentNotifications: request.PersistentNotifications,
	}, links, persistedBody, replayInput, "create dm message")
	if err != nil {
		return domain.Message{}, err
	}
	return s.announceCreatedMessage(ctx, workspaceID, senderID, "dm", conversationID, msg, links), nil
}

// dmMentionInput is one DM send's mention question: what the body says, and
// which conversation is being asked to honour it.
type dmMentionInput struct {
	WorkspaceID    string
	ConversationID string
	SenderID       string
	Body           string
	BodyFormat     domain.MessageBodyFormat
	// IsGroup decides what a mention may mean here at all. A 1:1 conversation
	// has no membership to name, so it has no mention semantics either.
	IsGroup bool
}

// resolveDMMentions resolves what a DM body mentions and refuses what this
// conversation may not say.
//
// One responsibility, extracted from CreateDMMessage because it is one: the
// channel path asks resolveOutgoingMentions and is done, while a DM has two
// further rules that belong to the mention and to nothing else around it — a
// 1:1 conversation cannot gain mention semantics by hand-posting a v3 token,
// and a group @all is bounded. Inlining them put both, and the nesting of the
// second, into the middle of a function whose subject is persisting a message.
//
// Neither rule is the authority. CreateMessage re-applies the identical,
// equally early-stopped @all bound atomically inside the same statement as the
// INSERT (invalid_all_mention_fanout), which is what actually decides whether
// the message is written; a group that grows past the bound between here and
// there is caught there, not here. This is the friendly, specific pre-flight.
func (s *MessageService) resolveDMMentions(
	ctx context.Context, input dmMentionInput,
) (outgoingMentions, error) {
	mentions, err := s.resolveOutgoingMentions(ctx, input.WorkspaceID, "", input.ConversationID,
		input.IsGroup, input.SenderID, input.Body, input.BodyFormat)
	if err != nil {
		return outgoingMentions{}, err
	}
	// Direct DMs keep their existing codec and cannot gain mention semantics by
	// manually posting a v3 token. Group membership is the only DM authority.
	if !input.IsGroup && len(mentions.UserIDs)+len(mentions.ChannelIDs) > 0 {
		return outgoingMentions{}, fmt.Errorf("%w: invalid mention", domain.ErrInvalidInput)
	}
	if err := s.assertAllMentionWithinBound(ctx, input, mentions.AllMention); err != nil {
		return outgoingMentions{}, err
	}
	return mentions, nil
}

// assertAllMentionWithinBound refuses an over-bound @all before any more work is
// spent on the send — reference validation, and the write itself (SR-002).
//
// The count is asked for with a ceiling of one past the bound (SEC-776-01):
// "50 or fewer, and how many" and "more than 50" are the only two answers a
// bound decision can act on, so the database stops looking at 51 and an enormous
// group costs no more to judge than a barely-oversized one. The value that comes
// back saturates there and is never the group's real size.
//
// senderID is passed because the count must exclude them: #741's
// notification_recipients notifies nobody of their own message, so counting the
// author here would refuse a group of the author plus exactly the bound in
// others — a send whose @all reaches exactly the bound.
func (s *MessageService) assertAllMentionWithinBound(
	ctx context.Context, input dmMentionInput, allMention bool,
) error {
	if !allMention {
		return nil
	}
	eligible, err := s.messages.CountEligibleAllMentionRecipientsUpTo(
		ctx, input.WorkspaceID, input.ConversationID, input.SenderID,
		domain.MaxGroupAllMentionRecipients+1,
	)
	if err != nil {
		return fmt.Errorf("count eligible all-mention recipients: %w", err)
	}
	if eligible > domain.MaxGroupAllMentionRecipients {
		return domain.ErrGroupAllMentionRecipientsExceeded
	}
	return nil
}

func (s *MessageService) publishMessageCreated(ctx context.Context, workspaceID, targetType, targetID string, msg domain.Message) {
	publisher := s.getPublisher()
	if publisher == nil {
		return
	}
	eventPublisher, canPublishConversationEvent := publisher.(conversationEventPublisher)
	membershipPublisher, canPublishMembershipEvent := publisher.(membershipEventPublisher)
	s.enqueuePublish(ctx, func(publishCtx context.Context) {
		publisher.PublishMessageCreated(publishCtx, workspaceID, targetType, targetID, msg)
		if canPublishMembershipEvent && len(msg.AutoAddedMemberIDs) > 0 {
			membershipPublisher.PublishMembersAdded(
				publishCtx, workspaceID, targetType, targetID, msg.SenderID,
				len(msg.AutoAddedMemberIDs), msg.MemberCount,
			)
			membershipPublisher.PublishConversationAvailable(
				publishCtx, workspaceID, targetType, targetID, msg.AutoAddedMemberIDs,
			)
		}
		if canPublishConversationEvent && msg.CreatedConversationEventID != "" {
			eventPublisher.PublishConversationEvent(
				publishCtx, workspaceID, targetType, targetID, msg.CreatedConversationEventID,
			)
		}
	})
}

func (s *MessageService) publishMessageUpdated(ctx context.Context, msg domain.Message) {
	publisher, ok := s.getPublisher().(messageUpdatedPublisher)
	if !ok {
		return
	}
	targetType, targetID := "channel", msg.ChannelID
	if msg.DMConversationID != "" {
		targetType, targetID = "dm", msg.DMConversationID
	}
	s.enqueuePublish(ctx, func(publishCtx context.Context) {
		publisher.PublishMessageUpdated(publishCtx, msg.WorkspaceID, targetType, targetID, msg)
	})
}

// publishAcknowledgementUpdated announces that acknowledgementID's summary may
// have changed, to the conversation `in` belongs to (issue #824).
//
// Two messages, because the message that carries the route is not always the
// message whose acknowledgement moved: a reply resolves its *parent's* request,
// and travels in the same conversation. A deletion is the degenerate case where
// the two are the same message.
//
// The whole "did it actually change" test is deliberately absent. This path
// cannot know without a second query — the transition happened inside the
// statement that wrote the message — and the event carries no state to be wrong
// about: a subscriber re-reads the authorised summary and finds whatever is
// true. The acknowledge endpoint, which *does* know, suppresses its own no-op
// events; here the honest and cheap thing is to say "re-read this one".
func (s *MessageService) publishAcknowledgementUpdated(
	ctx context.Context, in domain.Message, acknowledgementID string,
) {
	publisher, ok := s.getPublisher().(acknowledgementUpdatedPublisher)
	if !ok || acknowledgementID == "" {
		return
	}
	targetType, targetID := "channel", in.ChannelID
	if in.DMConversationID != "" {
		targetType, targetID = "dm", in.DMConversationID
	}
	s.enqueuePublish(ctx, func(publishCtx context.Context) {
		publisher.PublishAcknowledgementUpdated(
			publishCtx, in.WorkspaceID, targetType, targetID, acknowledgementID)
	})
}

func (s *MessageService) enqueuePublish(ctx context.Context, publish func(context.Context)) {
	select {
	case s.publishSlots <- struct{}{}:
	default:
		s.droppedPublishCnt.Add(1)
		return
	}

	baseCtx := context.WithoutCancel(ctx)
	go func() {
		defer func() { <-s.publishSlots }()

		publishCtx, cancel := context.WithTimeout(baseCtx, DefaultPublishTimeout)
		defer cancel()
		publish(publishCtx)
	}()
}

// EditMessage validates the body with the creation path's rules, then delegates
// the atomic authorization, snapshot, window check, and update to storage.
func (s *MessageService) EditMessage(ctx context.Context, input EditMessageInput) (domain.Message, error) {
	edit, err := parseEditInput(input)
	if err != nil {
		return domain.Message{}, err
	}
	current, err := s.messages.GetMessageByIDInWorkspace(ctx, edit.workspaceID, edit.messageID, edit.editorID)
	if err != nil {
		return domain.Message{}, err
	}
	// Eligibility before cost, which is the order the previous round had wrong.
	//
	// Classifying a body queues Cloudflare scans, and it used to happen before
	// anything had established that this edit could ever be applied — so an
	// authenticated user could spend the account's scan quota editing a message
	// they do not own, or one that is already deleted, and only find out
	// afterwards. Refusing here costs one comparison against a row that was
	// already read.
	//
	// The window is deliberately not checked here: it lives on the workspace and
	// reading it would cost the query this check exists to avoid. It is enforced
	// where it has always been enforced — inside EditMessage's transaction, under
	// FOR UPDATE, against the database's own clock — so an edit that squeaks past
	// this and expires in between is still refused. This is an optimisation in
	// front of the authority, never a replacement for it.
	if err := domain.ValidateMessageEdit(current, edit.editorID, nil, time.Now()); err != nil {
		return domain.Message{}, err
	}
	persistedBody, err := s.rewriteEditedBody(ctx, current, edit)
	if err != nil {
		return domain.Message{}, err
	}
	// RF-21 applies to editing too, and not as an afterthought: a check that ran
	// only on creation would be bypassed by sending a clean message and editing
	// the link in. This is the same funnel — one body, one rule — and the body
	// is the one that will be stored, after the mentions were rewritten. An
	// edit publishes immediately, exactly like a create (issue #807): a URL
	// nothing has decided yet is recorded pending and its link waits, not the
	// edit.
	editLinks, err := s.classifyBodyLinks(ctx, edit.workspaceID, persistedBody)
	if err != nil {
		return domain.Message{}, err
	}
	return s.commitEdit(ctx, edit, persistedBody, editLinks)
}

// editRequest is a validated, trimmed EditMessageInput.
type editRequest struct {
	workspaceID, messageID, editorID, body string
	bodyFormat                             domain.MessageBodyFormat
}

func parseEditInput(input EditMessageInput) (editRequest, error) {
	edit := editRequest{
		workspaceID: strings.TrimSpace(input.WorkspaceID),
		messageID:   strings.TrimSpace(input.MessageID),
		editorID:    strings.TrimSpace(input.EditorID),
		body:        strings.TrimSpace(input.Body),
	}
	if edit.workspaceID == "" || edit.messageID == "" || edit.editorID == "" {
		return editRequest{}, fmt.Errorf("%w: workspace_id, message_id, and editor_id are required", domain.ErrInvalidInput)
	}
	if err := validateMessageBody(edit.body); err != nil {
		return editRequest{}, err
	}
	bodyFormat, err := normalizeBodyFormat(input.BodyFormat)
	if err != nil {
		return editRequest{}, err
	}
	edit.bodyFormat = bodyFormat
	return edit, nil
}

// rewriteEditedBody resolves mentions in the new body against the conversation
// the message lives in.
//
// A 1:1 DM is always body_format v2 (createDMMessage's own default), and
// resolveAndRewriteMentions is a no-op below v3, so the extra round trip only
// ever runs for the v3 bodies it can actually affect: channel edits (where
// DMConversationID is empty and this is skipped) and group DM edits. Gating on
// bodyFormat here, not just DMConversationID, is what keeps a plain-text 1:1
// edit exactly as cheap as it was before #776.
func (s *MessageService) rewriteEditedBody(ctx context.Context, current domain.Message, edit editRequest) (string, error) {
	isGroupDM := false
	if current.DMConversationID != "" && edit.bodyFormat == domain.MessageBodyFormatV3 {
		// Re-derived now, not carried from creation: a group can only ever
		// become another group or be archived, never change into a 1:1, but
		// re-reading it here (rather than trusting a stale assumption) keeps
		// this the same authority resolveOutgoingMentions uses on send.
		conversation, err := s.dms.GetVisibleConversationByID(ctx, edit.workspaceID, current.DMConversationID, edit.editorID)
		if err != nil {
			return "", err
		}
		isGroupDM = conversation.Type == domain.DMConversationTypeGroup
	}
	return s.resolveAndRewriteMentions(ctx, edit.workspaceID, current.ChannelID, current.DMConversationID,
		isGroupDM, edit.editorID, edit.body, edit.bodyFormat)
}

// commitEdit persists the rewritten body with its link projection, then
// hydrates and announces the result.
//
// persistedBody is the one representation: the text the URLs were classified
// from, the text the fingerprint is computed over, and the text stored — the
// same binding creation uses, so a verdict obtained for one content can never
// decide another. The aggregate marker is the same projection a created
// message gets.
func (s *MessageService) commitEdit(ctx context.Context, edit editRequest, persistedBody string, editLinks linkDecision) (domain.Message, error) {
	updated, err := s.messages.EditMessage(ctx, storage.EditMessageInput{
		WorkspaceID: edit.workspaceID, MessageID: edit.messageID, EditorID: edit.editorID,
		Body: persistedBody, BodyFormat: edit.bodyFormat,
		LinkSafetyState:       editLinks.aggregateState(),
		LinkSafetyFingerprint: editLinks.fingerprint(persistedBody),
		LinkScanURLs:          editLinks.URLs,
	})
	if err != nil {
		return domain.Message{}, fmt.Errorf("edit message: %w", err)
	}
	s.queueLinkPreviews(ctx, edit.workspaceID, editLinks.SafeURLs)
	updatedMessages := []domain.Message{updated}
	if err := s.enrichMessages(ctx, edit.workspaceID, edit.editorID, updatedMessages); err != nil {
		return domain.Message{}, err
	}
	s.publishMessageUpdated(ctx, updatedMessages[0])
	s.enqueueMessageWebhook(ctx, domain.WebhookEventMessageUpdated, updatedMessages[0], map[string]any{
		"message_id": updatedMessages[0].ID,
		"sender_id":  updatedMessages[0].SenderID,
		"text":       updatedMessages[0].BodyText,
		"edited_at":  updatedMessages[0].EditedAt,
	})
	return updatedMessages[0], nil
}

// DeleteMessage soft-deletes an authored user message and publishes the
// sanitized placeholder only after the transaction commits.
func (s *MessageService) DeleteMessage(ctx context.Context, input DeleteMessageInput) (domain.Message, error) {
	workspaceID := strings.TrimSpace(input.WorkspaceID)
	messageID := strings.TrimSpace(input.MessageID)
	requesterID := strings.TrimSpace(input.RequesterID)
	if workspaceID == "" || messageID == "" || requesterID == "" {
		return domain.Message{}, fmt.Errorf("%w: workspace_id, message_id, and requester_id are required", domain.ErrInvalidInput)
	}

	deleted, changed, err := s.messages.DeleteMessage(ctx, storage.DeleteMessageInput{
		WorkspaceID: workspaceID, MessageID: messageID, RequesterID: requesterID,
	})
	if err != nil {
		// Do not expose whether a readable message belongs to another author (or
		// is a non-deletable system message) through a distinct HTTP status.
		if errors.Is(err, domain.ErrForbidden) {
			return domain.Message{}, domain.ErrNotFound
		}
		return domain.Message{}, fmt.Errorf("delete message: %w", err)
	}
	// The database retains the body for future retention/audit policy, but no
	// normal service response or event may carry it after deletion.
	deleted.BodyText = ""
	deleted.Quoted = nil
	if changed {
		s.publishMessageUpdated(ctx, deleted)
		// Deleting withdrew every pending request on this message (issue #824),
		// which changes what its sender is shown.
		s.publishAcknowledgementUpdated(ctx, deleted, deleted.ID)
		s.enqueueMessageWebhook(ctx, domain.WebhookEventMessageDeleted, deleted, map[string]any{
			"message_id": deleted.ID,
			"deleted_at": deleted.DeletedAt,
		})
	}
	return deleted, nil
}

func (s *MessageService) enqueueMessageWebhook(
	ctx context.Context, eventType domain.WebhookEventType, msg domain.Message, data map[string]any,
) {
	if s.webhookEnqueuer == nil || msg.IsIntegration {
		return
	}
	if eventType == domain.WebhookEventMessageCreated && msg.Status != domain.MessageStatusActive {
		return
	}
	s.webhookEnqueuer.EnqueueConversationEvent(ctx, EnqueueConversationWebhookInput{
		WorkspaceID:      msg.WorkspaceID,
		ChannelID:        msg.ChannelID,
		DMConversationID: msg.DMConversationID,
		EventType:        eventType,
		OriginMessageID:  msg.ID,
		Data:             data,
	})
}

// isGroupDM carries the same meaning as resolveOutgoingMentions': ignored for
// a channel body, and otherwise the editor's own freshly re-derived
// DMConversation.Type — never the client's say-so. Editing never grows a new
// recipient list (EditMessageInput carries no MentionedUserIDs at all, and
// never has), so a group DM's @all never triggers a new fan-out here — but its
// id and label are still re-validated and re-canonicalized by
// canonicalizeAllMentionTokens on every edit, exactly as they are on create:
// an edit is the one path that could otherwise turn a validly created
// @[all](mention:all:<nil-uuid>) into a forged @[Ana](mention:all:<nil-uuid>)
// after the fact, and this is what keeps that closed.
func (s *MessageService) resolveAndRewriteMentions(ctx context.Context, workspaceID, channelID, dmConversationID string, isGroupDM bool, requesterID, body string, bodyFormat domain.MessageBodyFormat) (string, error) {
	if bodyFormat != domain.MessageBodyFormatV3 {
		return body, nil
	}
	hasAllMention := hasMentionKind(body, "all")
	if dmConversationID != "" && !isGroupDM && hasAllMention {
		return "", fmt.Errorf("%w: invalid mention", domain.ErrInvalidInput)
	}
	if dmConversationID != "" && isGroupDM && hasAllMention {
		canonicalBody, err := canonicalizeAllMentionTokens(body)
		if err != nil {
			return "", err
		}
		body = canonicalBody
	}
	userIDs, channelIDs := extractMentionIDs(body)
	if len(userIDs)+len(channelIDs) == 0 {
		return body, nil
	}
	labels, err := s.messages.ResolveAuthorizedMentionLabels(
		ctx, workspaceID, channelID, dmConversationID, requesterID, userIDs, channelIDs,
	)
	if err != nil {
		return "", fmt.Errorf("resolve authorized mention labels: %w", err)
	}
	if err := validateMentionRefs(userIDs, channelIDs, labels); err != nil {
		return "", err
	}
	return rewriteMentionLabels(body, labels), nil
}

func (s *MessageService) GetMessageEditHistory(ctx context.Context, input GetMessageEditHistoryInput) ([]domain.MessageEditHistory, error) {
	workspaceID := strings.TrimSpace(input.WorkspaceID)
	messageID := strings.TrimSpace(input.MessageID)
	callerID := strings.TrimSpace(input.CallerID)
	if workspaceID == "" || messageID == "" || callerID == "" || input.Offset < 0 || input.Offset > maxEditHistoryOffset {
		return nil, fmt.Errorf("%w: invalid history request", domain.ErrInvalidInput)
	}
	return s.messages.ListMessageEditHistory(ctx, storage.ListMessageEditHistoryInput{
		WorkspaceID: workspaceID, MessageID: messageID, UserID: callerID,
		Limit: input.Limit, Offset: input.Offset,
	})
}

// ListChannelMessages returns messages for a channel visible to the caller.
// Target visibility is checked before listing so inaccessible targets return a
// non-enumerating ErrNotFound instead of a misleading empty conversation.
// BeforeCursor and Limit in the input control pagination. Returns ErrInvalidCursor
// for a non-empty cursor that cannot be decoded.
func (s *MessageService) ListChannelMessages(ctx context.Context, input ListChannelMessagesInput) (ListChannelMessagesOutput, error) {
	workspaceID := strings.TrimSpace(input.WorkspaceID)
	channelID := strings.TrimSpace(input.ChannelID)
	callerID := strings.TrimSpace(input.CallerID)
	if workspaceID == "" || channelID == "" || callerID == "" {
		return ListChannelMessagesOutput{}, fmt.Errorf("%w: workspace_id, channel_id, and caller_id are required", domain.ErrInvalidInput)
	}

	before, err := decodeBeforeCursor(input.BeforeCursor)
	if err != nil {
		return ListChannelMessagesOutput{}, err
	}
	if _, err := s.channels.GetVisibleChannelByID(ctx, workspaceID, channelID, callerID); err != nil {
		return ListChannelMessagesOutput{}, err
	}
	result, err := s.messages.ListChannelMessages(ctx, storage.ListChannelMessagesInput{
		WorkspaceID: workspaceID, ChannelID: channelID, UserID: callerID,
		Limit: input.Limit, BeforeCursor: before, SequenceOrder: s.sequences != nil,
	})
	if err != nil {
		return ListChannelMessagesOutput{}, fmt.Errorf("list channel messages: %w", err)
	}
	if err := s.hydrateListing(ctx, workspaceID, callerID, result.Messages); err != nil {
		return ListChannelMessagesOutput{}, err
	}
	var nextCursor string
	if result.NextCursor != nil {
		nextCursor = storage.EncodeCursor(*result.NextCursor)
	}
	return ListChannelMessagesOutput{Messages: result.Messages, NextCursor: nextCursor}, nil
}

// decodeBeforeCursor turns the optional pagination cursor into the storage
// form; a non-empty cursor that cannot be decoded is ErrInvalidCursor.
func decodeBeforeCursor(cursor string) (*storage.MessageCursor, error) {
	if cursor == "" {
		return nil, nil
	}
	c, err := storage.DecodeCursor(cursor)
	if err != nil {
		return nil, domain.ErrInvalidCursor
	}
	return &c, nil
}

// hydrateListing completes a page the way every reader gets it: current
// mention labels, then references and per-link entities (issue #807).
func (s *MessageService) hydrateListing(ctx context.Context, workspaceID, callerID string, messages []domain.Message) error {
	if err := s.refreshMentionLabels(ctx, workspaceID, messages); err != nil {
		return err
	}
	return s.enrichMessages(ctx, workspaceID, callerID, messages)
}

// ListDMMessages returns messages for a DM conversation visible to the caller.
// Target visibility is checked before listing so inaccessible targets return a
// non-enumerating ErrNotFound instead of a misleading empty conversation.
// BeforeCursor and Limit in the input control pagination. Returns ErrInvalidCursor
// for a non-empty cursor that cannot be decoded.
func (s *MessageService) ListDMMessages(ctx context.Context, input ListDMMessagesInput) (ListDMMessagesOutput, error) {
	workspaceID := strings.TrimSpace(input.WorkspaceID)
	conversationID := strings.TrimSpace(input.ConversationID)
	callerID := strings.TrimSpace(input.CallerID)
	if workspaceID == "" || conversationID == "" || callerID == "" {
		return ListDMMessagesOutput{}, fmt.Errorf("%w: workspace_id, conversation_id, and caller_id are required", domain.ErrInvalidInput)
	}

	storageInput := storage.ListDMMessagesInput{
		WorkspaceID:    workspaceID,
		ConversationID: conversationID,
		UserID:         callerID,
		Limit:          input.Limit,
		SequenceOrder:  s.sequences != nil,
	}
	if input.BeforeCursor != "" {
		c, err := storage.DecodeCursor(input.BeforeCursor)
		if err != nil {
			return ListDMMessagesOutput{}, domain.ErrInvalidCursor
		}
		storageInput.BeforeCursor = &c
	}
	if _, err := s.dms.GetVisibleConversationByID(ctx, workspaceID, conversationID, callerID); err != nil {
		return ListDMMessagesOutput{}, err
	}

	result, err := s.messages.ListDMMessages(ctx, storageInput)
	if err != nil {
		return ListDMMessagesOutput{}, fmt.Errorf("list dm messages: %w", err)
	}
	if err := s.enrichMessages(ctx, workspaceID, callerID, result.Messages); err != nil {
		return ListDMMessagesOutput{}, err
	}

	var nextCursor string
	if result.NextCursor != nil {
		nextCursor = storage.EncodeCursor(*result.NextCursor)
	}
	return ListDMMessagesOutput{Messages: result.Messages, NextCursor: nextCursor}, nil
}

// validateRefMessage validates the same-target IDs used by RF-07 and reserved RF-08.
func (s *MessageService) validateRefMessage(ctx context.Context, workspaceID, channelID, dmConversationID, senderID, refID string) (string, error) {
	if refID == "" {
		return "", nil
	}
	if _, err := uuid.Parse(refID); err != nil {
		return "", domain.ErrInvalidMessageReference
	}
	if err := s.messages.ValidateRefMessageInTarget(ctx, workspaceID, channelID, dmConversationID, refID, senderID); err != nil {
		return "", err
	}
	return refID, nil
}

func (s *MessageService) validateReferencedMessage(ctx context.Context, workspaceID, senderID, refID string) (string, *domain.MessageReference, error) {
	if refID == "" {
		return "", nil, nil
	}
	parsed, err := uuid.Parse(refID)
	if err != nil {
		return "", nil, domain.ErrInvalidMessageReference
	}
	refID = parsed.String()
	resolved, err := s.messages.ResolveMessageReferences(ctx, workspaceID, senderID, []string{refID})
	if err != nil {
		return "", nil, fmt.Errorf("resolve referenced message: %w", err)
	}
	ref, ok := resolved[refID]
	if !ok {
		return "", nil, domain.ErrInvalidMessageReference
	}
	return refID, &ref, nil
}

// enrichMessages fills everything a served message carries beyond its row: the
// RF-09 reference and, since issue #807, its link entities. One funnel for every
// read path, so a message cannot reach a client half-hydrated.
func (s *MessageService) enrichMessages(ctx context.Context, workspaceID, userID string, messages []domain.Message) error {
	if err := s.resolveMessageReferences(ctx, workspaceID, userID, messages); err != nil {
		return err
	}
	if err := s.hydrateMessageLinks(ctx, workspaceID, messages); err != nil {
		return err
	}
	return s.hydrateWebhookAttachments(ctx, workspaceID, messages)
}

func shouldHydrateWebhookAttachments(m domain.Message) bool {
	return m.IsIntegration && m.Status != domain.MessageStatusDeleted && m.DeletedAt.IsZero()
}

func (s *MessageService) hydrateWebhookAttachments(ctx context.Context, workspaceID string, messages []domain.Message) error {
	if s.webhookAttachments == nil || len(messages) == 0 {
		return nil
	}
	var ids []string
	for i := range messages {
		if shouldHydrateWebhookAttachments(messages[i]) {
			ids = append(ids, messages[i].ID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	uniqueIDs := uniqueStrings(ids)
	loaded, err := s.webhookAttachments.ListWebhookAttachments(ctx, workspaceID, uniqueIDs)
	if err != nil {
		return fmt.Errorf("hydrate webhook attachments: %w", err)
	}
	var loadedMentions map[string][]domain.WebhookMention
	if mentionReader, ok := s.webhookAttachments.(WebhookMentionReader); ok {
		loadedMentions, err = mentionReader.ListWebhookMentions(ctx, workspaceID, uniqueIDs)
		if err != nil {
			return fmt.Errorf("hydrate webhook mentions: %w", err)
		}
	}
	for i := range messages {
		if !shouldHydrateWebhookAttachments(messages[i]) {
			continue
		}
		if cards, ok := loaded[messages[i].ID]; ok {
			messages[i].WebhookAttachments = cards
		}
		if mentions, ok := loadedMentions[messages[i].ID]; ok {
			messages[i].WebhookMentions = mentions
		}
	}
	return nil
}

func (s *MessageService) resolveMessageReferences(ctx context.Context, workspaceID, userID string, messages []domain.Message) error {
	ids := make([]string, 0)
	for i := range messages {
		if messages[i].ReferencedMessageID == "" {
			continue
		}
		messages[i].Reference = &domain.MessageReference{Available: false}
		ids = append(ids, messages[i].ReferencedMessageID)
	}
	if len(ids) == 0 {
		return nil
	}
	resolved, err := s.messages.ResolveMessageReferences(ctx, workspaceID, userID, uniqueStrings(ids))
	if err != nil {
		return fmt.Errorf("resolve message references: %w", err)
	}
	for i := range messages {
		if ref, ok := resolved[messages[i].ReferencedMessageID]; ok {
			copy := ref
			messages[i].Reference = &copy
		}
	}
	return nil
}

// ResolveMessageReferenceBatch re-authorizes RF-09 origins for a bounded set
// of destination messages. Missing, invalid, inaccessible, and unreferenced
// destinations all receive the same unavailable result.
func (s *MessageService) ResolveMessageReferenceBatch(ctx context.Context, input ResolveMessageReferencesInput) ([]MessageReferenceResolution, error) {
	workspaceID := strings.TrimSpace(input.WorkspaceID)
	callerID := strings.TrimSpace(input.CallerID)
	channelID := strings.TrimSpace(input.ChannelID)
	dmConversationID := strings.TrimSpace(input.DMConversationID)
	if workspaceID == "" || callerID == "" || (channelID == "") == (dmConversationID == "") {
		return nil, fmt.Errorf("%w: workspace_id, caller_id, and exactly one target are required", domain.ErrInvalidInput)
	}
	messageIDs, err := normalizeMessageIDBatch(input.MessageIDs, MaxMessageReferenceBatchSize)
	if err != nil {
		return nil, err
	}

	if err := s.authorizeTarget(ctx, workspaceID, channelID, dmConversationID, callerID); err != nil {
		return nil, err
	}

	// Two reads, and the split is the authorization. The first says which of the
	// caller's destination messages carry a reference at all; the second
	// re-authorizes each *origin* separately, because being able to read a reply
	// says nothing about being able to read what it replies to.
	referencedIDs, err := s.messages.ListReferencedMessageIDs(ctx, workspaceID, callerID, channelID, dmConversationID, messageIDs)
	if err != nil {
		return nil, fmt.Errorf("list destination references: %w", err)
	}
	sourceIDs := make([]string, 0, len(referencedIDs))
	for _, sourceID := range referencedIDs {
		sourceIDs = append(sourceIDs, sourceID)
	}
	resolved, err := s.messages.ResolveMessageReferences(ctx, workspaceID, callerID, uniqueStrings(sourceIDs))
	if err != nil {
		return nil, fmt.Errorf("resolve destination references: %w", err)
	}
	return assembleReferenceResolutions(messageIDs, referencedIDs, resolved), nil
}

// authorizeTarget re-checks that the caller may currently read the conversation
// they are asking about, whichever kind it is.
//
// Exactly one of channelID and dmConversationID is set; the callers that reach
// here have already established that. Both paths answer ErrNotFound for
// everything invisible, so neither can be used to discover that a target exists.
func (s *MessageService) authorizeTarget(
	ctx context.Context, workspaceID, channelID, dmConversationID, callerID string,
) error {
	if channelID != "" {
		_, err := s.channels.GetVisibleChannelByID(ctx, workspaceID, channelID, callerID)
		return err
	}
	_, err := s.dms.GetVisibleConversationByID(ctx, workspaceID, dmConversationID, callerID)
	return err
}

// assembleReferenceResolutions pairs every requested message with the preview
// its origin resolved to.
//
// Every requested id gets an entry, and the default is Available: false. That is
// the non-enumerating part of the contract: a destination that carries no
// reference, one whose origin was deleted, and one whose origin the caller may
// not read are all reported identically, so the response says nothing about
// which of the three happened.
func assembleReferenceResolutions(
	messageIDs []string, referencedIDs map[string]string,
	resolved map[string]domain.MessageReference,
) []MessageReferenceResolution {
	result := make([]MessageReferenceResolution, 0, len(messageIDs))
	for _, destinationID := range messageIDs {
		reference := domain.MessageReference{Available: false}
		// The empty check is not redundant with the lookup: a destination with no
		// reference maps to "", and resolving "" against the map would hand every
		// unreferenced message whatever happened to be stored under that key.
		if sourceID := referencedIDs[destinationID]; sourceID != "" {
			if available, ok := resolved[sourceID]; ok {
				reference = available
			}
		}
		result = append(result, MessageReferenceResolution{MessageID: destinationID, Reference: reference})
	}
	return result
}

// validateMessageBody is the rule for every path where a body is the whole
// message: editing, in particular, which may not empty a message out.
func validateMessageBody(body string) error {
	return validateMessageContent(body, 0)
}

// validateMessageContent is the creation rule: a message needs something in it,
// and an attachment is something (RF-32).
//
// Empty body plus no attachment stays invalid, which is what keeps the empty
// send that has always been refused refused. Body plus attachment, and
// attachment alone, are both valid. The length ceiling is unchanged and applies
// regardless of attachments.
func validateMessageContent(body string, attachmentCount int) error {
	if body == "" && attachmentCount == 0 {
		return fmt.Errorf("%w: body_text or attachment_ids is required", domain.ErrInvalidInput)
	}
	if len([]rune(body)) > maxMessageBodyRunes {
		return fmt.Errorf("%w: body_text exceeds maximum length of %d characters", domain.ErrInvalidInput, maxMessageBodyRunes)
	}
	return nil
}

// normalizeAttachmentIDs turns the client's list into the canonical, bounded,
// duplicate-free one the storage layer may re-validate (RF-32).
//
// Nothing here decides whether an attachment may be linked — that is a database
// question and is answered atomically with the INSERT. This only refuses input
// that could never name a valid attachment, and does it before any query runs:
// too many ids, an empty or malformed one, or the same id twice. A duplicate is
// an error rather than something to silently collapse, because a client sending
// one is not describing the message it thinks it is.
func normalizeAttachmentIDs(rawIDs []string, maxAttachments int) ([]string, error) {
	if len(rawIDs) == 0 {
		return nil, nil
	}
	if maxAttachments < 1 || maxAttachments > domain.MaxMessageAttachments {
		maxAttachments = domain.MaxMessageAttachments
	}
	if len(rawIDs) > maxAttachments {
		return nil, fmt.Errorf("%w: at most %d attachment_ids are allowed",
			domain.ErrInvalidInput, maxAttachments)
	}
	ids := make([]string, 0, len(rawIDs))
	seen := make(map[string]struct{}, len(rawIDs))
	for _, rawID := range rawIDs {
		parsed, err := uuid.Parse(strings.TrimSpace(rawID))
		if err != nil || parsed == uuid.Nil {
			return nil, fmt.Errorf("%w: invalid attachment id", domain.ErrInvalidInput)
		}
		id := parsed.String()
		if _, exists := seen[id]; exists {
			return nil, fmt.Errorf("%w: duplicate attachment id", domain.ErrInvalidInput)
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	return ids, nil
}

func validateMentionRefs(userIDs, channelIDs []string, labels map[string]string) error {
	for _, id := range userIDs {
		if _, ok := labels["user:"+id]; !ok {
			return domain.ErrMentionNotEligible
		}
	}
	for _, id := range channelIDs {
		if _, ok := labels["channel:"+id]; !ok {
			return domain.ErrMentionNotEligible
		}
	}
	return nil
}

func normalizeBodyFormat(format domain.MessageBodyFormat) (domain.MessageBodyFormat, error) {
	if format == "" {
		return domain.MessageBodyFormatV1, nil
	}
	if format != domain.MessageBodyFormatV1 && format != domain.MessageBodyFormatV2 && format != domain.MessageBodyFormatV3 {
		return "", fmt.Errorf("%w: unsupported body_format", domain.ErrInvalidInput)
	}
	return format, nil
}

// completeChannelMessage adds what a channel message served on its own carries
// besides its row.
func (s *MessageService) completeChannelMessage(ctx context.Context, workspaceID, callerID string, msg domain.Message) (domain.Message, error) {
	messages := []domain.Message{msg}
	if err := s.refreshMentionLabels(ctx, workspaceID, messages); err != nil {
		return domain.Message{}, err
	}
	if err := s.enrichMessages(ctx, workspaceID, callerID, messages); err != nil {
		return domain.Message{}, err
	}
	if err := s.loadSequence(ctx, &messages[0]); err != nil {
		return domain.Message{}, err
	}
	return messages[0], nil
}

// GetChannelMessage returns a single channel message visible to the caller.
// Caller must be a member with read access to the channel.
// Returns ErrNotFound when the message does not exist or belongs to a different channel.
func (s *MessageService) GetChannelMessage(ctx context.Context, input GetChannelMessageInput) (domain.Message, error) {
	workspaceID := strings.TrimSpace(input.WorkspaceID)
	channelID := strings.TrimSpace(input.ChannelID)
	callerID := strings.TrimSpace(input.CallerID)
	messageID := strings.TrimSpace(input.MessageID)
	if workspaceID == "" || channelID == "" || callerID == "" || messageID == "" {
		return domain.Message{}, fmt.Errorf("%w: workspace_id, channel_id, caller_id, and message_id are required", domain.ErrInvalidInput)
	}

	if _, err := s.channels.GetVisibleChannelByID(ctx, workspaceID, channelID, callerID); err != nil {
		return domain.Message{}, err
	}

	msg, err := s.messages.GetMessageByIDInWorkspace(ctx, workspaceID, messageID, callerID)
	if err != nil {
		return domain.Message{}, err
	}
	// Non-enumerating: a message in a different channel looks like not found.
	if msg.ChannelID != channelID {
		return domain.Message{}, domain.ErrNotFound
	}
	return s.completeChannelMessage(ctx, workspaceID, callerID, msg)
}

func (s *MessageService) refreshMentionLabels(ctx context.Context, workspaceID string, messages []domain.Message) error {
	userIDs, channelIDs := []string{}, []string{}
	for _, msg := range messages {
		if msg.BodyFormat != domain.MessageBodyFormatV3 {
			continue
		}
		users, channels := extractMentionIDs(msg.BodyText)
		userIDs = append(userIDs, users...)
		channelIDs = append(channelIDs, channels...)
	}
	if len(userIDs)+len(channelIDs) == 0 {
		return nil
	}
	userIDs = uniqueStrings(userIDs)
	channelIDs = uniqueStrings(channelIDs)
	refs := make([]string, 0, len(userIDs)+len(channelIDs))
	for _, id := range userIDs {
		refs = append(refs, "user:"+id)
	}
	for _, id := range channelIDs {
		refs = append(refs, "channel:"+id)
	}

	labels := make(map[string]string, len(refs))
	if s.mentionLabels != nil {
		cached, err := s.mentionLabels.Get(ctx, workspaceID, refs)
		if err == nil {
			for ref, label := range cached {
				labels[ref] = label
			}
		}
	}

	missingUsers, missingChannels := []string{}, []string{}
	for _, id := range userIDs {
		if _, ok := labels["user:"+id]; !ok {
			missingUsers = append(missingUsers, id)
		}
	}
	for _, id := range channelIDs {
		if _, ok := labels["channel:"+id]; !ok {
			missingChannels = append(missingChannels, id)
		}
	}
	if len(missingUsers)+len(missingChannels) > 0 {
		resolved, err := s.messages.ResolveMentionLabels(ctx, workspaceID, missingUsers, missingChannels)
		if err != nil {
			return fmt.Errorf("resolve mention labels: %w", err)
		}
		for ref, label := range resolved {
			labels[ref] = label
		}
		if s.mentionLabels != nil && len(resolved) > 0 {
			_ = s.mentionLabels.Set(ctx, workspaceID, resolved, s.mentionLabelsTTL)
		}
	}
	for i := range messages {
		if messages[i].BodyFormat == domain.MessageBodyFormatV3 {
			messages[i].BodyText = rewriteMentionLabels(messages[i].BodyText, labels)
		}
	}
	return nil
}

func uniqueStrings(values []string) []string {
	seen := make(map[string]struct{}, len(values))
	unique := make([]string, 0, len(values))
	for _, value := range values {
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		unique = append(unique, value)
	}
	return unique
}

// GetDMMessage returns a single DM message visible to the caller.
// Caller must be an active participant in the DM conversation.
// Returns ErrNotFound when the message does not exist or belongs to a different conversation.
func (s *MessageService) GetDMMessage(ctx context.Context, input GetDMMessageInput) (domain.Message, error) {
	workspaceID := strings.TrimSpace(input.WorkspaceID)
	conversationID := strings.TrimSpace(input.ConversationID)
	callerID := strings.TrimSpace(input.CallerID)
	messageID := strings.TrimSpace(input.MessageID)
	if workspaceID == "" || conversationID == "" || callerID == "" || messageID == "" {
		return domain.Message{}, fmt.Errorf("%w: workspace_id, conversation_id, caller_id, and message_id are required", domain.ErrInvalidInput)
	}

	if _, err := s.dms.GetVisibleConversationByID(ctx, workspaceID, conversationID, callerID); err != nil {
		return domain.Message{}, err
	}

	msg, err := s.messages.GetMessageByIDInWorkspace(ctx, workspaceID, messageID, callerID)
	if err != nil {
		return domain.Message{}, err
	}
	// Non-enumerating: a message in a different conversation looks like not found.
	if msg.DMConversationID != conversationID {
		return domain.Message{}, domain.ErrNotFound
	}
	messages := []domain.Message{msg}
	if err := s.enrichMessages(ctx, workspaceID, callerID, messages); err != nil {
		return domain.Message{}, err
	}
	if err := s.loadSequence(ctx, &messages[0]); err != nil {
		return domain.Message{}, err
	}
	return messages[0], nil
}
