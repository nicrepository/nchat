package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/nicrepository/nchat/libs/go/platform/httputil"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
)

// sidebarProvider is satisfied by *service.SidebarService; extracted for testing.
type sidebarProvider interface {
	GetSidebar(ctx context.Context, userID string) (service.SidebarData, error)
}

type sidebarPinProvider interface {
	PinConversation(ctx context.Context, userID, targetType, targetID string) error
	UnpinConversation(ctx context.Context, userID, targetType, targetID string) error
}

// sidebarMuteProvider is the SidebarService surface the mute routes use,
// declared narrowly and satisfied by the same service the pin routes use.
type sidebarMuteProvider interface {
	MuteConversation(ctx context.Context, userID, targetType, targetID string) error
	UnmuteConversation(ctx context.Context, userID, targetType, targetID string) error
}

// sidebarNotificationPrefProvider is the canonical whole-preference write
// (issue #136), declared as its own narrow surface next to the mute shortcut
// above rather than folded into it: they are two routes with two contracts, and
// a build that wires one and not the other must answer 503 for exactly the one
// it is missing.
type sidebarNotificationPrefProvider interface {
	SetConversationNotificationPreference(ctx context.Context, userID, targetType, targetID, mode string) error
}

// sidebarCapabilityProvider is the service's answer to "may granular levels be
// written in this deployment" (issue #136).
//
// Declared separately from the write surface above so the payload can publish
// the capability for a build that has the service and report `false` for one
// that does not — which is the honest answer for a deployment where the write
// route answers 503 anyway.
type sidebarCapabilityProvider interface {
	ConversationNotificationLevelsEnabled() bool
}

// sidebarMessageOrderProvider is the service's answer to "are unread and the
// timeline in message_seq order" (issue #1221). A service without it is not.
type sidebarMessageOrderProvider interface {
	MessageSeqUnread() bool
}

// sidebarExposureProvider hands out the access contexts individual receipts need
// (issue #1226). None while they are off.
type sidebarExposureProvider interface {
	ExposureContexts(ctx context.Context, workspaceID, userID, sessionID string) (map[string]string, error)
}

type sidebarReadProvider interface {
	MarkConversationRead(ctx context.Context, userID, targetType, targetID string, lastReadMessageID *string, expectedUnreadEpoch *int64, sequenceOrder bool) (domain.ConversationReadState, error)
}

type sidebarUnreadProvider interface {
	MarkConversationUnread(ctx context.Context, userID, targetType, targetID, messageID string) (domain.ConversationReadState, error)
}

// readThroughJSON is the point unread_count is counted from (issue #1082):
// that message's (created_at, id) position, or — with message_id null — an
// instant, everything created at or before it. created_at keeps its full
// fraction for the same reason formatSidebarTime explains: the client orders
// by it. message_seq is present only while unread is derived by it (issue #1221)
// and is then the read point: everything numbered at or below it is read.
type readThroughJSON struct {
	CreatedAt  string  `json:"created_at"`
	MessageID  *string `json:"message_id"`
	MessageSeq *int64  `json:"message_seq,string,omitempty"`
}

func mapReadThrough(point *domain.ReadThrough) *readThroughJSON {
	if point == nil {
		return nil
	}
	return &readThroughJSON{CreatedAt: formatSidebarTime(point.CreatedAt), MessageID: point.MessageID, MessageSeq: point.Seq}
}

// conversationReadStateJSON answers POST …/unread, and is the base of the
// answer to POST …/read: the read state as it stands after the write, which is
// what the client reconciles its projection with.
type conversationReadStateJSON struct {
	UnreadCount int `json:"unread_count"`
	// Same contract as sidebarChannelJSON's unread_mention_count (issue #1393).
	UnreadMentionCount int              `json:"unread_mention_count"`
	ReadThrough        *readThroughJSON `json:"read_through"`
	UnreadEpoch        int64            `json:"unread_epoch"`
	// FirstUnreadSeq is the first eligible unread message's message_seq, absent
	// when nothing is unread or while unread is not derived by it (issue #1221).
	FirstUnreadSeq *int64 `json:"first_unread_seq,string,omitempty"`
}

func mapConversationReadState(state domain.ConversationReadState) conversationReadStateJSON {
	return conversationReadStateJSON{
		UnreadCount:        state.UnreadCount,
		UnreadMentionCount: state.UnreadMentionCount,
		ReadThrough:        mapReadThrough(state.ReadThrough),
		UnreadEpoch:        state.UnreadEpoch,
		FirstUnreadSeq:     state.FirstUnreadSeq,
	}
}

// markReadResponseJSON answers POST …/read, the one answer that carries the
// cumulative shadow cursor (issue #1218).
type markReadResponseJSON struct {
	conversationReadStateJSON
	ReadSeq           *int64  `json:"read_seq,string"`
	ReadSeqAdvancedAt *string `json:"read_seq_advanced_at"`
}

// sidebarWorkspaceJSON is the JSON shape for workspace info in the sidebar response.
type sidebarWorkspaceJSON struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
	// MaxUploadBytes publishes the RF-32 attachment size policy (issue #458) to
	// every member, not just administrators: a client needs it to tell a user
	// what fits before spending their bandwidth on an upload that file-service
	// will refuse. It is a policy number, not a capability — knowing it grants
	// nothing, and file-service re-reads it from the destination's own row on
	// every upload, so a client that ignores or edits this value changes only
	// which error it receives.
	MaxUploadBytes            int64 `json:"max_upload_bytes"`
	MaxMessageAttachments     int   `json:"max_message_attachments"`
	MaxMessageAttachmentBytes int64 `json:"max_message_attachment_bytes"`
}

// sidebarChannelJSON is the JSON shape for a channel in the sidebar response.
//
// CreatedAt and LastMessageAt are the two ordering keys the sidebar sorts each
// section by (issue #414), and they are two fields rather than one pre-resolved
// COALESCE on purpose: a conversation that has never been written to must sort
// *after* every conversation that has activity, however recently it was
// created, and a single collapsed value cannot express that distinction. Both
// come from the database — created_at from the channel row, last_message_at
// from the newest message's own created_at — so the order a client computes is
// the order the persisted state dictates, identical on every reload.
//
// LastMessageAt is a pointer so an empty channel serialises as an explicit
// null: absent-because-empty is a fact the client needs, not a value to guess
// at. It is the only thing said about that message — no body, author, kind or
// id — because ordering is all the sidebar does with it, and a preview is
// deliberately out of scope.
type sidebarChannelJSON struct {
	ID          string `json:"id"`
	Slug        string `json:"slug"`
	DisplayName string `json:"display_name"`
	Type        string `json:"type"`
	IsGeneral   bool   `json:"is_general"`
	CanWrite    bool   `json:"can_write"`
	// CanRename is the server's answer to "may this caller rename this channel"
	// (issue #527). It is presentation only — the row's action menu omits an
	// item the server would refuse — and PATCH /api/chat/channels/{channelID}
	// re-derives the same decision on every call. Never omitempty: a client
	// that predates the field reads a missing value as "no", which hides an
	// action rather than offering one that 403s.
	CanRename bool `json:"can_rename"`
	// Muted is this viewer's own notification preference (issue #527), never a
	// property of the channel. Always false for the general channel, which is
	// not silenceable. Never omitempty: absent must read as "not muted".
	Muted bool `json:"muted"`
	// NotificationLevel is the other half of that preference (issue #136):
	// which events this viewer wants alerts for here, independently of the mute.
	//
	// Both fields travel, and the single mode a settings page shows is the
	// precedence between them — a mute wins. The derived value is deliberately
	// not a third field: the client updates this pair optimistically when the
	// sidebar's mute shortcut is used, and a server-sent mode would be stale
	// the moment it did. `muted` stays because the sidebar row menu, the older
	// clients and the realtime payload all already read it.
	//
	// Never omitempty: absent must read as the default level, which is what a
	// client that predates the field assumes anyway.
	NotificationLevel string `json:"notification_level"`
	// RFC 3339 UTC, with the sub-second fraction kept — see formatSidebarTime
	// for why these two keep a precision the detail endpoints do not need.
	CreatedAt     string  `json:"created_at"`
	LastMessageAt *string `json:"last_message_at"`
	PinnedAt      *string `json:"pinned_at"`
	UnreadCount   *int    `json:"unread_count,omitempty"`
	// UnreadMentionCount is how many of the unread messages mention the viewer
	// (issue #1393), counted from the same point and capped the same way. Absent
	// wherever unread_count is: that answer did not count, which is not zero.
	UnreadMentionCount *int `json:"unread_mention_count,omitempty"`
	// ReadThrough is the point UnreadCount is counted from (issue #1082); null
	// when the viewer has never read here.
	ReadThrough *readThroughJSON `json:"read_through"`
	// UnreadEpoch increments on every manual mark-as-unread (issue #1316).
	UnreadEpoch int64 `json:"unread_epoch"`
	// Same contract as conversationReadStateJSON's first_unread_seq (issue #1221).
	FirstUnreadSeq *int64 `json:"first_unread_seq,string,omitempty"`
	// ExposureContext is opaque: the client sends it back with what was exposed
	// under it (issue #1226). Absent, as it is wherever receipts are not allowed,
	// nothing may be collected. Only the sidebar carries it.
	ExposureContext string `json:"exposure_context,omitempty"`
}

// sidebarDMCounterpartJSON is the identity of the other participant of a 1:1
// DM, as seen by the requesting user. It carries the minimum the UI needs to
// render an avatar: a stable ID (for a deterministic fallback colour), the
// resolved visual name, and an optional avatar URL. E-mail, status, auth source
// and external subject are deliberately absent.
type sidebarDMCounterpartJSON struct {
	UserID      string `json:"user_id"`
	DisplayName string `json:"display_name"`
	AvatarURL   string `json:"avatar_url,omitempty"`
}

// sidebarDMJSON is the JSON shape for a DM conversation in the sidebar response.
// participant_ids and title are intentionally omitted: participant_ids would
// leak member identity metadata, and title is an internal field not consumed
// by the sidebar UI (the computed display name is in Name).
// Counterpart is present only for direct conversations whose other participant
// could be resolved; group conversations never carry one, and Name stays the
// group title for them.
// created_at and last_message_at carry the same meaning, the same nullability
// and the same deliberate minimalism as their sidebarChannelJSON counterparts,
// so one ordering rule serves all three sections.
type sidebarDMJSON struct {
	ID          string                    `json:"id"`
	Type        string                    `json:"type"` // "direct" | "group"
	Name        string                    `json:"name"` // computed display name
	Counterpart *sidebarDMCounterpartJSON `json:"counterpart,omitempty"`
	// AvatarEmoji is a group's emoji identity (issue #1026), omitted when the
	// group is Automático — absence is the mode, so an older client that
	// ignores the field renders exactly what it rendered before.
	AvatarEmoji   string  `json:"avatar_emoji,omitempty"`
	CreatedAt     string  `json:"created_at"`
	LastMessageAt *string `json:"last_message_at"`
	PinnedAt      *string `json:"pinned_at"`
	UnreadCount   int     `json:"unread_count"`
	// Same contract as sidebarChannelJSON's unread_mention_count (issue #1393).
	UnreadMentionCount int `json:"unread_mention_count"`
	// Same contract as sidebarChannelJSON's read_through (issue #1082).
	ReadThrough *readThroughJSON `json:"read_through"`
	// Same contract as sidebarChannelJSON's unread_epoch (issue #1316).
	UnreadEpoch int64 `json:"unread_epoch"`
	// Same contract as conversationReadStateJSON's first_unread_seq (issue #1221).
	FirstUnreadSeq *int64 `json:"first_unread_seq,string,omitempty"`
	// Muted is this viewer's own notification preference (issue #527), and
	// NotificationLevel its other, independent half (issue #136). Same contract
	// and same reasoning as sidebarChannelJSON's pair.
	Muted             bool   `json:"muted"`
	NotificationLevel string `json:"notification_level"`
	// Same contract as sidebarChannelJSON's exposure_context (issue #1226).
	ExposureContext string `json:"exposure_context,omitempty"`
}

// sidebarResponseBody is the top-level JSON data object for the sidebar endpoint.
type sidebarResponseBody struct {
	CurrentUserID string               `json:"current_user_id"`
	Workspace     sidebarWorkspaceJSON `json:"workspace"`
	Channels      []sidebarChannelJSON `json:"channels"`
	DMConvs       []sidebarDMJSON      `json:"dm_conversations"`
	// ConversationNotificationLevelsEnabled publishes the issue #136 rollout
	// gate to the client, in the same payload that already hydrates the sidebar
	// and the notification settings page.
	//
	// It is an affordance and never the control: the write route re-derives the
	// same answer from the same configuration on every call, so a client that
	// ignores or edits this value changes only which error it receives. What it
	// buys is a settings page that offers the binary control while the gate is
	// closed instead of a select whose third option would 503.
	//
	// Never omitempty: a client that predates the field reads a missing value as
	// "off", which is the compatible behaviour rather than an offer the server
	// would refuse.
	ConversationNotificationLevelsEnabled bool `json:"conversation_notification_levels_enabled"`
	// PreciseReadCursor says this server implements the read cursor of issue
	// #1082: POST …/read with read_cursor "message" advances to that message and
	// no further, and every row carries read_through.
	// A client only reads progressively when it sees this; against a server
	// without it — one an open tab may meet during a rollback — it keeps the
	// behaviour that server understands. Never omitempty: absent means "no".
	PreciseReadCursor bool `json:"precise_read_cursor"`
	// MarkUnread says this server implements POST .../unread and unread_epoch
	// ordering (issue #1316). Never omitempty: absent means "no".
	MarkUnread bool `json:"mark_unread"`
	// MessageSeqUnread says unread, read_through and the message listing are in
	// message_seq order (issue #1221), and POST …/read accepts read_order. Never
	// omitempty: absent means "no".
	MessageSeqUnread bool `json:"message_seq_unread"`
	// Deprecated: retained for compatibility with older clients. Active
	// workspace members can create channels (BUG #393), so a 200 here already
	// implies true. Never omitempty — a client that predates the change reads a
	// missing field as "no" and would hide an action the server allows. The
	// current UI ignores it; POST /api/chat/channels remains authoritative.
	CanCreateChannel bool `json:"can_create_channel"`
}

// SidebarHandler handles GET /api/chat/sidebar.
type SidebarHandler struct {
	svc                       sidebarProvider
	maxMessageAttachments     int
	maxMessageAttachmentBytes int64
	exposures                 *ExposureHandler
}

// NewSidebarHandler returns a SidebarHandler backed by svc. When svc is nil,
// all requests return 503 (service not yet wired).
func NewSidebarHandler(svc sidebarProvider) *SidebarHandler {
	return &SidebarHandler{
		svc:                       svc,
		maxMessageAttachments:     domain.MaxMessageAttachments,
		maxMessageAttachmentBytes: domain.DefaultMaxMessageAttachmentBytes,
	}
}

func (h *SidebarHandler) WithMessageAttachmentLimits(count int, bytes int64) *SidebarHandler {
	if count > 0 && count <= domain.MaxMessageAttachments {
		h.maxMessageAttachments = count
	}
	if bytes > 0 {
		h.maxMessageAttachmentBytes = bytes
	}
	return h
}

// WithExposures opens POST …/exposures (issue #1364), the write the sidebar's
// exposure_context is for.
func (h *SidebarHandler) WithExposures(exposures *ExposureHandler) *SidebarHandler {
	h.exposures = exposures
	return h
}

func (h *SidebarHandler) exposureHandler() *ExposureHandler {
	if h == nil {
		return nil
	}
	return h.exposures
}

// conversationNotificationLevelsEnabled asks the service for the rollout gate,
// and answers false for a service that cannot be asked.
//
// False for an unwired or older service is the compatible direction: it offers
// the binary control, which every build of this product has always supported.
func (h *SidebarHandler) conversationNotificationLevelsEnabled() bool {
	capabilities, ok := h.svc.(sidebarCapabilityProvider)
	return ok && capabilities.ConversationNotificationLevelsEnabled()
}

func (h *SidebarHandler) messageSeqUnread() bool {
	order, ok := h.svc.(sidebarMessageOrderProvider)
	return ok && order.MessageSeqUnread()
}

// Ready reports whether the handler is wired to a real sidebar service.
// Used by the readiness probe; a nil service means every request returns 503.
func (h *SidebarHandler) Ready() bool {
	return h != nil && h.svc != nil
}

func (h *SidebarHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if h.svc == nil {
		httputil.WriteError(w, http.StatusServiceUnavailable, "service_unavailable", "sidebar not available")
		return
	}

	userID := GetContextUserID(r)
	if userID == "" {
		httputil.WriteError(w, http.StatusUnauthorized, httputil.ErrCodeUnauthorized, "unauthorized")
		return
	}

	data, err := h.svc.GetSidebar(r.Context(), userID)
	if err != nil {
		switch {
		case errors.Is(err, domain.ErrForbidden):
			httputil.WriteError(w, http.StatusForbidden, httputil.ErrCodeForbidden, "forbidden")
		case errors.Is(err, domain.ErrNotFound):
			httputil.WriteError(w, http.StatusNotFound, httputil.ErrCodeNotFound, "workspace not found")
		default:
			httputil.WriteError(w, http.StatusInternalServerError, "internal_error", "internal error")
		}
		return
	}

	body := sidebarResponseBody{
		CurrentUserID: userID,
		Workspace: sidebarWorkspaceJSON{
			ID:                        data.Workspace.ID,
			Name:                      data.Workspace.Name,
			Slug:                      data.Workspace.Slug,
			MaxUploadBytes:            domain.EffectiveMaxUploadBytes(data.Workspace.MaxUploadBytes),
			MaxMessageAttachments:     h.maxMessageAttachments,
			MaxMessageAttachmentBytes: h.maxMessageAttachmentBytes,
		},
		Channels:                              mapChannels(data.Channels),
		DMConvs:                               mapDMs(data.DMs),
		CanCreateChannel:                      data.CanCreateChannel,
		ConversationNotificationLevelsEnabled: h.conversationNotificationLevelsEnabled(),
		PreciseReadCursor:                     true,
		MarkUnread:                            true,
		MessageSeqUnread:                      h.messageSeqUnread(),
	}
	// Ensure arrays are never null in JSON output.
	if body.Channels == nil {
		body.Channels = []sidebarChannelJSON{}
	}
	if body.DMConvs == nil {
		body.DMConvs = []sidebarDMJSON{}
	}
	h.addExposureContexts(r, data.Workspace.ID, userID, &body)

	httputil.WriteJSON(w, http.StatusOK, body)
}

// addExposureContexts fills the rows receipts are collected in, if any. When that
// cannot be known there are none, so nothing is collected, and the sidebar is
// served as ever: receipts never cost anybody their conversations (#1364, E7).
func (h *SidebarHandler) addExposureContexts(r *http.Request, workspaceID, userID string, body *sidebarResponseBody) {
	provider, ok := h.svc.(sidebarExposureProvider)
	if !ok {
		return
	}
	contexts, err := provider.ExposureContexts(r.Context(), workspaceID, userID, GetContextSessionID(r))
	if err != nil {
		slog.ErrorContext(r.Context(), "exposure contexts unavailable; the sidebar goes without", slog.Any("error", err))
		return
	}
	for i := range body.Channels {
		body.Channels[i].ExposureContext = contexts[service.ReadTargetChannel+"\x00"+body.Channels[i].ID]
	}
	for i := range body.DMConvs {
		body.DMConvs[i].ExposureContext = contexts[service.ReadTargetDM+"\x00"+body.DMConvs[i].ID]
	}
}

func mapChannels(channels []service.SidebarChannel) []sidebarChannelJSON {
	out := make([]sidebarChannelJSON, 0, len(channels))
	for _, sidebarChannel := range channels {
		ch := sidebarChannel.Channel
		unreadCount, unreadMentions := sidebarChannel.UnreadCount, sidebarChannel.UnreadMentionCount
		out = append(out, sidebarChannelJSON{
			ID:                 ch.ID,
			Slug:               ch.Slug,
			DisplayName:        ch.DisplayName,
			Type:               string(ch.Type),
			IsGeneral:          ch.IsGeneral,
			CanWrite:           sidebarChannel.CanWrite,
			CanRename:          sidebarChannel.CanRename,
			CreatedAt:          formatSidebarTime(ch.CreatedAt),
			LastMessageAt:      formatSidebarTimePtr(sidebarChannel.LastMessageAt),
			PinnedAt:           formatSidebarTimePtr(sidebarChannel.PinnedAt),
			UnreadCount:        &unreadCount,
			UnreadMentionCount: &unreadMentions,
			ReadThrough:        mapReadThrough(sidebarChannel.ReadThrough),
			UnreadEpoch:        sidebarChannel.UnreadEpoch,
			FirstUnreadSeq:     sidebarChannel.FirstUnreadSeq,
			Muted:              sidebarChannel.Muted,
			NotificationLevel:  sidebarChannel.NotificationLevel,
		})
	}
	return out
}

// mapDMs converts domain DMs to JSON, computing a display name for each.
func mapDMs(dms []domain.DMConversationWithParticipantIDs) []sidebarDMJSON {
	out := make([]sidebarDMJSON, 0, len(dms))
	for _, dm := range dms {
		name := computeDMName(dm.Type, dm.Title, dm.CounterpartDisplayName)
		out = append(out, sidebarDMJSON{
			ID:                 dm.ID,
			Type:               string(dm.Type),
			Name:               name,
			Counterpart:        mapDMCounterpart(dm, name),
			AvatarEmoji:        dm.AvatarEmoji,
			CreatedAt:          formatSidebarTime(dm.CreatedAt),
			LastMessageAt:      formatSidebarTimePtr(dm.LastMessageAt),
			PinnedAt:           formatSidebarTimePtr(dm.PinnedAt),
			UnreadCount:        dm.UnreadCount,
			UnreadMentionCount: dm.UnreadMentionCount,
			ReadThrough:        mapReadThrough(dm.ReadThrough),
			UnreadEpoch:        dm.UnreadEpoch,
			FirstUnreadSeq:     dm.FirstUnreadSeq,
			Muted:              dm.Muted,
			NotificationLevel:  dm.NotificationLevel,
		})
	}
	return out
}

func (h *SidebarHandler) PinChannel(w http.ResponseWriter, r *http.Request) {
	h.pinConversation(w, r, service.PinTargetChannel, r.PathValue("channelID"), "channel_id", true)
}

func (h *SidebarHandler) UnpinChannel(w http.ResponseWriter, r *http.Request) {
	h.pinConversation(w, r, service.PinTargetChannel, r.PathValue("channelID"), "channel_id", false)
}

func (h *SidebarHandler) PinDM(w http.ResponseWriter, r *http.Request) {
	h.pinConversation(w, r, service.PinTargetDM, r.PathValue("conversationID"), "conversation_id", true)
}

func (h *SidebarHandler) UnpinDM(w http.ResponseWriter, r *http.Request) {
	h.pinConversation(w, r, service.PinTargetDM, r.PathValue("conversationID"), "conversation_id", false)
}

func (h *SidebarHandler) MuteChannel(w http.ResponseWriter, r *http.Request) {
	h.muteConversation(w, r, service.ReadTargetChannel, r.PathValue("channelID"), "channel_id", true)
}

func (h *SidebarHandler) UnmuteChannel(w http.ResponseWriter, r *http.Request) {
	h.muteConversation(w, r, service.ReadTargetChannel, r.PathValue("channelID"), "channel_id", false)
}

func (h *SidebarHandler) MuteDM(w http.ResponseWriter, r *http.Request) {
	h.muteConversation(w, r, service.ReadTargetDM, r.PathValue("conversationID"), "conversation_id", true)
}

func (h *SidebarHandler) UnmuteDM(w http.ResponseWriter, r *http.Request) {
	h.muteConversation(w, r, service.ReadTargetDM, r.PathValue("conversationID"), "conversation_id", false)
}

// muteConversation is the same shape pinConversation has, and for the same
// reasons: the target is a path segment validated as a UUID, the actor is the
// authenticated principal, the workspace is resolved server-side, and there is
// no body at all — so nothing a client sends can name a user, a workspace or a
// role. The general-channel refusal lives below, in SQL.
func (h *SidebarHandler) muteConversation(w http.ResponseWriter, r *http.Request, targetType, targetID, targetParam string, muted bool) {
	mutes, ok := h.svc.(sidebarMuteProvider)
	if h.svc == nil || !ok {
		httputil.WriteError(w, http.StatusServiceUnavailable, "service_unavailable", "sidebar not available")
		return
	}
	if !validateTargetID(w, targetID, targetParam) {
		return
	}
	userID := GetContextUserID(r)
	if userID == "" {
		httputil.WriteError(w, http.StatusUnauthorized, httputil.ErrCodeUnauthorized, "unauthorized")
		return
	}
	var err error
	if muted {
		err = mutes.MuteConversation(r.Context(), userID, targetType, targetID)
	} else {
		err = mutes.UnmuteConversation(r.Context(), userID, targetType, targetID)
	}
	if err != nil {
		mapServiceError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// setNotificationPreferenceRequest is the whole body of the canonical write.
//
// One field, and nothing that could name an actor, a workspace or another user:
// the principal is the session and the workspace is resolved server-side, so
// there is no value here a client could use to aim the write at somebody else.
type setNotificationPreferenceRequest struct {
	Mode string `json:"mode"`
}

func (h *SidebarHandler) SetChannelNotificationPreference(w http.ResponseWriter, r *http.Request) {
	h.setNotificationPreference(w, r, service.ReadTargetChannel, r.PathValue("channelID"), "channel_id")
}

func (h *SidebarHandler) SetDMNotificationPreference(w http.ResponseWriter, r *http.Request) {
	h.setNotificationPreference(w, r, service.ReadTargetDM, r.PathValue("conversationID"), "conversation_id")
}

// setNotificationPreference applies one of the three public modes to one
// conversation (issue #136).
//
// The same shape muteConversation has — target from the path, actor from the
// session, workspace resolved server-side — plus a strictly decoded one-field
// body. decodeStrictJSON refuses an unknown field, and the closed set of modes
// is checked by the service before anything is written, so an invalid or
// creative payload is a 400 and never a partial write.
//
// A target the caller may not configure answers exactly as a target that does
// not exist: the store returns the same non-enumerating refusal for "no such
// conversation", "you cannot see it" and "that is the general channel, which
// cannot be silenced".
func (h *SidebarHandler) setNotificationPreference(
	w http.ResponseWriter, r *http.Request, targetType, targetID, targetParam string,
) {
	prefs, ok := h.svc.(sidebarNotificationPrefProvider)
	if h.svc == nil || !ok {
		httputil.WriteError(w, http.StatusServiceUnavailable, "service_unavailable", "sidebar not available")
		return
	}
	if !validateTargetID(w, targetID, targetParam) {
		return
	}
	userID := GetContextUserID(r)
	if userID == "" {
		httputil.WriteError(w, http.StatusUnauthorized, httputil.ErrCodeUnauthorized, "unauthorized")
		return
	}
	var body setNotificationPreferenceRequest
	if !decodeStrictJSON(w, r, &body) {
		return
	}
	if !service.ValidNotificationMode(body.Mode) {
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "mode must be one of all, mentions_replies, muted")
		return
	}
	if err := prefs.SetConversationNotificationPreference(
		r.Context(), userID, targetType, targetID, body.Mode,
	); err != nil {
		mapServiceError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// readCursorMessage declares that last_read_message_id is a precise read
// cursor (issue #1082). Its job is to be refused: a server that predates the
// cursor decodes this body strictly, so it answers 400 and writes nothing,
// instead of reading the request as "everything is read until now" — which
// would consume messages the reader never saw.
const readCursorMessage = "message"

// readOrderSequence declares that the reader's timeline is in message_seq order
// (issue #1221). Without it a position is one of the (created_at, id) order —
// an older client, or a position saved before the change — and the server marks
// read only what that order also puts at or before it.
const readOrderSequence = "message_seq"

// markReadBody is the optional body of POST …/read. A nil field was absent.
type markReadBody struct {
	messageID, cursor, order *string
	unreadEpoch              *int64
}

type markConversationUnreadRequest struct {
	MessageID string `json:"message_id"`
}

func (h *SidebarHandler) MarkChannelRead(w http.ResponseWriter, r *http.Request) {
	h.markConversationRead(w, r, service.ReadTargetChannel, r.PathValue("channelID"), "channel_id")
}

func (h *SidebarHandler) MarkDMRead(w http.ResponseWriter, r *http.Request) {
	h.markConversationRead(w, r, service.ReadTargetDM, r.PathValue("conversationID"), "conversation_id")
}

func (h *SidebarHandler) MarkChannelUnread(w http.ResponseWriter, r *http.Request) {
	h.markConversationUnread(w, r, service.ReadTargetChannel, r.PathValue("channelID"), "channel_id")
}

func (h *SidebarHandler) MarkDMUnread(w http.ResponseWriter, r *http.Request) {
	h.markConversationUnread(w, r, service.ReadTargetDM, r.PathValue("conversationID"), "conversation_id")
}

func (h *SidebarHandler) markConversationRead(w http.ResponseWriter, r *http.Request, targetType, targetID, targetParam string) {
	reads, ok := h.svc.(sidebarReadProvider)
	if h.svc == nil || !ok {
		httputil.WriteError(w, http.StatusServiceUnavailable, "service_unavailable", "sidebar not available")
		return
	}
	if !validateTargetID(w, targetID, targetParam) {
		return
	}
	userID := GetContextUserID(r)
	if userID == "" {
		httputil.WriteError(w, http.StatusUnauthorized, httputil.ErrCodeUnauthorized, "unauthorized")
		return
	}
	body, ok := decodeMarkReadRequest(w, r)
	if !ok {
		return
	}
	state, err := reads.MarkConversationRead(r.Context(), userID, targetType, targetID, body.messageID, body.unreadEpoch, body.order != nil)
	if err != nil {
		mapServiceError(w, err)
		return
	}
	httputil.WriteJSON(w, http.StatusOK, markReadResponseJSON{
		conversationReadStateJSON: mapConversationReadState(state),
		ReadSeq:                   state.ReadSeq,
		ReadSeqAdvancedAt:         formatSidebarTimePtr(state.ReadSeqAdvancedAt),
	})
}

func (h *SidebarHandler) markConversationUnread(w http.ResponseWriter, r *http.Request, targetType, targetID, targetParam string) {
	unreads, ok := h.svc.(sidebarUnreadProvider)
	if h.svc == nil || !ok {
		httputil.WriteError(w, http.StatusServiceUnavailable, "service_unavailable", "sidebar not available")
		return
	}
	if !validateTargetID(w, targetID, targetParam) {
		return
	}
	userID := GetContextUserID(r)
	if userID == "" {
		httputil.WriteError(w, http.StatusUnauthorized, httputil.ErrCodeUnauthorized, "unauthorized")
		return
	}
	var body markConversationUnreadRequest
	if !decodeStrictJSON(w, r, &body) {
		return
	}
	if !validateTargetID(w, body.MessageID, "message_id") {
		return
	}
	state, err := unreads.MarkConversationUnread(r.Context(), userID, targetType, targetID, body.MessageID)
	if err != nil {
		mapServiceError(w, err)
		return
	}
	httputil.WriteJSON(w, http.StatusOK, mapConversationReadState(state))
}

// decodeMarkReadRequest reads the optional body of POST …/read: the message
// read through (nil for "the whole conversation") and the unread_epoch guard.
// It writes the 400 itself and reports false for a body the endpoint refuses.
func decodeMarkReadRequest(w http.ResponseWriter, r *http.Request) (markReadBody, bool) {
	if r.Body == nil {
		return markReadBody{}, true
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "invalid request body")
		return markReadBody{}, false
	}
	if len(raw) == 0 {
		return markReadBody{}, true
	}
	body, ok := decodeMarkReadFields(raw)
	if !ok {
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "invalid request body")
		return markReadBody{}, false
	}
	return body, validateMarkReadBody(w, body)
}

func validateMarkReadBody(w http.ResponseWriter, body markReadBody) bool {
	if body.messageID != nil && !validateTargetID(w, *body.messageID, "last_read_message_id") {
		return false
	}
	if !validateReadCursor(w, body.cursor, body.messageID) {
		return false
	}
	if body.order != nil && *body.order != readOrderSequence {
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "read_order must be \"message_seq\"")
		return false
	}
	if body.unreadEpoch != nil && *body.unreadEpoch < 0 {
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "unread_epoch must be non-negative")
		return false
	}
	return true
}

// validateReadCursor accepts an absent marker, or the one value this server
// implements together with the position it describes.
func validateReadCursor(w http.ResponseWriter, cursor, messageID *string) bool {
	switch {
	case cursor == nil:
		return true
	case *cursor != readCursorMessage:
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "read_cursor must be \"message\"")
	case messageID == nil:
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "read_cursor requires last_read_message_id")
	default:
		return true
	}
	return false
}

// decodeMarkReadFields refuses what decodeExactFields does, so an ambiguous
// position cannot become a mark-all, nor an ambiguous epoch an unguarded read.
func decodeMarkReadFields(raw []byte) (markReadBody, bool) {
	var body markReadBody
	ok := decodeExactFields(raw, map[string]any{
		"last_read_message_id": &body.messageID,
		"read_cursor":          &body.cursor,
		"read_order":           &body.order,
		"unread_epoch":         &body.unreadEpoch,
	})
	return body, ok
}

// decodeExactFields reads one JSON object into fields, consuming the map. A
// struct decoder accepts duplicate keys, case variants and null values; this
// refuses them, unknown fields and anything after the object.
func decodeExactFields(raw []byte, fields map[string]any) bool {
	if !json.Valid(raw) {
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	opening, err := dec.Token()
	if err != nil || opening != json.Delim('{') {
		return false
	}
	for dec.More() {
		token, err := dec.Token()
		key, _ := token.(string)
		field, known := fields[key]
		if err != nil || !known {
			return false
		}
		delete(fields, key) // a repeated field is as unknown as any other
		var value json.RawMessage
		if dec.Decode(&value) != nil || string(value) == "null" || json.Unmarshal(value, field) != nil {
			return false
		}
	}
	return true
}

func (h *SidebarHandler) pinConversation(w http.ResponseWriter, r *http.Request, targetType, targetID, targetParam string, pinned bool) {
	pins, ok := h.svc.(sidebarPinProvider)
	if h.svc == nil || !ok {
		httputil.WriteError(w, http.StatusServiceUnavailable, "service_unavailable", "sidebar not available")
		return
	}
	if !validateTargetID(w, targetID, targetParam) {
		return
	}
	userID := GetContextUserID(r)
	if userID == "" {
		httputil.WriteError(w, http.StatusUnauthorized, httputil.ErrCodeUnauthorized, "unauthorized")
		return
	}
	var err error
	if pinned {
		err = pins.PinConversation(r.Context(), userID, targetType, targetID)
	} else {
		err = pins.UnpinConversation(r.Context(), userID, targetType, targetID)
	}
	if err != nil {
		mapServiceError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// formatSidebarTime renders an instant as RFC 3339 in UTC, so a client parses
// one shape whatever the server's zone is, and keeps whatever sub-second
// precision the value carries.
//
// The fraction is not cosmetic here, which is why this is RFC3339Nano and not
// RFC3339 like the detail endpoints. chat.messages.created_at is a TIMESTAMPTZ
// and holds microseconds; the query picks the newest message by
// (created_at, id), so two conversations written in the same second are
// genuinely ordered. Truncating to whole seconds would publish them as the same
// instant and hand the decision to the name/id tie-breakers — a different order
// from the one the database actually has, and one that could disagree with what
// the WebSocket event (which never truncated) already showed.
//
// RFC3339Nano drops trailing zeros, so ".900000000" is emitted as ".9" and a
// whole second carries no fraction at all. Those are the same instant written
// three ways, and the client compares instants rather than strings.
func formatSidebarTime(value time.Time) string {
	return value.UTC().Format(time.RFC3339Nano)
}

// formatSidebarTimePtr keeps "there is no such instant" distinguishable from
// "the instant is the zero time": nil stays nil and serialises as JSON null,
// rather than becoming year 1 — a value that would sort as very old activity
// instead of as no activity at all.
func formatSidebarTimePtr(value *time.Time) *string {
	if value == nil {
		return nil
	}
	formatted := formatSidebarTime(*value)
	return &formatted
}

// mapDMCounterpart exposes the other participant of a direct conversation.
// It returns nil for group conversations and for direct ones whose counterpart
// could not be resolved, so the client never has to distinguish a missing
// counterpart from a fabricated one. DisplayName reuses the already computed
// conversation name, keeping the structured field and `name` in agreement even
// when the server had to fall back to the generic label.
func mapDMCounterpart(dm domain.DMConversationWithParticipantIDs, name string) *sidebarDMCounterpartJSON {
	if dm.Type != domain.DMConversationTypeDirect || dm.CounterpartUserID == "" {
		return nil
	}
	return &sidebarDMCounterpartJSON{
		UserID:      dm.CounterpartUserID,
		DisplayName: name,
		AvatarURL:   dm.CounterpartAvatarURL,
	}
}

// computeDMName derives a sidebar display name for a DM conversation.
// Group DMs use their title (or "Grupo DM" if untitled).
// Direct DMs show the other participant, already resolved by the storage layer
// for the requesting user, so the same conversation reads as B for A and as A
// for B. The generic placeholder is a last resort for conversations whose
// counterpart cannot be resolved at all.
func computeDMName(dmType domain.DMConversationType, title, counterpartDisplayName string) string {
	if dmType == domain.DMConversationTypeGroup {
		if title != "" {
			return title
		}
		return "Grupo DM"
	}
	if name := strings.TrimSpace(counterpartDisplayName); name != "" {
		return name
	}
	// Direct conversations are created with a NULL title; a non-empty one only
	// occurs in legacy or hand-written rows, where it still beats the placeholder.
	if title != "" {
		return title
	}
	return "Mensagem Direta"
}
