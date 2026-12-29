package domain

import (
	"fmt"
	"time"
)

// MessageKind classifies the origin of a message.
type MessageKind string

const (
	// MessageKindUser is a message posted by a human sender.
	MessageKindUser MessageKind = "user"
	// MessageKindSystem is a server-generated informational message.
	MessageKindSystem MessageKind = "system"
)

// MessageStatus represents the lifecycle state of a message.
type MessageStatus string

const (
	// MessageStatusActive is the default state for a visible message.
	MessageStatusActive MessageStatus = "active"
	// MessageStatusDeleted marks a soft-deleted message kept as a placeholder.
	MessageStatusDeleted MessageStatus = "deleted"
	// MessageStatusPendingLinkScan marks a message accepted but withheld while
	// Cloudflare URL Scanner decides about the links it carries (RF-21).
	//
	// It is not a visible state. Every read path filters `status = 'active'`, so
	// a message in this state is delivered to nobody — including its sender's own
	// listing — until it is promoted. The sender learns about it from the create
	// response, which is the one place it is ever named.
	MessageStatusPendingLinkScan MessageStatus = "pending_link_scan"
)

// isEditable reports whether a message in this state may have its body changed.
//
// Only `active`. A deleted message has nothing to edit, and a withheld one must
// not be edited at all: applying the change would broadcast the new body to
// every subscriber of the target, which is exactly the delivery the withholding
// prevents — and it would also decouple the content from the scan that is
// running against it. Waiting until the scan resolves costs the author one
// retry; the alternative costs the guarantee.
func (s MessageStatus) isEditable() bool {
	return s == MessageStatusActive
}

// LinkSafetyState is the authoritative answer to "what happened to the message
// I am still showing as being checked?" (RF-21).
//
// It exists because realtime delivery is best-effort. A message.blocked
// published while its author's socket was down reaches nobody, and the author's
// client would otherwise show "checking links…" forever — the message is gone
// from the database's point of view and no further event is coming. On reconnect
// the client asks for the current state of the ids it still holds as pending,
// and these are the four answers.
//
// Absence from a reply is deliberately not one of the four. A message this
// service will not talk about — someone else's, another workspace's, one that
// never existed — is simply omitted, so the caller cannot use the endpoint to
// discover which ids are real, and the client leaves an unanswered id alone
// rather than guessing.
type LinkSafetyState string

const (
	// LinkSafetyStatePending is still withheld: no verdict yet.
	LinkSafetyStatePending LinkSafetyState = "pending"
	// LinkSafetyStateActive was cleared and published.
	LinkSafetyStateActive LinkSafetyState = "active"
	// LinkSafetyStateBlocked was refused because a link in it was malicious.
	LinkSafetyStateBlocked LinkSafetyState = "blocked"
	// LinkSafetyStateDeleted is gone for a reason this service cannot attribute
	// to the link check. It is separate from blocked on purpose: telling an
	// author their link was malicious when it may simply have been deleted is a
	// claim we have no evidence for.
	LinkSafetyStateDeleted LinkSafetyState = "deleted"
)

// LinkSafetyReasonMaliciousLink and LinkSafetyReasonLinkCheckInconclusive are
// the only reasons a blocked state carries — a closed set, like the websocket
// event's. Which category Cloudflare reported is not the author's to receive,
// and repeating it would make this an oracle for what the provider already
// knows; a scan that finished without a usable verdict is reported as such and
// not conflated with malicious, because it is not evidence the link is unsafe.
const (
	LinkSafetyReasonMaliciousLink         = "malicious_link"
	LinkSafetyReasonLinkCheckInconclusive = "link_check_inconclusive"
)

// MessageLinkSafetyState pairs one message id with its current state and, for
// a blocked state, why.
type MessageLinkSafetyState struct {
	MessageID string
	State     LinkSafetyState
	// Reason is one of the LinkSafetyReason* constants, and is only ever set
	// when State is LinkSafetyStateBlocked.
	Reason string
}

// MessageLinkSafety is the link-safety axis of a published message (RF-21,
// issue #135).
//
// It is deliberately not part of MessageStatus. Status answers "does this message
// exist for readers" — pending_link_scan, active, deleted — and this answers "what
// is known about the URLs it carries". Folding the two into one enum is what
// produced the bug this exists to fix: a scan that finished without a usable
// verdict had to be expressed as `deleted`, so an operational refusal by the
// provider silently became "your message was rejected".
//
// The three non-empty values and what each one authorises:
//
//	safe          published, links usable, server-side preview ALLOWED
//	inconclusive  published, links usable, server-side preview FORBIDDEN
//	malicious     published body, links NOT usable, preview FORBIDDEN
//
// Inconclusive is the asymmetric one and that asymmetry is the feature. It means
// "this deployment has no clearance to fetch that URL on its own behalf", which is
// a statement about our own authority, not about the link. A reader may still
// click it; their browser is not our server.
type MessageLinkSafety string

const (
	// MessageLinkSafetyNone is a message with nothing to say about links: it
	// carries none, or it predates this axis. It is the zero value, and that is
	// safe in the only direction that matters — see AllowsServerFetch, which says
	// no to it.
	MessageLinkSafetyNone MessageLinkSafety = ""
	// MessageLinkSafetySafe means every URL in the message holds a fresh explicit
	// clearance. It is the only value that authorises anything.
	MessageLinkSafetySafe MessageLinkSafety = "safe"
	// MessageLinkSafetyInconclusive means at least one URL's scan reached a
	// terminal state without a usable verdict, and none was malicious.
	MessageLinkSafetyInconclusive MessageLinkSafety = "inconclusive"
	// MessageLinkSafetyMalicious means at least one URL was condemned. Reachable
	// on a published message only through reconciliation, which may prove a link
	// malicious after the message was already delivered on inconclusive.
	MessageLinkSafetyMalicious MessageLinkSafety = "malicious"
)

// AllowsServerFetch reports whether this deployment may open a connection to the
// URLs this message carries — an Open Graph GET, a HEAD, a thumbnail, an unfurl,
// anything at all.
//
// An allowlist of exactly one value, and phrased as a question about clearance
// rather than as "is it not blocked". That is the point: `active` is not a
// clearance, `inconclusive` is not a clearance, the zero value is not a
// clearance, and a value added to this type in a later version will not be one
// either. Nothing in this codebase may infer permission to fetch from the fact
// that a message was published.
//
// It is not the authorisation itself — file-service re-derives the verdict from
// its own store on every preview request, against the row rather than against
// anything a chat payload said. This is the in-process expression of the same
// rule, so a caller here cannot reach for the weaker one.
func (s MessageLinkSafety) AllowsServerFetch() bool {
	return s == MessageLinkSafetySafe
}

// RestrictsLinks reports whether a reader's client must refuse to make the URLs
// in this message usable.
//
// Only a condemned link. An inconclusive one is deliberately not restricted:
// there is no evidence against it, and dressing an operational refusal up as a
// security warning teaches readers the wrong thing about both.
func (s MessageLinkSafety) RestrictsLinks() bool {
	return s == MessageLinkSafetyMalicious
}

// MessagePriority is how urgently a message asks to be attended to (issue #821).
//
// It is a fact the author states about their own message, and nothing more. It
// grants no authority: `urgent` does not widen what its sender may read, post
// or reach, and every authorization check a message already passes is unchanged
// by it. Downstream, a notification policy is free to read it and free to
// suppress it — this type carries the fact to that decision, it does not take
// it, and nothing here rings a bell, sends a push or picks a channel.
//
// The three values are closed, and validated in one place: see
// NormalizeMessagePriority. Anything else is refused rather than folded into
// the default, because "the client sent a word we do not know" and "the client
// said nothing" are different requests and only the second one has an obvious
// answer.
type MessagePriority string

const (
	// MessagePriorityStandard is every message that does not ask for anything
	// special, which is almost all of them. It is what an absent value means and
	// what every message written before this axis existed carries.
	MessagePriorityStandard MessagePriority = "standard"
	// MessagePriorityImportant asks to stand out from ordinary traffic.
	MessagePriorityImportant MessagePriority = "important"
	// MessagePriorityUrgent is the strongest claim an author can make about
	// their own message. It is still only a claim.
	MessagePriorityUrgent MessagePriority = "urgent"
)

var messagePriorities = map[MessagePriority]struct{}{
	MessagePriorityStandard:  {},
	MessagePriorityImportant: {},
	MessagePriorityUrgent:    {},
}

// Valid reports whether p is one of the declared priorities. The empty value is
// not one of them — absence is resolved by NormalizeMessagePriority, which is a
// different question from whether a stated value is a priority at all.
func (p MessagePriority) Valid() bool {
	_, ok := messagePriorities[p]
	return ok
}

// OrStandard resolves a missing value for a reader.
//
// The database column is NOT NULL DEFAULT 'standard', so a message read through
// storage always carries one of the three. This exists for the other direction:
// a projection built from a partially-populated Message must not put an empty
// string on the wire where clients expect a priority, and the safe filling is
// the one that claims nothing.
func (p MessagePriority) OrStandard() MessagePriority {
	if p == "" {
		return MessagePriorityStandard
	}
	return p
}

// NormalizeMessagePriority is the single place the three values are enforced.
//
// The three cases the wire can present, kept apart deliberately:
//
//	absent          -> standard, so a client that predates this axis keeps working
//	                   without being made to spell out the default
//	stated, known   -> itself
//	stated, unknown -> ErrInvalidInput, never silently downgraded to standard —
//	                   an author who asked for something we do not understand is
//	                   owed an error, not a quiet demotion
//
// It lives in the domain rather than at the edge so an internal caller that
// never sees an HTTP request is held to the same rule. The database repeats it
// as a CHECK constraint; that is defence in depth, not the primary control.
func NormalizeMessagePriority(priority MessagePriority) (MessagePriority, error) {
	if priority == "" {
		return MessagePriorityStandard, nil
	}
	if !priority.Valid() {
		return "", fmt.Errorf("%w: unsupported priority", ErrInvalidInput)
	}
	return priority, nil
}

// ErrPersistentNotificationsRequireUrgent reports a send that asked for
// persistent notifications on a message that is not urgent (issue #825).
//
// Wraps ErrInvalidInput so the generic 400 mapping applies with no new HTTP
// case, exactly as ErrAcknowledgementRecipientsExceeded does. The message
// states the rule and nothing about the message it refused.
var ErrPersistentNotificationsRequireUrgent = fmt.Errorf(
	"%w: persistent notifications require an urgent message", ErrInvalidInput)

// ValidatePersistentNotifications enforces the one rule that binds the reminder
// policy to the priority axis (issue #825, from #820: "disponível apenas para
// mensagens Urgent").
//
// Refused rather than silently ignored. A sender who ticked the box on an
// important message asked for something this version does not do, and quietly
// sending without reminders would leave them believing the message keeps asking
// when it does not — the one failure mode a persistent notification has.
//
// It lives in the domain so an internal caller that never sees an HTTP request
// is held to the same rule, and chat.messages repeats it as
// messages_persistent_notifications_priority_check; that is defence in depth,
// not the primary control.
func ValidatePersistentNotifications(priority MessagePriority, persistent bool) error {
	if persistent && priority.OrStandard() != MessagePriorityUrgent {
		return ErrPersistentNotificationsRequireUrgent
	}
	return nil
}

// MessageBodyFormat selects the grammar used to render BodyText.
type MessageBodyFormat string

const (
	MessageBodyFormatV1 MessageBodyFormat = "v1"
	MessageBodyFormatV2 MessageBodyFormat = "v2"
	MessageBodyFormatV3 MessageBodyFormat = "v3"
)

// Message is a single message posted to a channel or a DM conversation.
//
// Exactly one of ChannelID and DMConversationID is non-empty; the other is
// always empty string (maps to NULL in the database).
//
// ParentMessageID, ForwardedFromMessageID, and ReferencedMessageID are empty
// string when NULL (no reference). EditedAt and DeletedAt are zero time.Time
// when NULL.
type Message struct {
	ID string
	// Seq is the message's position in its conversation (issue #1216), loaded
	// only for a timeline ordered by it (issue #1221): nil in any other read.
	Seq              *int64
	WorkspaceID      string
	ChannelID        string
	DMConversationID string
	SenderID         string
	Kind             MessageKind
	BodyText         string
	BodyFormat       MessageBodyFormat
	Status           MessageStatus
	// Priority is the author's own claim about how urgently this message asks
	// to be attended to (issue #821). It is set once, when the message is
	// created, and no edit path changes it.
	//
	// It is data on the message and nothing else: it authorises nothing, and
	// this type performs no notification side effect because of it. A policy
	// that later decides how to alert somebody reads this; it is not told what
	// to do by it.
	Priority MessagePriority
	// AcknowledgementRequired is the author asking their recipients to confirm
	// receipt explicitly (issue #824). Set once, when the message is created;
	// no edit path changes it, and editing the body does not reset any answer
	// already given.
	//
	// It is an axis of its own and not a consequence of Priority: #820 keeps
	// the two independent in the domain even though the first release's UI only
	// offers acknowledgement on an urgent message. Like Priority it authorises
	// nothing — the per-recipient rows it causes to be written are derived in
	// the database from membership, never from anything a client sends.
	AcknowledgementRequired bool
	// PersistentNotifications is the author asking an urgent message to keep
	// asking until each recipient confirms it, answers it, or the reminders run
	// out (issue #825). Set once, when the message is created; no edit path
	// changes it.
	//
	// It is an intent and not a schedule. What it causes is a server-side
	// reminder lifecycle whose interval, ceiling and per-recipient state are
	// all decided by the server — see notificationevent.UrgentReminderInterval
	// and MaxUrgentReminders — so there is nothing here a client names and
	// nothing it can lengthen.
	//
	// Independent of AcknowledgementRequired, which #820 states outright: a
	// message may keep asking without asking for a button to be pressed, and a
	// message may ask for confirmation without ever reminding anybody.
	PersistentNotifications bool
	// LinkSafety is the link-safety axis, independent of Status. See
	// MessageLinkSafety: it is what a client needs to decide whether to draw the
	// "could not verify" notice, and what nothing in this service may read as
	// permission to fetch a URL.
	LinkSafety MessageLinkSafety
	// Links are the per-occurrence link entities the backend derived from the
	// body (issue #807): what is a link, where it points, what is known about
	// it and what the reader may do with it. Populated by the read paths that
	// serve a message; nil for a message without links.
	Links                  []MessageLink
	ParentMessageID        string
	ForwardedFromMessageID string
	ReferencedMessageID    string
	EditedAt               time.Time
	EditCount              int
	DeletedAt              time.Time
	CreatedAt              time.Time
	UpdatedAt              time.Time

	// EventType and EventPayload describe a server-generated conversation event
	// and are set only on Kind == MessageKindSystem (issue #527). The database
	// enforces that pairing, so a user message can never carry one — which is
	// what keeps a system event unforgeable through the ordinary send endpoint.
	EventType    string
	EventPayload ConversationEventPayload

	// Populated by list queries that JOIN auth.users; empty for create results.
	SenderDisplayName string
	SenderEmail       string
	// SenderAvatarURL is the sender's auth.users.avatar_url, projected through
	// the same JOIN as SenderDisplayName/SenderEmail. Empty when unset — never
	// defaulted or fetched from elsewhere, so a message says nothing about an
	// avatar the sender never configured.
	SenderAvatarURL string
	// IsIntegration is true only when chat.message_webhook_origins identifies
	// this message as sent by an incoming webhook (issue #499). Never set from
	// client input.
	IsIntegration bool
	// WebhookAttachments holds structured rich cards sent by an incoming
	// webhook (issue #1322). Populated only for integration messages.
	WebhookAttachments []WebhookAttachment
	// WebhookMentions holds the server-validated mentions carried by an
	// incoming webhook message (issue #1341). Populated only for integration
	// messages; never trusted from client input.
	WebhookMentions []WebhookMention
	Reactions       []MessageReaction

	// IsFavorited reports whether the requesting user favorited this message.
	// Always scoped to the caller — never exposes other users' favorites.
	IsFavorited bool

	// Quoted is the immediate parent message preview for quote-reply.
	// It is intentionally one level only; nested parent quotes are not populated.
	//
	// It is a *presentation* DTO and must not be read as a semantic authority:
	// it is blanked for a removed message, withheld for a condemned body, and
	// absent from every projection that does not join the parent. Whether this
	// message answers somebody is ReplyToSenderID, below.
	Quoted *QuotedMessage

	// ReplyToSenderID is the author of the message this one replies to, read
	// from the persisted parent row (issue #136).
	//
	// It exists because a notification policy has to know "does this answer
	// somebody" and Quoted cannot be asked: it is shaped by what a reader may
	// see, so a deleted parent or a condemned body would silently turn a reply
	// into an ordinary message. This field is the fact, and survives every rule
	// that governs the preview.
	//
	// The same fact chat.notification_outbox's recipient CTE reads as
	// parent.sender_id, so the realtime path and the push path classify one
	// message identically. Empty when this message replies to nothing, or when
	// the projection that produced it did not join the parent — never derived
	// from anything a client sent.
	ReplyToSenderID string

	// Reference is the caller-authorized RF-09 preview. When the message has a
	// reference but the caller cannot currently read its origin, Available is false
	// and every other field is empty.
	Reference *MessageReference

	// Attachments are the files bound to this message (RF-32), read through
	// chat.message_attachments. Empty for every message that carries none.
	Attachments []MessageAttachment

	// CreateFingerprint identifies the operation that created this message, and
	// is populated only by the idempotency replay lookup. It never leaves the
	// service layer — no HTTP response carries it — and exists so a reused key
	// can be told from a genuine retry.
	CreateFingerprint string

	// CreatedConversationEventID is transient metadata returned only by the
	// atomic create statement when that same statement also added mentioned
	// members. The service uses it to announce the persisted system message
	// after commit, and the create response exposes only this ID so the author
	// can reconcile that same event when its own realtime echo is unavailable.
	CreatedConversationEventID string
	// AutoAddedMemberIDs and MemberCount are transient create metadata for the
	// post-commit realtime publication. They never reach HTTP projections.
	AutoAddedMemberIDs []string
	MemberCount        int
}

// MaxMessageAttachments bounds how many attachments one message may be created
// with.
//
// The associative table stores positions 0..9, so ten is both the product
// policy and the storage ceiling. It is enforced server-side: an unbounded list
// would turn one message request into unbounded authorization work.
const (
	MaxMessageAttachments            = 10
	DefaultMaxMessageAttachmentBytes = int64(512 << 20)
)

// MessageAttachment is the metadata a message viewer may see about a file bound
// to a message.
//
// The omissions are the contract. There is no storage object key, no wrapped
// DEK, no KEK identifier, no envelope version and no scanner detail: those are
// file-service's internals and never leave it. Status and PreviewStatus are the
// two lifecycle values the UI needs to decide what to draw, and neither grants
// anything — content and preview delivery are gated by file-service on every
// request, against the row rather than against anything said here.
type MessageAttachment struct {
	ID       string
	Filename string
	// ContentType is the detected type when the server has one, and the declared
	// one otherwise. It is a rendering hint, never an authorization input.
	ContentType   string
	SizeBytes     int64
	Status        string
	PreviewStatus string
	// AudioKind is "voice" for a composer recording, empty otherwise (issue
	// #670). It is files.attachments' own explicit tag, read through
	// unchanged — never derived here from ContentType or Filename.
	AudioKind string
	// DurationMs is the client-declared recording length in milliseconds, 0
	// when absent. Display only, exactly like ContentType being a hint: it
	// grants nothing and is never used to authorize or bound anything.
	DurationMs int64
}

// MessageEditHistory is a previous persisted version of a message body.
type MessageEditHistory struct {
	ID           string
	MessageID    string
	Body         string
	BodyFormat   MessageBodyFormat
	EditorUserID string
	VersionedAt  time.Time
}

// ValidateMessageEdit enforces author, state, and workspace-window rules.
// now must come from the server/database, never from the request payload.
//
// The state rule is an allowlist rather than a "not deleted" check, and that is
// deliberate. It used to permit every status except deleted, so RF-21's new
// withheld state was editable by default — and editing one published a
// message.updated carrying the new body to everyone subscribed to the target,
// which is precisely the content the withholding exists to keep from them.
// Adding a state to MessageStatus must not silently make it editable, so the
// question this asks is "is this state editable?" and not "is this state one of
// the ones I remembered to exclude?".
func ValidateMessageEdit(message Message, requesterID string, editWindowSeconds *int, now time.Time) error {
	// A system message is an immutable record of something that happened — a
	// rename, a departure (issue #527). Its sender_id is the actor, so without
	// this the person who renamed a channel could edit the line that says they
	// did. The same rule ValidateMessageDelete already applies, for the same
	// reason: these operations presuppose a user message.
	if message.Kind != MessageKindUser {
		return ErrEditForbidden
	}
	if message.SenderID != requesterID || !message.DeletedAt.IsZero() || !message.Status.isEditable() {
		return ErrEditForbidden
	}
	if editWindowSeconds != nil && now.Sub(message.CreatedAt) > time.Duration(*editWindowSeconds)*time.Second {
		return ErrEditWindowExpired
	}
	return nil
}

// ValidateMessageDelete allows only the author of a user message to remove it.
// Already-deleted messages are valid so DELETE remains idempotent.
func ValidateMessageDelete(message Message, requesterID string) error {
	if message.SenderID != requesterID || message.Kind != MessageKindUser {
		return ErrForbidden
	}
	return nil
}

// QuotedMessage is the inline parent preview attached to a reply.
// Status is kept for serializers to reuse the deleted-message placeholder rule.
type QuotedMessage struct {
	ID         string
	AuthorID   string
	BodyText   string
	BodyFormat MessageBodyFormat
	Status     MessageStatus
	DeletedAt  time.Time
	CreatedAt  time.Time
	UpdatedAt  time.Time
	// LinkSafety is the quoted message's own marker, read live from its row.
	// A quote is a copy of a body, so it has to answer the same question the
	// body does — and a message condemned after being quoted has to stop
	// showing through the quote (issue #135, CQ-002).
	LinkSafety MessageLinkSafety
	// AuthorDisplayName is the quoted author's name, joined server-side from the
	// same row the quote is read from (issue #1099), so the preview never depends
	// on the original being among the pages a client happens to hold. Empty only
	// when the author's account no longer exists.
	AuthorDisplayName string
}

// MessageReference is the one-level, read-time preview of a cross-target
// message reference. It deliberately excludes author IDs, reactions, edit
// history, deletion state, attachments, and nested references.
type MessageReference struct {
	Available         bool
	MessageID         string
	TargetType        string
	TargetID          string
	TargetLabel       string
	AuthorDisplayName string
	BodyText          string
	BodyFormat        MessageBodyFormat
	CreatedAt         time.Time
	UpdatedAt         time.Time
	// LinkSafety of the referenced message, for the same reason as on a quote.
	LinkSafety MessageLinkSafety
}

// FavoriteMessage is one entry in a user's private favorites list.
type FavoriteMessage struct {
	Message     Message
	FavoritedAt time.Time
}

// MessageReaction is an aggregate safe to expose to a message viewer.
type MessageReaction struct {
	Emoji       string
	Count       int
	ReactedByMe bool
	// Users names the first few people behind Count, so a client can say who
	// reacted without asking again per badge or per hover (issue #496). It is
	// deliberately a prefix, not the whole set: the tooltip shows two names and
	// summarises the rest from Count, so carrying more would be payload nobody
	// renders.
	Users []ReactionUser
}

// ReactionUser is the minimum identity a reaction tooltip needs: who it is, and
// what to call them. No email, no username, no profile — a viewer already
// authorized to read the message learns a name they can already see on it.
type ReactionUser struct {
	UserID      string
	DisplayName string
}
