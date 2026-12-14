package service

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestGenerateWebhookSecret(t *testing.T) {
	first, err := GenerateWebhookSecret()
	if err != nil {
		t.Fatal(err)
	}
	second, _ := GenerateWebhookSecret()
	if first.Plaintext == second.Plaintext {
		t.Fatal("secrets must be unique")
	}
	if !strings.HasPrefix(first.Plaintext, WebhookSecretPrefix) || len(first.Plaintext) < len(WebhookSecretPrefix)+43 {
		t.Fatalf("unexpected secret shape %q", first.Plaintext)
	}
	if strings.Contains(first.Hint, first.Plaintext[len(WebhookSecretPrefix)+webhookHintChars:]) {
		t.Fatal("the hint must not reveal more than the first characters")
	}
	if first.Hash == first.Plaintext || first.Hash != HashWebhookSecret(first.Plaintext) {
		t.Fatal("hash must be a digest of the secret")
	}
}

func TestWebhookSecretMatches(t *testing.T) {
	secret, _ := GenerateWebhookSecret()
	if !WebhookSecretMatches(secret.Plaintext, secret.Hash) {
		t.Fatal("the generated secret must match its hash")
	}
	for name, tc := range map[string][2]string{
		"wrong secret":  {secret.Plaintext + "x", secret.Hash},
		"empty secret":  {"", secret.Hash},
		"empty hash":    {secret.Plaintext, ""},
		"hash as input": {secret.Hash, secret.Hash},
	} {
		if WebhookSecretMatches(tc[0], tc[1]) {
			t.Errorf("%s must not match", name)
		}
	}
}

func TestSignAndVerifyWebhookPayload(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	body := []byte(`{"id":"evt_1"}`)
	signature := SignWebhookPayload("s3cret", now, body)
	if !strings.HasPrefix(signature, "sha256=") {
		t.Fatalf("signature format: %s", signature)
	}
	ts := "1800000000"
	if err := VerifyWebhookSignature("s3cret", signature, ts, body, now, WebhookSignatureTolerance); err != nil {
		t.Fatalf("valid signature rejected: %v", err)
	}
	cases := map[string]func() error{
		"wrong secret": func() error {
			return VerifyWebhookSignature("other", signature, ts, body, now, WebhookSignatureTolerance)
		},
		"tampered body": func() error {
			return VerifyWebhookSignature("s3cret", signature, ts, []byte(`{"id":"evt_2"}`), now, WebhookSignatureTolerance)
		},
		"changed timestamp": func() error {
			return VerifyWebhookSignature("s3cret", signature, "1800000001", body, now, WebhookSignatureTolerance)
		},
		"replayed outside the window": func() error {
			return VerifyWebhookSignature("s3cret", signature, ts, body, now.Add(WebhookSignatureTolerance+time.Second), WebhookSignatureTolerance)
		},
		"timestamp from the future": func() error {
			return VerifyWebhookSignature("s3cret", signature, ts, body, now.Add(-WebhookSignatureTolerance-time.Second), WebhookSignatureTolerance)
		},
		"bad timestamp": func() error {
			return VerifyWebhookSignature("s3cret", signature, "soon", body, now, WebhookSignatureTolerance)
		},
		"missing prefix": func() error {
			return VerifyWebhookSignature("s3cret", strings.TrimPrefix(signature, "sha256="), ts, body, now, WebhookSignatureTolerance)
		},
		"not hex": func() error {
			return VerifyWebhookSignature("s3cret", "sha256=zz", ts, body, now, WebhookSignatureTolerance)
		},
	}
	for name, run := range cases {
		if err := run(); !errors.Is(err, ErrWebhookSignatureInvalid) {
			t.Errorf("%s: got %v, want ErrWebhookSignatureInvalid", name, err)
		}
	}
	edge := now.Add(WebhookSignatureTolerance)
	if err := VerifyWebhookSignature("s3cret", signature, ts, body, edge, WebhookSignatureTolerance); err != nil {
		t.Fatalf("exactly at the tolerance must pass: %v", err)
	}
}

func newTestSecretBox(t *testing.T) *WebhookSecretBox {
	t.Helper()
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	box, err := NewWebhookSecretBox(base64.StdEncoding.EncodeToString(key))
	if err != nil || box == nil {
		t.Fatalf("box: %v", err)
	}
	return box
}

func TestWebhookSecretBoxRoundTripAndBinding(t *testing.T) {
	box := newTestSecretBox(t)
	sealed, err := box.Seal("hook-1", "nchat_whk_plain")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(sealed, "plain") {
		t.Fatal("the envelope must not contain the plaintext")
	}
	opened, err := box.Open("hook-1", sealed)
	if err != nil || opened != "nchat_whk_plain" {
		t.Fatalf("open: %q %v", opened, err)
	}
	if _, err := box.Open("hook-2", sealed); err == nil {
		t.Fatal("an envelope copied to another webhook must not open")
	}
	again, _ := box.Seal("hook-1", "nchat_whk_plain")
	if again == sealed {
		t.Fatal("each seal must use a fresh nonce")
	}
	for _, bad := range []string{"", "!!!", base64.StdEncoding.EncodeToString([]byte("short"))} {
		if _, err := box.Open("hook-1", bad); err == nil {
			t.Errorf("malformed envelope %q must fail", bad)
		}
	}
	other := newTestSecretBox(t)
	if _, err := other.Open("hook-1", sealed); err == nil {
		t.Fatal("a different key must not open the envelope")
	}
}

func TestWebhookSecretBoxConfiguration(t *testing.T) {
	box, err := NewWebhookSecretBox("  ")
	if err != nil || box != nil {
		t.Fatalf("empty key means unconfigured, got %v %v", box, err)
	}
	if _, err := box.Seal("h", "s"); !errors.Is(err, ErrWebhookEncryptionUnavailable) {
		t.Fatalf("an unconfigured box must refuse to seal: %v", err)
	}
	if _, err := box.Open("h", "x"); !errors.Is(err, ErrWebhookEncryptionUnavailable) {
		t.Fatalf("an unconfigured box must refuse to open: %v", err)
	}
	for _, bad := range []string{"not base64!", base64.StdEncoding.EncodeToString([]byte("too short"))} {
		if _, err := NewWebhookSecretBox(bad); err == nil {
			t.Errorf("key %q must be rejected", bad)
		}
	}
}
