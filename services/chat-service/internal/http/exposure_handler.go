package httpapi

import (
	"context"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/nicrepository/nchat/libs/go/platform/httputil"
	"github.com/nicrepository/nchat/libs/go/platform/observability"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/service"
	"github.com/prometheus/client_golang/prometheus"
)

// Limits of POST …/exposures (issue #1364, T-9). A full batch is about 4 KiB, so
// the body limit is twice what a client ever sends. The client writes once every
// two seconds per conversation: half of the budget, which leaves the other half
// for changing conversation and for the flush of a page that goes away.
const (
	exposureMaxIDs       = 100
	exposureMaxBodyBytes = 8 << 10
	exposureRateLimit    = 60
)

// exposureRecorder is satisfied by *service.ExposureRecorder.
type exposureRecorder interface {
	Record(ctx context.Context, workspaceID, userID, sessionID, targetType, targetID, accessContext string, messageIDs []string) (bool, error)
}

type exposureWorkspaceStore interface {
	GetDefaultWorkspace(ctx context.Context) (domain.Workspace, error)
}

// ExposureHandler answers POST …/exposures: which messages were individually
// shown to the caller, under the access context their sidebar carried. Who they
// are comes from the session, and whether it is recorded from the statement that
// writes; the answer never says which ids counted.
type ExposureHandler struct {
	workspaces exposureWorkspaceStore
	recorder   exposureRecorder
}

func NewExposureHandler(workspaces exposureWorkspaceStore, recorder exposureRecorder) *ExposureHandler {
	return &ExposureHandler{workspaces: workspaces, recorder: recorder}
}

func (h *ExposureHandler) RecordChannel(w http.ResponseWriter, r *http.Request) {
	h.record(w, r, service.ReadTargetChannel, r.PathValue("channelID"), "channel_id")
}

func (h *ExposureHandler) RecordDM(w http.ResponseWriter, r *http.Request) {
	h.record(w, r, service.ReadTargetDM, r.PathValue("conversationID"), "conversation_id")
}

func (h *ExposureHandler) record(w http.ResponseWriter, r *http.Request, targetType, targetID, targetParam string) {
	if !validateTargetID(w, targetID, targetParam) {
		return
	}
	accessContext, ids, ok := decodeExposures(w, r)
	if !ok {
		return
	}
	workspace, err := h.workspaces.GetDefaultWorkspace(r.Context())
	if err != nil {
		mapServiceError(w, err)
		return
	}
	recorded, err := h.recorder.Record(r.Context(), workspace.ID, GetContextUserID(r), GetContextSessionID(r), targetType, targetID, accessContext, ids)
	if err != nil {
		mapServiceError(w, err)
		return
	}
	if outcome, ok := w.(*exposureOutcome); ok {
		outcome.recorded = recorded
	}
	w.WriteHeader(http.StatusNoContent)
}

// decodeExposures reads the whole batch or refuses it, with the 400 written. An
// absent context is not malformed: it is one that is not current, which the
// statement answers after it has seen whether the caller has access.
func decodeExposures(w http.ResponseWriter, r *http.Request) (accessContext string, ids []string, ok bool) {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, exposureMaxBodyBytes))
	fields := map[string]any{"exposure_context": &accessContext, "message_ids": &ids}
	// PostgreSQL has no NUL in text: it would come back as a failure of ours.
	if err != nil || !decodeExactFields(raw, fields) || strings.ContainsRune(accessContext, 0) {
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "invalid request body")
		return "", nil, false
	}
	if len(ids) < 1 || len(ids) > exposureMaxIDs {
		httputil.WriteError(w, http.StatusBadRequest, httputil.ErrCodeBadRequest, "message_ids must have 1 to 100 ids")
		return "", nil, false
	}
	for _, id := range ids {
		if !validateTargetID(w, id, "message_ids") {
			return "", nil, false
		}
	}
	return accessContext, ids, true
}

// exposureOutcome is what the metrics see of one request.
type exposureOutcome struct {
	http.ResponseWriter
	status   int
	recorded bool
}

func (o *exposureOutcome) WriteHeader(status int) {
	o.status = status
	o.ResponseWriter.WriteHeader(status)
}

func (o *exposureOutcome) result() string {
	switch o.status {
	case http.StatusNoContent:
		if o.recorded {
			return "recorded"
		}
		return "unchanged"
	case http.StatusBadRequest:
		return "invalid"
	case http.StatusNotFound:
		return "denied"
	case http.StatusConflict:
		return "stale"
	case http.StatusTooManyRequests:
		return "rate_limited"
	default:
		return "error"
	}
}

// exposureMetrics counts requests by result. "recorded" is a request that
// committed at least one new exposure, which is what the statement answers: how
// many, or how many ids were ignored, would take a query of its own.
func exposureMetrics(metrics *observability.Metrics) func(http.Handler) http.Handler {
	total := prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "chat_message_exposure_requests_total",
		Help: "Message exposure requests by result; recorded committed at least one new exposure.",
	}, []string{"result"})
	metrics.Register(total)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			outcome := &exposureOutcome{ResponseWriter: w}
			next.ServeHTTP(outcome, r)
			total.WithLabelValues(outcome.result()).Inc()
		})
	}
}

// registerExposureRoutes: only while the capability is open. Closed, the routes
// answer the same 404 as a server that predates them.
func (r *routeSet) registerExposureRoutes(h *ExposureHandler, metrics *observability.Metrics) {
	if h == nil {
		return
	}
	limiter, counted := NewUserRateLimiter(exposureRateLimit, time.Minute), exposureMetrics(metrics)
	for pattern, record := range map[string]http.HandlerFunc{
		"POST " + RouteChannelExposures: h.RecordChannel,
		"POST " + RouteDMExposures:      h.RecordDM,
	} {
		r.mux.Handle(pattern, r.auth(counted(limiter.Middleware(record))))
	}
}
