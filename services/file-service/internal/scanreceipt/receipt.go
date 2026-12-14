// Package scanreceipt defines the Guardian's authenticated proof of a completed scan.
package scanreceipt

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/nicrepository/nchat/services/file-service/internal/signatures"
)

var ErrReceipt = errors.New("scan receipt unavailable or invalid")
var keyIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)

type Claim struct {
	Attachment uuid.UUID
	Workspace  uuid.UUID
	Token      uuid.UUID
	Format     int
}

func (c Claim) valid() bool {
	return c.Attachment != uuid.Nil && c.Workspace != uuid.Nil && c.Token != uuid.Nil && c.Format > 0
}

func (c Claim) SetHeaders(h http.Header) {
	h.Set("X-Nchat-Scan-Attachment", c.Attachment.String())
	h.Set("X-Nchat-Scan-Workspace", c.Workspace.String())
	h.Set("X-Nchat-Scan-Claim", c.Token.String())
	h.Set("X-Nchat-Scan-Format", strconv.Itoa(c.Format))
}

func ParseClaim(attachment, workspace, claim, format string) (Claim, error) {
	a, aErr := uuid.Parse(attachment)
	w, wErr := uuid.Parse(workspace)
	c, cErr := uuid.Parse(claim)
	v, vErr := strconv.Atoi(format)
	result := Claim{Attachment: a, Workspace: w, Token: c, Format: v}
	if errors.Join(aErr, wErr, cErr, vErr) != nil || !result.valid() {
		return Claim{}, ErrReceipt
	}
	return result, nil
}

func ReadHeaders(h http.Header) (Claim, error) {
	return ParseClaim(h.Get("X-Nchat-Scan-Attachment"), h.Get("X-Nchat-Scan-Workspace"),
		h.Get("X-Nchat-Scan-Claim"), h.Get("X-Nchat-Scan-Format"))
}

const (
	receiptType = "nchat-av-receipt-v2"
	issuer      = "nchat-clamav-guardian"
	Validity    = 30 * time.Second
	MaxSize     = 2048
)

type protectedHeader struct {
	Algorithm string `json:"alg"`
	Type      string `json:"typ"`
	KeyID     string `json:"kid"`
}

type Payload struct {
	Issuer     string    `json:"iss"`
	Attachment uuid.UUID `json:"attachment"`
	Workspace  uuid.UUID `json:"workspace"`
	Token      uuid.UUID `json:"claim"`
	Verdict    string    `json:"verdict"`
	Digest     string    `json:"digest"`
	Size       int64     `json:"size"`
	Epoch      int       `json:"epoch"`
	Format     int       `json:"format"`
	Generation string    `json:"generation"`
	Engine     string    `json:"engine"`
	Daily      int64     `json:"daily"`
	Database   time.Time `json:"database"`
	Loaded     time.Time `json:"loaded"`
	Completed  time.Time `json:"completed"`
	Expires    time.Time `json:"expires"`
}

type Signer struct {
	kid   string
	key   ed25519.PrivateKey
	epoch int
}

// NewSigner derives the signing key from a seed mounted only in the Guardian.
func NewSigner(kid string, seed []byte, epoch int) (*Signer, error) {
	if !keyIDPattern.MatchString(kid) || len(seed) != ed25519.SeedSize || epoch <= 0 {
		return nil, ErrReceipt
	}
	return &Signer{kid: kid, key: ed25519.NewKeyFromSeed(seed), epoch: epoch}, nil
}

func (s *Signer) Sign(claim Claim, verdict string, digest []byte, size int64, evidence signatures.Evidence) (string, error) {
	if !claim.valid() || len(digest) != 32 || size <= 0 || (verdict != "clean" && verdict != "rejected") {
		return "", ErrReceipt
	}
	header := protectedHeader{Algorithm: "EdDSA", Type: receiptType, KeyID: s.kid}
	headerJSON, err := json.Marshal(header)
	if err != nil {
		return "", ErrReceipt
	}
	payload, err := json.Marshal(Payload{
		Issuer: issuer, Attachment: claim.Attachment, Workspace: claim.Workspace, Token: claim.Token,
		Verdict: verdict, Digest: hex.EncodeToString(digest), Size: size, Epoch: s.epoch, Format: claim.Format,
		Generation: evidence.Generation, Engine: evidence.Engine, Daily: evidence.DailyVersion,
		Database: evidence.DatabaseTime.UTC(), Loaded: evidence.LoadedAt.UTC(), Completed: evidence.CompletedAt.UTC(),
		Expires: evidence.CompletedAt.UTC().Add(Validity),
	})
	if err != nil {
		return "", ErrReceipt
	}
	encoding := base64.RawURLEncoding
	message := encoding.EncodeToString(headerJSON) + "." + encoding.EncodeToString(payload)
	return message + "." + encoding.EncodeToString(ed25519.Sign(s.key, []byte(message))), nil
}

// Verify accepts the exact schema and JWS encoding emitted by Sign. The key
// resolver supplies only authorized public keys and is held by the verifier.
func Verify(token string, key func(string) (ed25519.PublicKey, error)) (string, []byte, Payload, error) {
	var claim Payload
	if len(token) > MaxSize {
		return "", nil, claim, ErrReceipt
	}
	parts := strings.SplitN(token, ".", 3)
	if len(parts) != 3 {
		return "", nil, claim, ErrReceipt
	}
	headerPart, payloadPart, signaturePart := parts[0], parts[1], parts[2]
	var header protectedHeader
	if _, err := decodeCanonical(headerPart, &header); err != nil ||
		header.Algorithm != "EdDSA" || header.Type != receiptType || !keyIDPattern.MatchString(header.KeyID) {
		return "", nil, claim, ErrReceipt
	}
	if err := verifySignature(headerPart+"."+payloadPart, signaturePart, header.KeyID, key); err != nil {
		return "", nil, claim, err
	}
	raw, err := decodeCanonical(payloadPart, &claim)
	if err != nil || claim.Issuer != issuer {
		return "", nil, claim, ErrReceipt
	}
	return header.KeyID, raw, claim, nil
}

func verifySignature(message, encoded, kid string, key func(string) (ed25519.PublicKey, error)) error {
	signature, err := decodeSegment(encoded)
	if err != nil || len(signature) != ed25519.SignatureSize {
		return ErrReceipt
	}
	public, err := key(kid)
	if err != nil {
		return err
	}
	if len(public) != ed25519.PublicKeySize || !ed25519.Verify(public, []byte(message), signature) {
		return ErrReceipt
	}
	return nil
}

func decodeCanonical(encoded string, value any) ([]byte, error) {
	raw, err := decodeSegment(encoded)
	if err != nil || json.Unmarshal(raw, value) != nil {
		return nil, ErrReceipt
	}
	canonical, err := json.Marshal(value)
	if err != nil || !bytes.Equal(canonical, raw) {
		return nil, ErrReceipt
	}
	return raw, nil
}

func decodeSegment(raw string) ([]byte, error) {
	encoding := base64.RawURLEncoding.Strict()
	decoded, err := encoding.DecodeString(raw)
	if err != nil || encoding.EncodeToString(decoded) != raw {
		return nil, ErrReceipt
	}
	return decoded, nil
}
