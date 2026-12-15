package httpapi

const (
	RouteHealthz = "/healthz"
	RouteReadyz  = "/readyz"
	RouteVersion = "/version"

	// RoutePushSubscriptions registers a browser's Web Push subscription (POST)
	// and reports the caller's own subscriptions for reconcile (GET).
	RoutePushSubscriptions = "/api/notifications/push/subscriptions"
	// RoutePushSubscription disables one of the caller's own subscriptions.
	RoutePushSubscription = "/api/notifications/push/subscriptions/{subscriptionID}"
	// RoutePushConfig tells a browser which VAPID public key to subscribe with,
	// or that this deployment delivers no Web Push (issue #862).
	RoutePushConfig = "/api/notifications/push/config"

	// RouteNotificationSummary returns the caller's unread notification count
	// and priority breakdown (issue #796).
	RouteNotificationSummary = "/api/notifications/summary"
	// RouteNotifications lists the caller's Notification Center entries (issue #796).
	RouteNotifications = "/api/notifications"
	// RouteNotificationRead marks one Notification Center entry as read (issue #796).
	RouteNotificationRead = "/api/notifications/{notificationID}/read"
	// RouteNotificationsReadAll marks all unread Notification Center entries as read (issue #796).
	RouteNotificationsReadAll = "/api/notifications/read-all"
)
