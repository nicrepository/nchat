package service

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
)

const publicTestIP = "93.184.216.34"

func stubResolver(hosts map[string][]string) func(context.Context, string) ([]netip.Addr, error) {
	return func(_ context.Context, host string) ([]netip.Addr, error) {
		ips, ok := hosts[host]
		if !ok {
			return nil, errors.New("no such host")
		}
		addrs := make([]netip.Addr, 0, len(ips))
		for _, ip := range ips {
			addrs = append(addrs, netip.MustParseAddr(ip))
		}
		return addrs, nil
	}
}

// landOn returns a connector that records the address it was asked to dial and
// connects to the test server instead.
func landOn(server *httptest.Server, dialed *[]string) func(context.Context, string, string) (net.Conn, error) {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		*dialed = append(*dialed, address)
		return (&net.Dialer{}).DialContext(ctx, network, server.Listener.Addr().String())
	}
}

func trustServer(server *httptest.Server) *tls.Config {
	pool := x509.NewCertPool()
	pool.AddCert(server.Certificate())
	return &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
}

func newTLSWebhookServer(t *testing.T, handler http.HandlerFunc) *httptest.Server {
	t.Helper()
	server := httptest.NewTLSServer(handler)
	t.Cleanup(server.Close)
	return server
}

func TestValidateWebhookTargetURL(t *testing.T) {
	if _, err := ValidateWebhookTargetURL(" https://hooks.example.com/path?x=1 "); err != nil {
		t.Fatalf("a public https URL must pass: %v", err)
	}
	for _, bad := range []string{
		"", "http://hooks.example.com/", "file:///etc/passwd", "ftp://hooks.example.com/",
		"gopher://hooks.example.com/", "unix:///var/run/docker.sock", "https://user:pw@hooks.example.com/",
		"https://hooks.example.com:8443/", "https://127.0.0.1/", "https://[::1]/", "https://169.254.169.254/latest/meta-data",
		"https://10.0.0.5/", "https://192.168.1.1/", "https://172.16.0.1/", "https://[fe80::1]/", "https://[fc00::1]/",
		"https://[::ffff:127.0.0.1]/", "https://0.0.0.0/", "//hooks.example.com/", "https://", "https://exa mple.com/",
	} {
		if _, err := ValidateWebhookTargetURL(bad); !errors.Is(err, domain.ErrInvalidInput) {
			t.Errorf("%q must be refused, got %v", bad, err)
		}
	}
}

func TestWebhookClientDeliversSignedRequest(t *testing.T) {
	var gotBody, gotSignature, gotType string
	server := newTLSWebhookServer(t, func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		gotBody, gotSignature, gotType = string(raw), r.Header.Get(WebhookSignatureHeader), r.Header.Get("Content-Type")
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(strings.Repeat("x", 10_000)))
	})
	var dialed []string
	client := newWebhookHTTPClientWith(stubResolver(map[string][]string{"example.com": {publicTestIP}}), landOn(server, &dialed), trustServer(server))

	result := client.Deliver(context.Background(), WebhookDeliveryRequest{
		URL: "https://example.com/hook", Body: []byte(`{"a":1}`), Headers: map[string]string{WebhookSignatureHeader: "sha256=abc"},
	})
	if result.Error != WebhookErrorNone || result.StatusCode != http.StatusAccepted || result.Latency <= 0 {
		t.Fatalf("unexpected result %+v", result)
	}
	if gotBody != `{"a":1}` || gotSignature != "sha256=abc" || gotType != "application/json" {
		t.Fatalf("server saw body=%q signature=%q type=%q", gotBody, gotSignature, gotType)
	}
	if len(dialed) != 1 || dialed[0] != publicTestIP+":443" {
		t.Fatalf("the connection must go to the validated IP literal, dialed %v", dialed)
	}
}

func TestWebhookClientRefusesPrivateDestinations(t *testing.T) {
	cases := map[string][]string{
		"loopback":            {"127.0.0.1"},
		"rfc1918 10":          {"10.1.2.3"},
		"rfc1918 192":         {"192.168.0.10"},
		"rfc1918 172":         {"172.16.5.5"},
		"cloud metadata":      {"169.254.169.254"},
		"carrier grade nat":   {"100.64.0.1"},
		"ipv6 loopback":       {"::1"},
		"ipv6 link local":     {"fe80::1"},
		"ipv6 unique local":   {"fd00:ec2::254"},
		"ipv4 mapped private": {"::ffff:10.0.0.1"},
		"public and private":  {publicTestIP, "10.0.0.1"},
		"private then public": {"192.168.1.1", publicTestIP},
	}
	for name, ips := range cases {
		t.Run(name, func(t *testing.T) {
			var hits atomic.Int32
			server := newTLSWebhookServer(t, func(http.ResponseWriter, *http.Request) { hits.Add(1) })
			var dialed []string
			client := newWebhookHTTPClientWith(stubResolver(map[string][]string{"example.com": ips}), landOn(server, &dialed), trustServer(server))

			result := client.Deliver(context.Background(), WebhookDeliveryRequest{URL: "https://example.com/hook", Body: []byte("{}")})
			if result.Error != WebhookErrorDestinationRefused || result.StatusCode != 0 {
				t.Fatalf("destination must be refused, got %+v", result)
			}
			if len(dialed) != 0 || hits.Load() != 0 {
				t.Fatalf("nothing may be dialled for a refused destination (dialed=%v hits=%d)", dialed, hits.Load())
			}
		})
	}
}

func TestWebhookClientLocalhostNameResolvingToLoopback(t *testing.T) {
	var dialed []string
	server := newTLSWebhookServer(t, func(http.ResponseWriter, *http.Request) {})
	client := newWebhookHTTPClientWith(stubResolver(map[string][]string{"localhost": {"127.0.0.1", "::1"}}), landOn(server, &dialed), trustServer(server))
	result := client.Deliver(context.Background(), WebhookDeliveryRequest{URL: "https://localhost/hook"})
	if result.Error != WebhookErrorDestinationRefused || len(dialed) != 0 {
		t.Fatalf("localhost must be refused without dialing, got %+v dialed=%v", result, dialed)
	}
}

func TestWebhookClientDNSRebindingCannotSwapTheAddress(t *testing.T) {
	var lookups atomic.Int32
	resolve := func(context.Context, string) ([]netip.Addr, error) {
		if lookups.Add(1) == 1 {
			return []netip.Addr{netip.MustParseAddr(publicTestIP)}, nil
		}
		return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
	}
	server := newTLSWebhookServer(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	var dialed []string
	client := newWebhookHTTPClientWith(resolve, landOn(server, &dialed), trustServer(server))

	result := client.Deliver(context.Background(), WebhookDeliveryRequest{URL: "https://example.com/hook"})
	if result.StatusCode != http.StatusOK {
		t.Fatalf("first delivery must succeed, got %+v", result)
	}
	if lookups.Load() != 1 {
		t.Fatalf("the name must be resolved exactly once per connection, got %d lookups", lookups.Load())
	}
	if len(dialed) != 1 || dialed[0] != publicTestIP+":443" {
		t.Fatalf("the connection must use the address that was validated, dialed %v", dialed)
	}
	second := client.Deliver(context.Background(), WebhookDeliveryRequest{URL: "https://example.com/hook"})
	if second.Error != WebhookErrorDestinationRefused {
		t.Fatalf("after the name rebinds to loopback the next delivery must be refused, got %+v", second)
	}
}

func TestWebhookClientNeverFollowsRedirects(t *testing.T) {
	var privateHits atomic.Int32
	privateTarget := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { privateHits.Add(1) }))
	t.Cleanup(privateTarget.Close)
	server := newTLSWebhookServer(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, privateTarget.URL, http.StatusFound)
	})
	var dialed []string
	client := newWebhookHTTPClientWith(stubResolver(map[string][]string{"example.com": {publicTestIP}}), landOn(server, &dialed), trustServer(server))

	result := client.Deliver(context.Background(), WebhookDeliveryRequest{URL: "https://example.com/hook", Body: []byte("{}")})
	if result.StatusCode != http.StatusFound || result.Error != WebhookErrorRedirect {
		t.Fatalf("a redirect is the answer, not something to follow: %+v", result)
	}
	if privateHits.Load() != 0 || len(dialed) != 1 {
		t.Fatalf("redirect target must never be contacted (hits=%d dialed=%v)", privateHits.Load(), dialed)
	}
}

func TestWebhookClientFailureCategories(t *testing.T) {
	server := newTLSWebhookServer(t, func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(300 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	})
	resolver := stubResolver(map[string][]string{"example.com": {publicTestIP}})
	t.Run("timeout", func(t *testing.T) {
		var dialed []string
		client := newWebhookHTTPClientWith(resolver, landOn(server, &dialed), trustServer(server))
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancel()
		if result := client.Deliver(ctx, WebhookDeliveryRequest{URL: "https://example.com/h"}); result.Error != WebhookErrorTimeout {
			t.Fatalf("want timeout, got %+v", result)
		}
	})
	t.Run("connection refused", func(t *testing.T) {
		refuse := func(context.Context, string, string) (net.Conn, error) {
			return nil, errors.New("dial 93.184.216.34:443: refused")
		}
		client := newWebhookHTTPClientWith(resolver, refuse, nil)
		result := client.Deliver(context.Background(), WebhookDeliveryRequest{URL: "https://example.com/h"})
		if result.Error != WebhookErrorConnection {
			t.Fatalf("want connection_failed, got %+v", result)
		}
		if strings.Contains(string(result.Error), publicTestIP) {
			t.Fatal("the category must not carry the dialled address")
		}
	})
	t.Run("unresolvable host", func(t *testing.T) {
		client := newWebhookHTTPClientWith(stubResolver(nil), nil, nil)
		if result := client.Deliver(context.Background(), WebhookDeliveryRequest{URL: "https://nowhere.example/h"}); result.Error != WebhookErrorConnection {
			t.Fatalf("want connection_failed, got %+v", result)
		}
	})
	t.Run("server error status is reported", func(t *testing.T) {
		failing := newTLSWebhookServer(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusServiceUnavailable) })
		var dialed []string
		client := newWebhookHTTPClientWith(resolver, landOn(failing, &dialed), trustServer(failing))
		if result := client.Deliver(context.Background(), WebhookDeliveryRequest{URL: "https://example.com/h"}); result.StatusCode != 503 || result.Error != WebhookErrorNone {
			t.Fatalf("got %+v", result)
		}
	})
	t.Run("invalid target at delivery time", func(t *testing.T) {
		client := newWebhookHTTPClientWith(resolver, nil, nil)
		for _, bad := range []string{"http://example.com/h", "https://127.0.0.1/h", "ftp://example.com/"} {
			if result := client.Deliver(context.Background(), WebhookDeliveryRequest{URL: bad}); result.Error != WebhookErrorDestinationRefused {
				t.Errorf("%q must be refused at delivery time, got %+v", bad, result)
			}
		}
	})
}
