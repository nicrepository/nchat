package service

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"
)

const (
	// WebhookSecretPrefix marks a credential as an NChat webhook secret, which
	// is what lets secret scanners recognise one that leaks.
	WebhookSecretPrefix = "nchat_whk_" //nolint:gosec // G101: public token-format prefix, not a credential.

	// WebhookSignatureHeader carries "sha256=<hex>", the HMAC-SHA256 of
	// "<timestamp>.<raw body>" under the webhook's secret.
	WebhookSignatureHeader = "X-NChat-Signature-256"
	// WebhookTimestampHeader carries the Unix time, in seconds, that is part of
	// the signed string. A consumer rejects deliveries outside its tolerance,
	// which is what defeats replay.
	WebhookTimestampHeader = "X-NChat-Timestamp"
	WebhookEventHeader     = "X-NChat-Event"
	// WebhookEventIDHeader is stable across the retries of one event, so a
	// consumer can deduplicate on it.
	WebhookEventIDHeader = "X-NChat-Event-ID"

	// WebhookSignatureTolerance is the replay window this deployment documents
	// to consumers.
	WebhookSignatureTolerance = 5 * time.Minute

	webhookSecretBytes = 32
	webhookHintChars   = 4
	webhookKeyBytes    = 32
	webhookSealVersion = "nchat:webhook:v1:"
)

var (
	// ErrWebhookEncryptionUnavailable is returned when an outgoing webhook is
	// asked for but no encryption key is configured. Creating one is refused
	// instead of storing a signing secret unprotected.
	ErrWebhookEncryptionUnavailable = errors.New("webhook secret encryption is not configured")
	// ErrWebhookSignatureInvalid is every way a signature can be wrong.
	ErrWebhookSignatureInvalid = errors.New("webhook signature is invalid")
)

// GeneratedWebhookSecret is a fresh credential. Plaintext is shown to the
// person who asked for it once and is never stored; Hash is what an incoming
// webhook keeps, Hint is the masked form safe to show again.
type GeneratedWebhookSecret struct {
	Plaintext string
	Hash      string
	Hint      string
}

// GenerateWebhookSecret draws a 256-bit secret from the system CSPRNG.
func GenerateWebhookSecret() (GeneratedWebhookSecret, error) {
	raw := make([]byte, webhookSecretBytes)
	if _, err := io.ReadFull(rand.Reader, raw); err != nil {
		return GeneratedWebhookSecret{}, fmt.Errorf("generate webhook secret: %w", err)
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	return GeneratedWebhookSecret{
		Plaintext: WebhookSecretPrefix + token,
		Hash:      HashWebhookSecret(WebhookSecretPrefix + token),
		Hint:      WebhookSecretPrefix + token[:webhookHintChars] + "…",
	}, nil
}

// HashWebhookSecret is the stored form of an incoming webhook's secret. The
// secret is 256 random bits, so a fast hash is sufficient: there is nothing to
// brute force.
func HashWebhookSecret(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(sum[:])
}

// WebhookSecretMatches compares a presented secret with a stored hash in
// constant time.
func WebhookSecretMatches(presented, storedHash string) bool {
	if presented == "" || storedHash == "" {
		return false
	}
	candidate := HashWebhookSecret(presented)
	return subtle.ConstantTimeCompare([]byte(candidate), []byte(storedHash)) == 1
}

// SignWebhookPayload computes the delivery signature header value.
func SignWebhookPayload(secret string, timestamp time.Time, body []byte) string {
	return "sha256=" + hex.EncodeToString(webhookMAC(secret, timestamp.Unix(), body))
}

func webhookMAC(secret string, unix int64, body []byte) []byte {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strconv.FormatInt(unix, 10)))
	mac.Write([]byte("."))
	mac.Write(body)
	return mac.Sum(nil)
}

// VerifyWebhookSignature is the reference check a consumer performs, kept here
// so the documented algorithm and the tests exercise the same code. It rejects
// a signature that does not match and a timestamp outside tolerance.
func VerifyWebhookSignature(secret, signature, timestampHeader string, body []byte, now time.Time, tolerance time.Duration) error {
	unix, err := strconv.ParseInt(strings.TrimSpace(timestampHeader), 10, 64)
	if err != nil {
		return ErrWebhookSignatureInvalid
	}
	age := now.Sub(time.Unix(unix, 0))
	if age < -tolerance || age > tolerance {
		return ErrWebhookSignatureInvalid
	}
	hexValue, ok := strings.CutPrefix(strings.TrimSpace(signature), "sha256=")
	if !ok {
		return ErrWebhookSignatureInvalid
	}
	presented, err := hex.DecodeString(hexValue)
	if err != nil || !hmac.Equal(presented, webhookMAC(secret, unix, body)) {
		return ErrWebhookSignatureInvalid
	}
	return nil
}

// WebhookSecretBox encrypts outgoing signing secrets at rest with AES-256-GCM.
// Each envelope is bound to its webhook id, so a ciphertext copied onto another
// row does not open.
type WebhookSecretBox struct{ aead cipher.AEAD }

// NewWebhookSecretBox builds a box from a base64-encoded 32-byte key. An empty
// key yields a nil box, which seals nothing: see ErrWebhookEncryptionUnavailable.
func NewWebhookSecretBox(base64Key string) (*WebhookSecretBox, error) {
	if strings.TrimSpace(base64Key) == "" {
		return nil, nil
	}
	key, err := base64.StdEncoding.DecodeString(strings.TrimSpace(base64Key))
	if err != nil || len(key) != webhookKeyBytes {
		return nil, fmt.Errorf("webhook encryption key must be base64 of %d bytes", webhookKeyBytes)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("create webhook cipher: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("create webhook gcm: %w", err)
	}
	return &WebhookSecretBox{aead: aead}, nil
}

// Seal encrypts plaintext for webhookID.
func (b *WebhookSecretBox) Seal(webhookID, plaintext string) (string, error) {
	if b == nil {
		return "", ErrWebhookEncryptionUnavailable
	}
	nonce := make([]byte, b.aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", fmt.Errorf("generate webhook nonce: %w", err)
	}
	sealed := b.aead.Seal(nonce, nonce, []byte(plaintext), webhookAAD(webhookID))
	return base64.StdEncoding.EncodeToString(sealed), nil
}

// Open decrypts an envelope produced by Seal for the same webhookID.
func (b *WebhookSecretBox) Open(webhookID, envelope string) (string, error) {
	if b == nil {
		return "", ErrWebhookEncryptionUnavailable
	}
	raw, err := base64.StdEncoding.DecodeString(envelope)
	if err != nil || len(raw) < b.aead.NonceSize() {
		return "", errors.New("webhook secret envelope is malformed")
	}
	nonce, sealed := raw[:b.aead.NonceSize()], raw[b.aead.NonceSize():]
	plain, err := b.aead.Open(nil, nonce, sealed, webhookAAD(webhookID))
	if err != nil {
		return "", errors.New("webhook secret could not be opened")
	}
	return string(plain), nil
}

func webhookAAD(webhookID string) []byte { return []byte(webhookSealVersion + webhookID) }
