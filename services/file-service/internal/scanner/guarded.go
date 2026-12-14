package scanner

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"time"

	"github.com/nicrepository/nchat/services/file-service/internal/guardiantls"
	"github.com/nicrepository/nchat/services/file-service/internal/scanreceipt"
	"github.com/nicrepository/nchat/services/file-service/internal/signatures"
)

// ProvenScanner binds a completed scan to the immutable generation used.
type ProvenScanner interface {
	ScanWithEvidence(context.Context, io.Reader) (Verdict, signatures.Evidence, error)
}

var ErrGuardianUnavailable = errors.New("scanner: guardian unavailable")

// ErrNotReached marks a connection to the Guardian that was never established.
// No byte reached the Guardian or the daemon behind it, so no scan can be left
// running there: the one retry that may give its global capacity back at once.
// Anything later — a 503, a dropped stream, a timeout — may follow work the
// daemon is still doing, and keeps the capacity until it expires.
var ErrNotReached = errors.New("scanner: guardian never reached")

type ReceiptScanner interface {
	ScanWithReceipt(context.Context, io.Reader, scanreceipt.Claim) (Verdict, string, error)
}

type GuardedReply struct {
	Receipt  string              `json:"receipt,omitempty"`
	Result   string              `json:"result"`
	Evidence signatures.Evidence `json:"evidence"`
}

type Guarded struct {
	endpoint string
	maxAge   time.Duration
	client   *http.Client
}

func NewGuarded(address string, timeout, maxAge time.Duration, identity guardiantls.Identity) (*Guarded, error) {
	options, err := identity.Client()
	if err != nil {
		return nil, err
	}
	return newGuarded(address, timeout, maxAge, "https", options)
}

func newGuarded(address string, timeout, maxAge time.Duration, scheme string, options *tls.Config) (*Guarded, error) {
	host, _, err := net.SplitHostPort(address)
	if err != nil || host == "" || timeout <= 0 {
		return nil, ErrGuardianUnavailable
	}
	if maxAge <= 0 {
		return nil, signatures.ErrUntrusted
	}
	endpoint := url.URL{Scheme: scheme, Host: address, Path: "/scan"}
	return &Guarded{endpoint: endpoint.String(), maxAge: maxAge, client: &http.Client{
		Timeout:       timeout,
		Transport:     &http.Transport{TLSClientConfig: options, DisableKeepAlives: true, MaxResponseHeaderBytes: 4096},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

func (g *Guarded) Scan(ctx context.Context, content io.Reader) (Verdict, error) {
	verdict, _, err := g.ScanWithEvidence(ctx, content)
	return verdict, err
}

func (g *Guarded) ScanWithEvidence(ctx context.Context, content io.Reader) (Verdict, signatures.Evidence, error) {
	verdict, reply, err := g.scanReply(ctx, content, nil)
	return verdict, reply.Evidence, err
}

func (g *Guarded) ScanWithReceipt(ctx context.Context, content io.Reader, claim scanreceipt.Claim) (Verdict, string, error) {
	verdict, reply, err := g.scanReply(ctx, content, &claim)
	if err != nil {
		return VerdictInfected, "", err
	}
	if reply.Receipt == "" {
		return VerdictInfected, "", scanreceipt.ErrReceipt
	}
	return verdict, reply.Receipt, nil
}

func (g *Guarded) scanReply(ctx context.Context, content io.Reader, claim *scanreceipt.Claim) (Verdict, GuardedReply, error) {
	started := time.Now().UTC()
	var reply GuardedReply
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, g.endpoint, content)
	if err != nil {
		return VerdictInfected, reply, ErrProtocol
	}
	if claim != nil {
		claim.SetHeaders(request.Header)
	}
	response, err := g.client.Do(request)
	if err != nil {
		if neverConnected(err) {
			return VerdictInfected, reply, fmt.Errorf("%w: %w: %w", ErrNotReached, ErrGuardianUnavailable, err)
		}
		return VerdictInfected, reply, fmt.Errorf("%w: %w", ErrGuardianUnavailable, err)
	}
	defer func() { _ = response.Body.Close() }()
	if err = guardedStatusError(response.StatusCode); err != nil {
		return VerdictInfected, reply, err
	}
	reply, err = decodeGuardedReply(response.Body)
	if err != nil {
		return VerdictInfected, reply, err
	}
	if err = reply.Evidence.ValidCompletion(time.Now(), g.maxAge); err != nil {
		return VerdictInfected, reply, err
	}
	if reply.Evidence.CompletedAt.Before(started) {
		return VerdictInfected, reply, signatures.ErrUntrusted
	}
	if reply.Result == "infected" {
		return VerdictInfected, reply, nil
	}
	if reply.Result != "clean" {
		return VerdictInfected, reply, ErrProtocol
	}
	return VerdictClean, reply, nil
}

func guardedStatusError(status int) error {
	switch status {
	case http.StatusOK:
		return nil
	case http.StatusRequestEntityTooLarge:
		return ErrStreamTooLarge
	case http.StatusGatewayTimeout:
		return context.DeadlineExceeded
	case http.StatusRequestTimeout:
		return context.Canceled
	case http.StatusServiceUnavailable:
		return ErrGuardianUnavailable
	default:
		return ErrProtocol
	}
}

// decodeGuardedReply requires the whole bounded HTTP message, including EOF.
func decodeGuardedReply(bodyReader io.Reader) (GuardedReply, error) {
	var reply GuardedReply
	body, err := io.ReadAll(io.LimitReader(bodyReader, 4097))
	if err != nil {
		return reply, fmt.Errorf("%w: %w", ErrProtocol, err)
	}
	if len(body) > 4096 {
		return reply, ErrProtocol
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err = decoder.Decode(&reply); err != nil {
		return reply, ErrProtocol
	}
	var extra any
	if decoder.Decode(&extra) != io.EOF {
		return reply, ErrProtocol
	}
	return reply, nil
}

// neverConnected reports a failure to establish the TCP connection itself. The
// request body is only written on an established connection, so nothing was sent.
func neverConnected(err error) bool {
	var op *net.OpError
	return errors.As(err, &op) && op.Op == "dial"
}
