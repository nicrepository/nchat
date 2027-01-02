package config

import (
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"

	platformconfig "github.com/nicrepository/nchat/libs/go/platform/config"
	"github.com/nicrepository/nchat/services/chat-service/internal/ws"
)

const (
	serviceName = "chat-service"
	defaultPort = 8082

	defaultJWTIssuer   = "nchat-auth"
	defaultJWTAudience = "nchat-api"

	// defaultMentionLabelCacheTTLSeconds matches service.defaultMentionLabelCacheTTL.
	defaultMentionLabelCacheTTLSeconds  = 45
	defaultReactionRateLimitMaxActions  = 60
	defaultReactionRateLimitWindowSecs  = 60
	defaultCallRingTimeoutSeconds       = 30
	defaultCallStartRateLimitMaxActions = 10
	defaultCallStartRateLimitWindowSecs = 60
	defaultTypingRateLimitMaxActions    = 20
	defaultTypingRateLimitWindowSecs    = 30
	defaultMaxMessageAttachments        = 10
	defaultMaxMessageAttachmentBytes    = int64(512 << 20)
	maxMessageAttachmentBytesCeiling    = int64(5 << 30)

	// wsInstanceIDMaxLen matches sourceInstanceIDMaxLen in the ws package.
	// Kept in sync manually; both must allow the same set of valid identifiers.
	wsInstanceIDMaxLen = 64
)

// wsInstanceIDRe mirrors sourceInstanceIDRe in the ws package.
// Restricts WS_INSTANCE_ID to characters that are safe for structured logging
// and Valkey echo-suppression. Raw UUIDs, hostnames, and pod names all match.
var wsInstanceIDRe = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)

type Config struct {
	ServiceName               string
	Env                       string
	Port                      int
	ReadHeaderTimeoutSeconds  int
	DatabaseURL               string
	DBConnectTimeoutSeconds   int
	MaxMessageAttachments     int
	MaxMessageAttachmentBytes int64

	// AuthJWTHMACSecret is the shared HMAC secret used to validate access tokens
	// issued by auth-service. Must match AUTH_JWT_HMAC_SECRET in auth-service.
	// When empty or too short, the sidebar and all authenticated endpoints
	// return 503.
	AuthJWTHMACSecret string
	// AuthJWTIssuer is the expected JWT issuer claim. Must match auth-service.
	AuthJWTIssuer string
	// AuthJWTAudience is the expected JWT audience claim. Must match auth-service.
	AuthJWTAudience string

	// ValkeyURL is the connection string for the Valkey instance.
	// Example: "valkey://localhost:6379". Empty disables Valkey features and
	// makes a database-backed instance unready because reactions require the
	// shared Valkey anti-abuse limiter.
	// Must be provided via Sealed Secrets/vault in staging and production —
	// see docs/security/secrets-owners.md for the owner of this secret.
	ValkeyURL string
	// MentionLabelCacheTTLSeconds controls how long resolved mention labels
	// (display names) stay cached in Valkey. Defaults to 45s. Lower values
	// propagate display-name changes and account deactivation/deletion
	// ("right to be forgotten") faster, at the cost of more Valkey load.
	MentionLabelCacheTTLSeconds int
	// ReactionRateLimitMaxActions and ReactionRateLimitWindowSeconds control
	// the shared per-user reaction limiter in Valkey.
	ReactionRateLimitMaxActions     int
	ReactionRateLimitWindowSeconds  int
	CallRingTimeoutSeconds          int
	CallStartRateLimitMaxActions    int
	CallStartRateLimitWindowSeconds int
	// TypingRateLimitMaxActions and TypingRateLimitWindowSeconds control the
	// shared per-user limiter (see ws.ValkeyReactionLimiter.AllowActionWithLimit)
	// applied to typing.start. typing.stop is never rate-limited.
	TypingRateLimitMaxActions    int
	TypingRateLimitWindowSeconds int
	// ValkeyWSBroadcastEnabled enables distributed WebSocket broadcast via
	// Valkey Pub/Sub. When false, broadcast is in-process only (NopBus).
	// Defaults to false; safe for local development and test environments.
	ValkeyWSBroadcastEnabled bool
	// WSInstanceID is a stable identifier for this chat-service instance.
	// Used for echo-suppression in distributed broadcast.
	// Generated automatically at startup if not set via WS_INSTANCE_ID or if
	// the configured value fails validation (non-empty, ≤64 chars, [A-Za-z0-9._-]).
	WSInstanceID string

	// WebSocket resource controls. Values are loaded from:
	// WS_MAX_CONNECTIONS_PER_USER, WS_INBOUND_MESSAGES_PER_MINUTE,
	// WS_INBOUND_BURST, and WS_MAX_INVALID_MESSAGES.
	// Missing, non-integer, zero, or negative values fall back to the safe
	// defaults from ws.DefaultHandlerConfig().
	WSMaxConnectionsPerUser    int
	WSInboundMessagesPerMinute int
	WSInboundBurst             int
	WSMaxInvalidMessages       int

	// LinkSafetyEnabled gates the RF-21 Safe Browsing check that runs before a
	// message carrying a link is persisted. Off by default: enabling it makes
	// message creation depend on a third party being reachable, and a
	// deployment gets that by asking for it.
	//
	// Credentials are the whole rest of the configuration. Verdict TTL and
	// provider timeout are constants in libs/go/platform/urlsafety, shared with
	// file-service, so the two services cannot disagree about how long a host
	// stays cleared.
	//
	// Enabled without credentials is a start-up error, not a degraded mode. A
	// nil checker means one thing and one thing only — the flag is false — so
	// there is no state in which the service runs believing the check is on
	// while nothing is being checked.
	LinkSafetyEnabled bool
	// LinkSafetyGoogleWebRiskKey is the primary reputation source (issue #928).
	//
	// Google Web Risk answers the question RF-21 actually asks — "do the malware
	// and social-engineering lists name this URL?" — synchronously, and answers
	// it for ordinary URLs. Cloudflare URL Scanner, which used to be the only
	// source, is a scanner: it is entitled to decline, and in production it did,
	// leaving perfectly ordinary links permanently interstitial because this
	// system correctly refuses to read "no verdict" as a clearance.
	//
	// Required whenever the feature is on, for the reason the Cloudflare
	// credentials are: a primary that cannot be built is a security control that
	// is silently absent. Never logged, echoed in an error, or sent to a client.
	LinkSafetyGoogleWebRiskKey  string
	LinkSafetyCloudflareAccount string
	LinkSafetyCloudflareToken   string

	// LinkPreviewEnabled gates rich previews (issue #807): the server-side
	// fetch of a cleared URL's Open Graph metadata and image. Off by default,
	// because on it makes this service open outbound connections to hosts users
	// named. Independent of LinkSafetyEnabled: safety decides what may be
	// clicked and fetched; this decides only whether the fetch happens. Off, safe
	// links stay clickable, no preview is queued, stored cards are not served
	// and queued work drains as failed.
	LinkPreviewEnabled bool

	// WebhookSecretEncryptionKey is the base64-encoded 32-byte AES-256-GCM key
	// used to seal outgoing webhook signing secrets at rest (issue #499).
	// Optional at startup; when unset, outgoing webhook creation/rotation is
	// refused instead of storing signing secrets in plaintext.
	WebhookSecretEncryptionKey string

	// What this deployment is willing to spend at the provider (RF-21 capacity).
	//
	// None of these have a "correct" value this code could pick, and that is why
	// they are configuration rather than constants: the right submission rate is
	// whatever the Cloudflare plan this deployment is billed under allows, and
	// nothing here may assume a plan. The defaults below are conservative — a
	// deployment that sets nothing gets a system that refuses early rather than
	// one that spends an account's quota at whatever rate its replicas manage.
	//
	// The unit throughout is a *new canonical URL*: one that has no fresh verdict
	// and no scan already queued. A cached clearance, a URL another message is
	// already waiting on, a duplicate inside one body and an idempotent replay
	// are all free, because none of them costs the provider anything.

	// LinkSafetyWorkspaceBudget is how many new canonical URLs one workspace may
	// introduce per window, shared by create, DM, edit and forward so that no
	// endpoint is a way around the others. Zero disables the budget.
	LinkSafetyWorkspaceBudget int
	// LinkSafetyBudgetWindowSeconds is the fixed window those budgets count in.
	LinkSafetyBudgetWindowSeconds int
	// LinkSafetyMaxPendingJobs caps undecided scans deployment-wide. It is the
	// backpressure that keeps one busy tenant from making every other tenant's
	// messages wait behind a queue nobody can drain. Zero disables the cap.
	LinkSafetyMaxPendingJobs int
	// LinkSafetyProviderSubmitLimit and LinkSafetyProviderSubmitWindowSeconds
	// bound submissions to Cloudflare across every replica. This is the one that
	// has to match the plan: it is a limit on the thing the provider counts, and
	// a per-process limiter multiplied by the replica count is not one.
	LinkSafetyProviderSubmitLimit         int
	LinkSafetyProviderSubmitWindowSeconds int
	// LinkSafetySubmitUncertainTimeoutSeconds is when a submission whose outcome
	// was never recorded starts being reported as stale.
	//
	// It gates no action. There is deliberately no setting that lets an uncertain
	// submission be sent again — once a POST may have reached Cloudflare, no
	// amount of elapsed time makes another one safe, and Cloudflare has no
	// idempotency token that would make it free. Crossing this threshold changes
	// one metric label and nothing else; reconciliation continues either way.
	LinkSafetySubmitUncertainTimeoutSeconds int

	// ConversationNotificationLevelsEnabled gates the granular per-conversation
	// notification level introduced by issue #136: `mentions_replies` beside the
	// mute that already existed.
	//
	// Off by default, and that default is the rollout contract rather than
	// caution. Production runs two release slots against one database, and a
	// slot from before #136 reads *any* row of
	// chat.conversation_notification_prefs as a mute. A row saying "mentions and
	// replies, not silenced" would therefore silence that person on the old slot
	// — a notification lost by a schema they cannot see. So the reader half
	// ships first and understands the new shape, the writer half stays closed,
	// and a deployment opens it once no such reader is left.
	//
	// It gates writes only. Every reader in this build already understands a
	// granular row, with the flag in either position, so enabling it and rolling
	// back to this same build cannot reinterpret a row that was already written.
	ConversationNotificationLevelsEnabled bool

	// ManualPresenceEnabled gates the manual presence writer of issue #798: a
	// member choosing Busy, Do Not Disturb, Volto já, Away, Available or Appear
	// offline through /api/chat/presence/me.
	//
	// Off by default for the same reason as the level above. A slot from before
	// #798 neither reads chat.user_presence nor understands the settings hint, so
	// a choice written while such a slot still serves a WebSocket would never
	// reach the people that slot serves — and appearing offline would not hide
	// anybody there. The readers ship first; the writer opens once the previous
	// slot has no pods left (runbook section 16c).
	//
	// It gates writes only. Every reader in this build honours a stored manual
	// state with the gate in either position, so closing it again stops new
	// choices without reinterpreting ones already made; they lapse at their own
	// expiry, at most 31 days later.
	ManualPresenceEnabled bool

	// MeetingRealtimeEnabled gates the meeting.updated writer of issue #1056.
	//
	// Off by default for the reason #948 states: a slot from before #1056 sees
	// an unknown event type on the shared Valkey channel and drops it as
	// invalid. The reader half — accepting and fanning the event out — ships in
	// every build with the gate in either position; the writer opens once the
	// previous slot has no pods left. Closing it again stops new hints only:
	// clients still converge by refetching on reconnect and visibility.
	MeetingRealtimeEnabled bool

	// MeetingTimelineCardsEnabled gates the meeting_scheduled system message of
	// issue #1057, the anchor of a meeting's card in its conversation.
	//
	// Off by default for the reason #948 states: the row is shared through
	// PostgreSQL, and a slot from before #1057 does not know the event type.
	// That slot does not fail on it — it clears the type and its clients show
	// the generic "Evento da conversa" line (#1082) — but it cannot render the
	// card. The readers ship in every build with the gate in either position;
	// the writer opens once the previous slot has no pods left. Closing it again
	// stops new anchors only: cards already written keep rendering.
	MeetingTimelineCardsEnabled bool

	// MeetingCallsEnabled opens the meeting call target of issue #1060: entering
	// a scheduled meeting's call, and the join window the meeting read tells
	// each reader.
	//
	// Off by default for the reason #948 states: a meeting call is a chat.calls
	// row every slot reads, and a slot from before #1060 can neither authorize
	// its lease renewals nor have media-service issue its token, so a
	// participant whose connection lands there would drop. The readers ship in
	// every build; the gate opens once the previous slot has no pods left and
	// media-service runs #1060. Closing it again stops new admissions; calls in
	// progress end as their participants leave.
	MeetingCallsEnabled bool

	// MessageSeqUnreadEnabled derives unread from the frontier in message_seq
	// order and lists conversations in that same order (issue #1221, ADR-0006
	// D-3 and D-8). One gate for both on purpose: a read point in one order over
	// a timeline in the other is not a prefix of what the reader saw.
	//
	// Off by default. Opening it needs sequencing active, the history backfilled,
	// every read state seeded and no older release writing (runbook, section
	// 16h); the frontier itself is written whatever this says.
	MessageSeqUnreadEnabled bool

	// ReadCountsInvalidationEnabled opens read_counts.invalidated, the hint that
	// a conversation's read counts may have changed (issue #1222).
	//
	// Off by default, and to stay off until exposures are collected (#1364) under
	// the workspace's policy (#1226): it names no reader, but in a direct
	// conversation there is only one it can be. The reader's own
	// read_cursor.updated does not depend on it.
	ReadCountsInvalidationEnabled bool

	// MessageExposureEnabled opens individual read receipts (issues #1364 and
	// #1226): the exposure_context of a sidebar row, which a client needs before it
	// may collect anything, and POST …/exposures, which records what it collected.
	//
	// Off by default. Alone it collects nothing: the database's gate (chat/000089,
	// E7) has to be open, which takes its own approved procedure, the workspace's
	// policy has to allow it, and the reader has to have been given notice.
	MessageExposureEnabled bool

	linkSafetyEnabledInvalid                     bool
	linkPreviewEnabledInvalid                    bool
	conversationNotificationLevelsEnabledInvalid bool
	manualPresenceEnabledInvalid                 bool
	meetingRealtimeEnabledInvalid                bool
	meetingTimelineCardsEnabledInvalid           bool
	meetingCallsEnabledInvalid                   bool
	messageSeqUnreadEnabledInvalid               bool
	readCountsInvalidationEnabledInvalid         bool
	messageExposureEnabledInvalid                bool
}

func Load() Config {
	wsDefaults := ws.DefaultHandlerConfig()
	linkSafetyEnabled, linkSafetyEnabledInvalid := configuredBool("CHAT_LINK_SAFETY_ENABLED", false)
	linkPreviewEnabled, linkPreviewEnabledInvalid := configuredBool("CHAT_LINK_PREVIEW_ENABLED", false)
	notificationLevelsEnabled, notificationLevelsInvalid := configuredBool(
		"CHAT_CONVERSATION_NOTIFICATION_LEVELS_ENABLED", false)
	manualPresenceEnabled, manualPresenceInvalid := configuredBool("CHAT_MANUAL_PRESENCE_ENABLED", false)
	meetingRealtimeEnabled, meetingRealtimeInvalid := configuredBool("CHAT_MEETING_REALTIME_ENABLED", false)
	meetingCardsEnabled, meetingCardsInvalid := configuredBool("CHAT_MEETING_TIMELINE_CARDS_ENABLED", false)
	meetingCallsEnabled, meetingCallsInvalid := configuredBool("CHAT_MEETING_CALLS_ENABLED", false)
	messageSeqUnreadEnabled, messageSeqUnreadInvalid := configuredBool("CHAT_MESSAGE_SEQ_UNREAD_ENABLED", false)
	readCountsEnabled, readCountsInvalid := configuredBool("CHAT_READ_COUNTS_INVALIDATION_ENABLED", false)
	messageExposureEnabled, messageExposureInvalid := configuredBool("CHAT_MESSAGE_EXPOSURE_ENABLED", false)
	return Config{
		ServiceName:                 serviceName,
		Env:                         platformconfig.GetString("APP_ENV", "development"),
		Port:                        platformconfig.GetInt("PORT", defaultPort),
		ReadHeaderTimeoutSeconds:    platformconfig.GetInt("READ_HEADER_TIMEOUT_SECONDS", 5),
		DatabaseURL:                 platformconfig.GetString("DATABASE_URL", ""),
		DBConnectTimeoutSeconds:     platformconfig.GetInt("DB_CONNECT_TIMEOUT_SECONDS", 5),
		MaxMessageAttachments:       platformconfig.GetInt("CHAT_MAX_MESSAGE_ATTACHMENTS", defaultMaxMessageAttachments),
		MaxMessageAttachmentBytes:   int64(platformconfig.GetInt("CHAT_MAX_MESSAGE_ATTACHMENT_BYTES", int(defaultMaxMessageAttachmentBytes))),
		AuthJWTHMACSecret:           platformconfig.GetString("AUTH_JWT_HMAC_SECRET", ""),
		AuthJWTIssuer:               platformconfig.GetString("AUTH_JWT_ISSUER", defaultJWTIssuer),
		AuthJWTAudience:             platformconfig.GetString("AUTH_JWT_AUDIENCE", defaultJWTAudience),
		ValkeyURL:                   platformconfig.GetString("VALKEY_URL", ""),
		MentionLabelCacheTTLSeconds: getPositiveInt("MENTION_LABEL_CACHE_TTL_SECONDS", defaultMentionLabelCacheTTLSeconds),
		ReactionRateLimitMaxActions: getPositiveInt("REACTION_RATE_LIMIT_MAX_ACTIONS", defaultReactionRateLimitMaxActions),
		ReactionRateLimitWindowSeconds: getPositiveInt(
			"REACTION_RATE_LIMIT_WINDOW_SECONDS", defaultReactionRateLimitWindowSecs,
		),
		CallRingTimeoutSeconds: getPositiveInt("CALL_RING_TIMEOUT_SECONDS", defaultCallRingTimeoutSeconds),
		CallStartRateLimitMaxActions: getPositiveInt(
			"CALL_START_RATE_LIMIT_MAX_ACTIONS", defaultCallStartRateLimitMaxActions,
		),
		CallStartRateLimitWindowSeconds: getPositiveInt("CALL_START_RATE_LIMIT_WINDOW_SECONDS", defaultCallStartRateLimitWindowSecs),
		TypingRateLimitMaxActions: getPositiveInt(
			"TYPING_RATE_LIMIT_MAX_ACTIONS", defaultTypingRateLimitMaxActions,
		),
		TypingRateLimitWindowSeconds: getPositiveInt(
			"TYPING_RATE_LIMIT_WINDOW_SECONDS", defaultTypingRateLimitWindowSecs,
		),
		ValkeyWSBroadcastEnabled:   platformconfig.GetBool("VALKEY_WS_BROADCAST_ENABLED", false),
		WSInstanceID:               sanitizeWSInstanceID(platformconfig.GetString("WS_INSTANCE_ID", "")),
		WSMaxConnectionsPerUser:    getPositiveInt("WS_MAX_CONNECTIONS_PER_USER", wsDefaults.MaxConnectionsPerUser),
		WSInboundMessagesPerMinute: getPositiveInt("WS_INBOUND_MESSAGES_PER_MINUTE", wsDefaults.InboundMessagesPerMinute),
		WSInboundBurst:             getPositiveInt("WS_INBOUND_BURST", wsDefaults.InboundBurst),
		WSMaxInvalidMessages:       getPositiveInt("WS_MAX_INVALID_MESSAGES", wsDefaults.MaxInvalidMessages),
		LinkSafetyEnabled:          linkSafetyEnabled,
		LinkPreviewEnabled:         linkPreviewEnabled,
		// Never logged, echoed in an error, or sent to a client.
		WebhookSecretEncryptionKey: platformconfig.GetString("WEBHOOK_SECRET_ENCRYPTION_KEY", ""),
		// Never logged, echoed in an error, or sent to a client.
		LinkSafetyGoogleWebRiskKey:  platformconfig.GetString("CHAT_LINK_SAFETY_GOOGLE_WEBRISK_API_KEY", ""),
		LinkSafetyCloudflareAccount: platformconfig.GetString("CHAT_LINK_SAFETY_CLOUDFLARE_ACCOUNT_ID", ""),
		// Never logged, echoed in an error, or sent to a client.
		LinkSafetyCloudflareToken: platformconfig.GetString("CHAT_LINK_SAFETY_CLOUDFLARE_API_TOKEN", ""),

		LinkSafetyWorkspaceBudget:     platformconfig.GetInt("CHAT_LINK_SAFETY_WORKSPACE_BUDGET", 60),
		LinkSafetyBudgetWindowSeconds: platformconfig.GetInt("CHAT_LINK_SAFETY_BUDGET_WINDOW_SECONDS", 3600),
		LinkSafetyMaxPendingJobs:      platformconfig.GetInt("CHAT_LINK_SAFETY_MAX_PENDING_JOBS", 500),
		LinkSafetyProviderSubmitLimit: platformconfig.GetInt(
			"CHAT_LINK_SAFETY_PROVIDER_SUBMIT_LIMIT", 30),
		LinkSafetyProviderSubmitWindowSeconds: platformconfig.GetInt(
			"CHAT_LINK_SAFETY_PROVIDER_SUBMIT_WINDOW_SECONDS", 60),
		LinkSafetySubmitUncertainTimeoutSeconds: platformconfig.GetInt(
			"CHAT_LINK_SAFETY_SUBMIT_UNCERTAIN_TIMEOUT_SECONDS", 900),
		ConversationNotificationLevelsEnabled: notificationLevelsEnabled,
		ManualPresenceEnabled:                 manualPresenceEnabled,
		MeetingRealtimeEnabled:                meetingRealtimeEnabled,
		MeetingTimelineCardsEnabled:           meetingCardsEnabled,
		MeetingCallsEnabled:                   meetingCallsEnabled,

		MessageSeqUnreadEnabled:        messageSeqUnreadEnabled,
		messageSeqUnreadEnabledInvalid: messageSeqUnreadInvalid,

		ReadCountsInvalidationEnabled:        readCountsEnabled,
		readCountsInvalidationEnabledInvalid: readCountsInvalid,

		MessageExposureEnabled:        messageExposureEnabled,
		messageExposureEnabledInvalid: messageExposureInvalid,

		linkSafetyEnabledInvalid:                     linkSafetyEnabledInvalid,
		linkPreviewEnabledInvalid:                    linkPreviewEnabledInvalid,
		conversationNotificationLevelsEnabledInvalid: notificationLevelsInvalid,
		manualPresenceEnabledInvalid:                 manualPresenceInvalid,
		meetingRealtimeEnabledInvalid:                meetingRealtimeInvalid,
		meetingTimelineCardsEnabledInvalid:           meetingCardsInvalid,
		meetingCallsEnabledInvalid:                   meetingCallsInvalid,
	}
}

// Validate refuses a configuration that cannot be honoured.
//
// It is deliberately narrow. This service degrades rather than fails for a
// missing dependency — no database means unready, no Valkey means reactions are
// off — and that stays true. What it may not do is degrade a *security control*
// silently, and RF-21 has two ways of doing exactly that:
//
//   - an unparseable flag. platformconfig.GetBool folds a bad value into its
//     fallback, so CHAT_LINK_SAFETY_ENABLED=enabled would boot with Safe
//     Browsing off and no symptom other than nothing ever being blocked;
//   - an enabled flag with no credentials. The checker could not be built, the
//     gate would be absent, and messages would be accepted unchecked by a
//     deployment that explicitly asked for them to be checked.
//
// Both are start-up errors, the same way file-service treats them. There is no
// third state: either the check is off on purpose, or it is on and it works.
func (c Config) Validate() error {
	// Config values built programmatically predate these fields and use the Go
	// zero value to mean "unset". Both downstream builders retain their safe
	// defaults when both are zero. A partial zero remains invalid: it represents
	// an incomplete explicit policy, not a legacy config.
	if c.MaxMessageAttachments != 0 || c.MaxMessageAttachmentBytes != 0 {
		if c.MaxMessageAttachments < 1 || c.MaxMessageAttachments > defaultMaxMessageAttachments {
			return fmt.Errorf("CHAT_MAX_MESSAGE_ATTACHMENTS must be between 1 and %d", defaultMaxMessageAttachments)
		}
		if c.MaxMessageAttachmentBytes < 1 || c.MaxMessageAttachmentBytes > maxMessageAttachmentBytesCeiling {
			return fmt.Errorf("CHAT_MAX_MESSAGE_ATTACHMENT_BYTES must be between 1 and %d", maxMessageAttachmentBytesCeiling)
		}
	}
	if err := c.validateMeetingGates(); err != nil {
		return err
	}
	if err := c.validateWebhookKey(); err != nil {
		return err
	}
	return c.validateLinkSafety()
}

func (c Config) validateWebhookKey() error {
	trimmed := strings.TrimSpace(c.WebhookSecretEncryptionKey)
	if trimmed == "" {
		return nil
	}
	decoded, err := base64.StdEncoding.DecodeString(trimmed)
	if err != nil || len(decoded) != 32 {
		return errors.New("WEBHOOK_SECRET_ENCRYPTION_KEY must be base64 of 32 bytes")
	}
	return nil
}

// validateMeetingGates refuses a malformed meeting rollout gate: like the other
// rollout gates, a typo must neither hide nor invent an enablement.
func (c Config) validateMeetingGates() error {
	if c.meetingRealtimeEnabledInvalid {
		return errors.New("CHAT_MEETING_REALTIME_ENABLED must be a valid boolean")
	}
	if c.meetingTimelineCardsEnabledInvalid {
		return errors.New("CHAT_MEETING_TIMELINE_CARDS_ENABLED must be a valid boolean")
	}
	if c.meetingCallsEnabledInvalid {
		return errors.New("CHAT_MEETING_CALLS_ENABLED must be a valid boolean")
	}
	return nil
}

// validateLinkSafety checks the RF-21 settings.
//
// The error names the variable and never its value: a start-up message is a log
// line, and the token must not appear in one.
func (c Config) validateLinkSafety() error {
	if c.linkSafetyEnabledInvalid {
		return errors.New("CHAT_LINK_SAFETY_ENABLED must be a valid boolean")
	}
	if c.linkPreviewEnabledInvalid {
		return errors.New("CHAT_LINK_PREVIEW_ENABLED must be a valid boolean")
	}
	// A typo in the rollout gate must not read as "off" *or* as "on": the first
	// would hide a deliberate enablement, the second would open a writer nobody
	// asked to open. Refusing to start is the only answer that cannot be
	// mistaken for either.
	if c.conversationNotificationLevelsEnabledInvalid {
		return errors.New("CHAT_CONVERSATION_NOTIFICATION_LEVELS_ENABLED must be a valid boolean")
	}
	if c.messageSeqUnreadEnabledInvalid {
		return errors.New("CHAT_MESSAGE_SEQ_UNREAD_ENABLED must be a valid boolean")
	}
	if c.readCountsInvalidationEnabledInvalid {
		return errors.New("CHAT_READ_COUNTS_INVALIDATION_ENABLED must be a valid boolean")
	}
	if c.messageExposureEnabledInvalid {
		return errors.New("CHAT_MESSAGE_EXPOSURE_ENABLED must be a valid boolean")
	}
	if c.manualPresenceEnabledInvalid {
		return errors.New("CHAT_MANUAL_PRESENCE_ENABLED must be a valid boolean")
	}
	if !c.LinkSafetyEnabled {
		return nil
	}
	// The primary. There is no reading of "enabled with no primary": the
	// composition would degrade to Cloudflare alone, which is the configuration
	// issue #928 exists to replace, and it would do so without a symptom other
	// than links staying interstitial.
	if c.LinkSafetyGoogleWebRiskKey == "" {
		return errors.New("CHAT_LINK_SAFETY_GOOGLE_WEBRISK_API_KEY is required when CHAT_LINK_SAFETY_ENABLED is true")
	}
	// The fallback, and it is required rather than optional — the explicit
	// choice issue #928 §6 asks for, made the way every other credential on this
	// path is made. A deployment that could start with a primary and no fallback
	// would have two meanings for the same state: "we chose Web Risk only" and
	// "the Cloudflare secret failed to mount", and nothing distinguishes them at
	// run time except links that quietly stop resolving whenever Web Risk is
	// down. Refusing to start names the second one immediately.
	if c.LinkSafetyCloudflareAccount == "" {
		return errors.New("CHAT_LINK_SAFETY_CLOUDFLARE_ACCOUNT_ID is required when CHAT_LINK_SAFETY_ENABLED is true")
	}
	if c.LinkSafetyCloudflareToken == "" {
		return errors.New("CHAT_LINK_SAFETY_CLOUDFLARE_API_TOKEN is required when CHAT_LINK_SAFETY_ENABLED is true")
	}
	return c.validateLinkSafetyCapacity()
}

// validateLinkSafetyCapacity refuses capacity settings that could not do their
// job.
//
// The semantics are stated rather than inferred, because the two readings of
// "0" are opposite and getting it wrong is silent either way:
//
//   - a limit of zero *disables* that ceiling. A deployment that has not decided
//     on a number gets no ceiling rather than a ceiling of nothing, because a
//     security control that fails into "no message with a link works" is a
//     control somebody switches off entirely;
//   - a window of zero is refused. A window is the unit a limit is counted in,
//     so a limit with no window is not a weaker limit, it is a meaningless one —
//     and silently treating it as disabled would hide a typo that removed the
//     protection.
//
// Negative values are refused everywhere: there is no reading of them.
func (c Config) validateLinkSafetyCapacity() error {
	for _, setting := range []struct {
		name  string
		value int
	}{
		{"CHAT_LINK_SAFETY_WORKSPACE_BUDGET", c.LinkSafetyWorkspaceBudget},
		{"CHAT_LINK_SAFETY_MAX_PENDING_JOBS", c.LinkSafetyMaxPendingJobs},
		{"CHAT_LINK_SAFETY_PROVIDER_SUBMIT_LIMIT", c.LinkSafetyProviderSubmitLimit},
	} {
		if setting.value < 0 {
			return errors.New(setting.name + " must not be negative")
		}
	}
	for _, window := range []struct {
		name  string
		value int
		limit int
	}{
		{"CHAT_LINK_SAFETY_BUDGET_WINDOW_SECONDS", c.LinkSafetyBudgetWindowSeconds, c.LinkSafetyWorkspaceBudget},
		{"CHAT_LINK_SAFETY_PROVIDER_SUBMIT_WINDOW_SECONDS", c.LinkSafetyProviderSubmitWindowSeconds, c.LinkSafetyProviderSubmitLimit},
	} {
		if window.limit > 0 && window.value <= 0 {
			return errors.New(window.name + " must be greater than zero when its limit is enabled")
		}
	}
	if c.LinkSafetySubmitUncertainTimeoutSeconds <= 0 {
		// Refused rather than treated as "report immediately": a threshold of zero
		// would mark every submission stale the moment it starts, which is the
		// same as having no signal at all. It never enables an action either way.
		return errors.New("CHAT_LINK_SAFETY_SUBMIT_UNCERTAIN_TIMEOUT_SECONDS must be greater than zero")
	}
	// A single message may carry up to ten distinct URLs, so a backlog cap below
	// that can never admit one — every send with links would be refused and the
	// feature would look broken rather than protected.
	if c.LinkSafetyMaxPendingJobs > 0 && c.LinkSafetyMaxPendingJobs < maxURLsPerMessage {
		return errors.New("CHAT_LINK_SAFETY_MAX_PENDING_JOBS must allow at least one full message")
	}
	return nil
}

// maxURLsPerMessage mirrors service.maxCheckedURLs. Restated here because this
// is where the backlog cap has to be compared against it, and a cap that cannot
// fit one message is the misconfiguration this check exists to name.
const maxURLsPerMessage = 10

// configuredBool mirrors file-service's helper: an absent variable takes the
// default, a parseable one is honoured, and an unparseable one is reported as
// invalid rather than quietly becoming false.
func configuredBool(key string, fallback bool) (value, invalid bool) {
	raw, configured := os.LookupEnv(key)
	if !configured {
		return fallback, false
	}
	parsed, err := strconv.ParseBool(strings.TrimSpace(raw))
	if err != nil {
		return false, true
	}
	return parsed, false
}

func getPositiveInt(key string, fallback int) int {
	value := platformconfig.GetInt(key, fallback)
	if value <= 0 {
		return fallback
	}
	return value
}

// sanitizeWSInstanceID returns id if it passes validation, or empty string to
// signal that the caller should generate a safe instance ID. The policy mirrors
// the remote source_instance_id checks in the ws package:
//   - non-empty
//   - at most wsInstanceIDMaxLen characters
//   - only [A-Za-z0-9._-] characters (safe for logging and echo-suppression)
func sanitizeWSInstanceID(id string) string {
	if id == "" || len(id) > wsInstanceIDMaxLen || !wsInstanceIDRe.MatchString(id) {
		return ""
	}
	return id
}
