package service

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/nicrepository/nchat/libs/go/platform/linkfetch"
	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

const (
	webhookDialTimeout           = 3 * time.Second
	webhookTLSHandshakeTimeout   = 3 * time.Second
	webhookResponseHeaderTimeout = 5 * time.Second
	// WebhookDeliveryTimeout bounds one whole delivery attempt, so a slow
	// endpoint costs a worker slot for seconds, never longer.
	WebhookDeliveryTimeout = 8 * time.Second
	// webhookResponseDrainBytes is the most of an answer that is read. The body
	// is never returned or stored: a consumer's reply may hold anything.
	webhookResponseDrainBytes = 4 << 10
	webhookUserAgent          = "nchat-webhooks/1.0 (+https://github.com/nicrepository/nchat)"
)

// WebhookDeliveryErrorCategory is the only description of a transport failure
// that leaves this file. Go's own messages routinely name the address that was
// dialled, which is exactly what a webhook owner must not be able to learn.
type WebhookDeliveryErrorCategory string

const (
	WebhookErrorNone               WebhookDeliveryErrorCategory = ""
	WebhookErrorDestinationRefused WebhookDeliveryErrorCategory = "destination_not_permitted"
	WebhookErrorTimeout            WebhookDeliveryErrorCategory = "timeout"
	WebhookErrorConnection         WebhookDeliveryErrorCategory = "connection_failed"
	WebhookErrorRedirect           WebhookDeliveryErrorCategory = "redirect_not_followed"
	WebhookErrorInvalidRequest     WebhookDeliveryErrorCategory = "invalid_request"
)

// WebhookDeliveryRequest is one signed POST.
type WebhookDeliveryRequest struct {
	URL     string
	Body    []byte
	Headers map[string]string
}

// WebhookDeliveryResult is what one attempt amounts to: a status and a latency,
// or a category when no answer came back. Never a body.
type WebhookDeliveryResult struct {
	StatusCode int
	Latency    time.Duration
	Error      WebhookDeliveryErrorCategory
}

// WebhookDeliverer performs one delivery. The worker and the manual test depend
// on this, so the network is replaceable in tests without weakening the real
// client.
type WebhookDeliverer interface {
	Deliver(ctx context.Context, request WebhookDeliveryRequest) WebhookDeliveryResult
}

// ValidateWebhookTargetURL is the first line of the SSRF defence, applied when
// a webhook is saved and again before each delivery: https only, no
// credentials, the default port, and no literal private address. The
// destination is judged a last time, by resolved address, when the connection
// is made.
func ValidateWebhookTargetURL(raw string) (*url.URL, error) {
	parsed, err := linkfetch.ParseURL(raw)
	if err != nil {
		return nil, fmt.Errorf("%w: target url is not allowed", domain.ErrInvalidInput)
	}
	if !strings.EqualFold(parsed.Scheme, "https") {
		return nil, fmt.Errorf("%w: target url must use https", domain.ErrInvalidInput)
	}
	return parsed, nil
}

// WebhookHTTPClient delivers over a transport that can only reach public
// addresses.
type WebhookHTTPClient struct {
	client *http.Client
}

// NewWebhookHTTPClient builds the production client.
func NewWebhookHTTPClient() *WebhookHTTPClient {
	dialer := &net.Dialer{Timeout: webhookDialTimeout}
	return newWebhookHTTPClientWith(linkfetch.LookupAddrs, dialer.DialContext, nil)
}

// newWebhookHTTPClientWith injects the resolver, the final connect step and the
// TLS trust, so a test can drive the real address policy and still land the
// accepted connection on a local server. Production passes a plain dialer and
// the system trust store.
func newWebhookHTTPClientWith(resolve linkfetch.Resolver, connect linkfetch.Connector, tlsConfig *tls.Config) *WebhookHTTPClient {
	transport := &http.Transport{
		DialContext: guardedWebhookDial(resolve, connect),
		// Explicitly nil: a proxy would resolve and connect on this service's
		// behalf, which is the decision guardedWebhookDial exists to make.
		Proxy:                 nil,
		DisableKeepAlives:     true,
		TLSClientConfig:       tlsConfig,
		TLSHandshakeTimeout:   webhookTLSHandshakeTimeout,
		ResponseHeaderTimeout: webhookResponseHeaderTimeout,
		ExpectContinueTimeout: time.Second,
	}
	return &WebhookHTTPClient{client: &http.Client{
		Transport: transport,
		Timeout:   WebhookDeliveryTimeout,
		// A webhook endpoint is never followed anywhere else: the 3xx comes
		// back as the answer and is classified as a permanent failure.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

// guardedWebhookDial resolves, validates every resolved address, and connects
// to the address that was validated — nothing re-resolves the name, so the
// address that was judged is the address that is used.
func guardedWebhookDial(resolve linkfetch.Resolver, connect linkfetch.Connector) func(context.Context, string, string) (net.Conn, error) {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, linkfetch.ErrURLNotAllowed
		}
		addrs, err := linkfetch.ResolveAndValidate(ctx, resolve, host)
		if err != nil {
			return nil, err
		}
		var lastErr error
		for _, addr := range addrs {
			conn, dialErr := connect(ctx, network, net.JoinHostPort(addr.Unmap().String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}
}

// Deliver performs one POST. It never returns a Go error: every outcome is a
// WebhookDeliveryResult, because the caller records outcomes, not exceptions.
func (c *WebhookHTTPClient) Deliver(ctx context.Context, request WebhookDeliveryRequest) WebhookDeliveryResult {
	target, err := ValidateWebhookTargetURL(request.URL)
	if err != nil {
		return WebhookDeliveryResult{Error: WebhookErrorDestinationRefused}
	}
	httpRequest, err := http.NewRequestWithContext(ctx, http.MethodPost, target.String(), bytes.NewReader(request.Body))
	if err != nil {
		return WebhookDeliveryResult{Error: WebhookErrorInvalidRequest}
	}
	httpRequest.Header.Set("Content-Type", "application/json")
	httpRequest.Header.Set("User-Agent", webhookUserAgent)
	for name, value := range request.Headers {
		httpRequest.Header.Set(name, value)
	}
	started := time.Now()
	response, err := c.client.Do(httpRequest)
	latency := time.Since(started)
	if err != nil {
		return WebhookDeliveryResult{Latency: latency, Error: classifyWebhookTransportError(err)}
	}
	defer func() { _ = response.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, webhookResponseDrainBytes))
	result := WebhookDeliveryResult{StatusCode: response.StatusCode, Latency: latency}
	if response.StatusCode >= 300 && response.StatusCode < 400 {
		result.Error = WebhookErrorRedirect
	}
	return result
}

func classifyWebhookTransportError(err error) WebhookDeliveryErrorCategory {
	var netErr net.Error
	switch {
	case errors.Is(err, linkfetch.ErrURLNotAllowed), errors.Is(err, linkfetch.ErrInvalidURL):
		return WebhookErrorDestinationRefused
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &netErr) && netErr.Timeout():
		return WebhookErrorTimeout
	default:
		return WebhookErrorConnection
	}
}
