package httpapi

const (
	RouteMeetingParticipants    = "/api/chat/meetings/{meetingID}/participants"
	RouteMeetingParticipant     = "/api/chat/meetings/{meetingID}/participants/{userID}"
	RouteMeetingParticipantsAll = "/api/chat/meetings/{meetingID}/participants/invite-all"
	RouteMeetingCandidates      = "/api/chat/meeting-candidates/{kind}/{conversationID}"
	RouteMeetings               = "/api/chat/meetings"
	RouteMeeting                = "/api/chat/meetings/{meetingID}"
	RouteMeetingCancel          = "/api/chat/meetings/{meetingID}/cancel"
	RouteMeetingRSVP            = "/api/chat/meetings/{meetingID}/rsvp"
	RouteHealthz                = "/healthz"
	RouteReadyz                 = "/readyz"
	RouteVersion                = "/version"
	RouteSidebar                = "/api/chat/sidebar"
	RouteChannelSidebarPin      = "/api/chat/channels/{channelID}/sidebar-pin"
	RouteDMSidebarPin           = "/api/chat/dm/{conversationID}/sidebar-pin"
	RouteChannelRead            = "/api/chat/channels/{channelID}/read"
	RouteDMRead                 = "/api/chat/dm/{conversationID}/read"
	RouteChannelUnread          = "/api/chat/channels/{channelID}/unread"
	RouteDMUnread               = "/api/chat/dm/{conversationID}/unread"
	RouteChannelExposures       = "/api/chat/channels/{channelID}/exposures"
	RouteDMExposures            = "/api/chat/dm/{conversationID}/exposures"
	// Issue #527 mute. A per-user preference like the sidebar pin above, so it
	// has the same shape: POST to silence, DELETE to restore, no body at all, and
	// the workspace resolved from the session. The general channel is refused in
	// SQL, not by omitting the route.
	RouteChannelMute = "/api/chat/channels/{channelID}/mute"
	RouteDMMute      = "/api/chat/dm/{conversationID}/mute"
	// Issue #136 notification preference: the canonical surface for the whole
	// per-conversation preference, where /mute above is the sidebar's shortcut
	// for one dimension of it.
	//
	// PUT and not POST, because the request states the complete desired state of
	// one named sub-resource rather than appending anything: sending the same
	// body twice is the same preference, which is what the settings page needs
	// when a user clicks around a select. The same prefixes and the same absence
	// of a workspace segment as every other chat route — the workspace and the
	// actor come from the session.
	RouteChannelNotificationPreference = "/api/chat/channels/{channelID}/notification-preference"
	RouteDMNotificationPreference      = "/api/chat/dm/{conversationID}/notification-preference"
	// Issue #527 self-leave. DELETE on the actor's own membership, and the path
	// names no user precisely because it cannot affect anyone else's: the actor
	// is the session. The administrative removal of *another* member keeps its
	// own surface under /members.
	RouteChannelMembership = "/api/chat/channels/{channelID}/membership"
	RouteDMMembership      = "/api/chat/dm/{conversationID}/membership"
	// Issue #685 admin removal, the group counterpart of RouteChannelMember:
	// distinct from RouteDMMembership above because that one always acts on the
	// caller, while this one names the target in the path and requires
	// creatorship.
	RouteDMParticipant = "/api/chat/dm/{conversationID}/participants/{userID}"
	// Issue #1026 group identity: PUT sets the emoji, DELETE returns the group
	// to Automático. Groups only, with the rename's authority.
	RouteDMAvatar = "/api/chat/dm/{conversationID}/avatar"
	// Issue #527 group rename. Under the DM prefix because a group is a
	// chat.dm_conversations row; served only for PATCH, and only for a group —
	// a 1:1 conversation matches nothing in the statement behind it.
	RouteDMConversation       = "/api/chat/dm/{conversationID}"
	RouteDMCandidates         = "/api/chat/dm-candidates"
	RouteDMConversations      = "/api/chat/dms"
	RouteDMGroupConversations = "/api/chat/dms/group"
	RouteChannels             = "/api/chat/channels"
	// RouteChannel is the single channel a manager may edit (issue #527). Served
	// only for PATCH, and only for the display name — the same prefix as the
	// literal /details and /members below, with no workspace segment for the same
	// reason none of them has one.
	RouteChannel = "/api/chat/channels/{channelID}"
	// RF-17 channel categories. No workspace segment: the workspace is resolved
	// server-side from the authenticated session, exactly like every other chat
	// route, so there is no path for a client to aim at another workspace.
	// The literal /order sits under the same prefix as {categoryID} but is only
	// served for PUT, which {categoryID} never is.
	RouteChannelCategories      = "/api/chat/channel-categories"
	RouteChannelCategoriesOrder = "/api/chat/channel-categories/order"
	RouteChannelCategory        = "/api/chat/channel-categories/{categoryID}"
	// RF/issue #435 channel-details panel. Read-only projection of one channel
	// the caller can already see; no workspace segment, for the same reason the
	// category routes have none.
	RouteChannelDetails = "/api/chat/channels/{channelID}/details"
	// Issue #398 add-members. Both routes sit under the aggregate they mutate —
	// a channel's members under /channels, a group's under the DM prefix — because
	// a group is a chat.dm_conversations row and not a channel. Neither carries a
	// workspace segment, for the same reason none of the others does.
	// Served for POST (add) and, since issue #469, GET — the administrable
	// roster of the same collection. The GET is not a second contract for
	// /details' online preview: that one is presence-filtered and answers every
	// reader, this one is membership and answers only a caller who may change
	// it.
	RouteChannelMembers = "/api/chat/channels/{channelID}/members"
	// Issue #685 admin removal, distinct from the self-leave DELETE above: this
	// one names the target in the path and requires management authority, while
	// RouteChannelMembership always acts on the caller.
	RouteChannelMember = "/api/chat/channels/{channelID}/members/{userID}"
	// Issue #398 contextual candidate search. Scoped to the target conversation
	// because "who can still be added" depends on who is already in it, and the
	// panel's capped preview is not a membership list. Same prefix convention as
	// /details and /members; the workspace is resolved from the session.
	RouteChannelMemberCandidates = "/api/chat/channels/{channelID}/member-candidates"
	RouteDMMemberCandidates      = "/api/chat/dm/{conversationID}/member-candidates"
	// Issue #612 call-participant identity resolution. POST because the body
	// carries a batch of LiveKit participant-identity UUIDs — same reasoning
	// as RouteMessageLinkSafetyStatus being POST despite being a read.
	RouteChannelCallParticipants  = "/api/chat/channels/{channelID}/call-participants"
	RouteDMCallParticipants       = "/api/chat/dm/{conversationID}/call-participants"
	RouteDMMembers                = "/api/chat/dm/{conversationID}/members"
	RouteChannelMessages          = "/api/chat/channels/{channelID}/messages"
	RouteChannelMessageForward    = "/api/chat/channels/{channelID}/messages/forward"
	RouteChannelMessage           = "/api/chat/channels/{channelID}/messages/{messageID}"
	RouteChannelReferences        = "/api/chat/channels/{channelID}/message-references"
	RouteChannelSecuritySnapshots = "/api/chat/channels/{channelID}/message-security-snapshots"
	RouteChannelMentions          = "/api/chat/channels/{channelID}/mentions"
	RouteDMMentions               = "/api/chat/dm/{conversationID}/mentions"
	RouteDMMessages               = "/api/chat/dm/{conversationID}/messages"
	// Issue #1367: the author's scheduled messages.
	RouteChannelScheduledMessages = "/api/chat/channels/{channelID}/scheduled-messages"
	RouteDMScheduledMessages      = "/api/chat/dm/{conversationID}/scheduled-messages"
	RouteScheduledMessage         = "/api/chat/scheduled-messages/{scheduledID}"
	RouteScheduledMessageSend     = "/api/chat/scheduled-messages/{scheduledID}/send"
	RouteDMMessage                = "/api/chat/dm/{conversationID}/messages/{messageID}"
	RouteDMReferences             = "/api/chat/dm/{conversationID}/message-references"
	RouteDMSecuritySnapshots      = "/api/chat/dm/{conversationID}/message-security-snapshots"
	// Issue #441/#398 group-details panel. It lives under the DM prefix because a
	// group *is* a chat.dm_conversations row (type='group'); a /channels/ route
	// would name the wrong aggregate, and a separate /groups/ prefix would
	// invent a resource the domain does not have.
	RouteDMDetails = "/api/chat/dm/{conversationID}/details"
	// Issue #443 profile panel for a 1:1 DM. A separate route from /details on
	// purpose: what a direct conversation shows is one person's profile, not the
	// conversation's own metadata, and the two payloads share no field beyond
	// the conversation ID. Folding both into /details would make every group
	// field optional and invite a client to read `participants` out of a direct
	// conversation. There is no user ID in the path — the counterpart is
	// resolved server-side from the caller's membership.
	RouteDMProfile             = "/api/chat/dm/{conversationID}/profile"
	RouteAllowedReactionEmojis = "/api/chat/reactions/allowed-emojis"
	RouteMessageFavorite       = "/api/chat/messages/{messageID}/favorite"
	RouteFavorites             = "/api/chat/favorites"
	RouteChannelMessagePin     = "/api/chat/channels/{channelID}/messages/{messageID}/pin"
	RouteChannelPins           = "/api/chat/channels/{channelID}/pins"
	RouteDMMessagePin          = "/api/chat/dm/{conversationID}/messages/{messageID}/pin"
	RouteDMPins                = "/api/chat/dm/{conversationID}/pins"
	RouteMessage               = "/api/chat/messages/{messageID}"
	// RF-21 reconnect reconciliation. A literal segment under the same prefix as
	// {messageID}: Go's mux prefers the literal, and the two are served for
	// different methods anyway. No target segment, because a client reconnecting
	// asks about its own messages and the server already knows whose they are.
	RouteMessageLinkSafetyStatus = "/api/chat/messages/link-safety-status"
	// RF-21 "Verificar novamente" (issue #135). Message-scoped on purpose: the
	// only thing a client may name is a message it can already read, and the URLs
	// are derived from that message server-side. There is deliberately no
	// URL-scoped variant — one would let anyone use this deployment's Cloudflare
	// credentials to look up arbitrary URLs.
	RouteMessageLinkSafetyReconcile = "/api/chat/messages/{messageID}/link-safety/reconcile"
	RouteMessageEditHistory         = "/api/chat/messages/{messageID}/history"
	// RouteLinkPreviewImage serves a derived link-preview thumbnail (issue
	// #807). The id names a preview row, workspace-scoped and re-authorised
	// per request; nothing in the path is a remote URL.
	RouteLinkPreviewImage = "/api/chat/link-previews/{previewID}/image"
	// Issue #824 recipient acknowledgement. Message-scoped and target-free, for
	// the same reason RouteMessageFavorite is: the message is the aggregate, and
	// the conversation it lives in is something the server resolves from it
	// rather than something a client restates and could restate wrongly.
	//
	// There is deliberately no user segment. POST always acts on the caller —
	// naming a recipient in the path would invite the belief that some other
	// value belongs there — and GET answers with what the caller is authorised
	// to see rather than with whoever they ask about.
	RouteMessageAcknowledgement = "/api/chat/messages/{messageID}/acknowledgement"
	// Issue #824 page load. A literal segment under the same prefix as
	// {messageID}, on the same terms as RouteMessageLinkSafetyStatus above: Go's
	// mux prefers the literal, and the two are served for different methods
	// anyway. POST because the request carries a batch of ids, though it is a
	// read — and it answers with summaries only, never the per-recipient detail,
	// which stays on the message-scoped route.
	RouteMessageAcknowledgements = "/api/chat/messages/acknowledgements"
	// Issue #825 persistent notifications. Message-scoped and target-free on the
	// same terms as the acknowledgement route above, and with no user segment
	// for a stronger version of the same reason: the only person who may act
	// here is the message's own sender, and the server knows who that is — a
	// path segment naming an actor would invite the belief that some other value
	// belongs there.
	//
	// DELETE, because the request withdraws a policy and carries no body at all.
	// There is no POST counterpart: reminders are started by sending the
	// message, never by a second call, so there is no endpoint through which an
	// already-sent message can be made to start paging people.
	RouteMessagePersistentNotifications = "/api/chat/messages/{messageID}/persistent-notifications"
	RouteWorkspaceSettings              = "/api/v1/workspaces/{workspaceID}/settings"
	// RF-19 anti-spam policy (issue #419). It lives under /api/chat because that
	// is the only prefix the gateways forward to chat-service (Traefik local and
	// every k8s overlay route /api/chat, /api/auth, /api/admin, …, never
	// /api/v1), so the sibling settings route above is unreachable from a
	// browser. Unlike the other /api/chat routes this one names its workspace:
	// the handler never trusts that ID, it checks the caller administers exactly
	// that workspace and the UPDATE re-checks it atomically.
	RouteWorkspaceAntiSpam = "/api/chat/workspaces/{workspaceID}/anti-spam"
	// RF-32 attachment size policy (issue #458). Same placement and same
	// reasoning as the anti-spam route above: the value is a chat-domain
	// workspace setting, gated by workspace RBAC, and file-service reads it from
	// the same database rather than from a client.
	RouteWorkspaceUploadLimit = "/api/chat/workspaces/{workspaceID}/upload-limit"
	RouteChannelWebhooks      = "/api/chat/channels/{channelID}/webhooks"
	RouteChannelWebhook       = "/api/chat/channels/{channelID}/webhooks/{webhookID}"
	RouteChannelWebhookRotate = "/api/chat/channels/{channelID}/webhooks/{webhookID}/rotate-secret"
	RouteChannelWebhookTest   = "/api/chat/channels/{channelID}/webhooks/{webhookID}/test"
	RouteDMWebhooks           = "/api/chat/dm/{conversationID}/webhooks"
	RouteDMWebhook            = "/api/chat/dm/{conversationID}/webhooks/{webhookID}"
	RouteDMWebhookRotate      = "/api/chat/dm/{conversationID}/webhooks/{webhookID}/rotate-secret"
	RouteDMWebhookTest        = "/api/chat/dm/{conversationID}/webhooks/{webhookID}/test"
	RouteDMWebhookConsent     = "/api/chat/dm/{conversationID}/webhooks/{webhookID}/consent"
	RouteIncomingWebhook      = "/api/chat/integrations/webhooks/incoming/{webhookID}"
	RouteWS                   = "/api/chat/ws"
)
