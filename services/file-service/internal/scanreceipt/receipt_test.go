package scanreceipt

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"github.com/nicrepository/nchat/services/file-service/internal/signatures"
)

func TestSignedReceiptBindsClaimAndContent(t *testing.T) {
	digest := sha256.Sum256([]byte("fixture content"))
	key := digest[:]
	signer, err := NewSigner("test", key, 2)
	if err != nil {
		t.Fatal(err)
	}
	claim := Claim{Attachment: uuid.New(), Workspace: uuid.New(), Token: uuid.New(), Format: 1}
	evidence := signatures.Evidence{Engine: signatures.Engine, Generation: "fixture", DailyVersion: 7, CompletedAt: time.Now().UTC()}
	token, err := signer.Sign(claim, "clean", make([]byte, 32), 16, evidence)
	if err != nil {
		t.Fatal(err)
	}
	verified, err := jwt.Parse(token, func(*jwt.Token) (any, error) { return ed25519.NewKeyFromSeed(key).Public(), nil }, jwt.WithValidMethods([]string{"EdDSA"}))
	if err != nil {
		t.Fatal(err)
	}
	claims := verified.Claims.(jwt.MapClaims)
	if verified.Header["alg"] != "EdDSA" || verified.Header["kid"] != "test" || verified.Header["typ"] != "nchat-av-receipt-v2" ||
		claims["claim"] != claim.Token.String() || claims["attachment"] != claim.Attachment.String() ||
		claims["workspace"] != claim.Workspace.String() || claims["size"] != float64(16) ||
		claims["epoch"] != float64(2) || claims["verdict"] != "clean" {
		t.Fatal("receipt lost a bound context field")
	}
}

func TestInvalidReceiptInput(t *testing.T) {
	if _, err := NewSigner("bad kid", make([]byte, 32), 1); err == nil {
		t.Fatal("invalid key identifier")
	}
	if _, err := NewSigner("test", make([]byte, 31), 1); err == nil {
		t.Fatal("short key accepted")
	}
	if _, err := NewSigner("test", make([]byte, 32), 0); err == nil {
		t.Fatal("absent policy epoch accepted")
	}
}

func TestClaimHeaders(t *testing.T) {
	claim := Claim{Attachment: uuid.New(), Workspace: uuid.New(), Token: uuid.New(), Format: 1}
	headers := make(http.Header)
	claim.SetHeaders(headers)
	actual, err := ReadHeaders(headers)
	if err != nil || actual != claim {
		t.Fatalf("claim round-trip: %v", err)
	}
	for key := range headers {
		damaged := headers.Clone()
		damaged.Del(key)
		if _, err := ReadHeaders(damaged); !errors.Is(err, ErrReceipt) {
			t.Fatalf("accepted missing %s", key)
		}
	}
}

func TestSignRejectsMissingContext(t *testing.T) {
	claim := Claim{Attachment: uuid.New(), Workspace: uuid.New(), Token: uuid.New(), Format: 1}
	signer, err := NewSigner("fixture", make([]byte, 32), 1)
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		claim   Claim
		verdict string
		digest  []byte
		size    int64
	}{
		{Claim{}, "clean", make([]byte, 32), 1},
		{claim, "unknown", make([]byte, 32), 1},
		{claim, "clean", nil, 1},
		{claim, "clean", make([]byte, 32), 0},
	} {
		if _, err := signer.Sign(test.claim, test.verdict, test.digest, test.size, signatures.Evidence{}); !errors.Is(err, ErrReceipt) {
			t.Fatal("invalid claims accepted")
		}
	}
}

func TestVerifyEd25519AndRotation(t *testing.T) {
	key, old := fixturePrivate(t)
	nextKey, next := fixturePrivate(t)
	active := map[string]ed25519.PublicKey{"current": key, "next": nextKey}
	resolve := func(kid string) (ed25519.PublicKey, error) { return active[kid], nil }
	current := fixtureReceipt(t, "current", old)
	successor := fixtureReceipt(t, "next", next)
	for _, proof := range []string{current, successor} {
		_, _, claim, err := Verify(proof, resolve)
		if err != nil || claim.Verdict != "clean" || claim.Expires.Sub(claim.Completed) != Validity {
			t.Fatalf("authorized receipt refused: %v", err)
		}
	}
	delete(active, "current")
	if _, _, _, err := Verify(current, resolve); !errors.Is(err, ErrReceipt) {
		t.Fatal("retired signing key was accepted")
	}
	assertReceiptRejected(t, resolve, fixtureReceipt(t, "next", old))
}

func TestVerifyRejectsAmbiguousOrAlteredReceipt(t *testing.T) {
	public, private := fixturePrivate(t)
	proof := fixtureReceipt(t, "fixture", private)
	parts := strings.Split(proof, ".")
	encoding := base64.RawURLEncoding
	data, err := encoding.DecodeString(parts[1])
	if err != nil {
		t.Fatal(err)
	}
	resolve := func(string) (ed25519.PublicKey, error) { return public, nil }
	for _, field := range []string{"digest", "size", "attachment", "workspace", "claim", "verdict", "generation", "completed"} {
		var claims map[string]any
		if err := json.Unmarshal(data, &claims); err != nil {
			t.Fatal(err)
		}
		claims[field] = "different"
		mutated, err := json.Marshal(claims)
		if err != nil {
			t.Fatal(err)
		}
		assertReceiptRejected(t, resolve, parts[0]+"."+encoding.EncodeToString(mutated)+"."+parts[2])
	}
	for _, header := range []string{
		`{"alg":"none","typ":"nchat-av-receipt-v2","kid":"fixture"}`,
		`{"alg":"HS256","typ":"nchat-av-receipt-v2","kid":"fixture"}`,
		`{"typ":"nchat-av-receipt-v2","kid":"fixture"}`,
		`{"alg":"EdDSA","alg":"EdDSA","typ":"nchat-av-receipt-v2","kid":"fixture"}`,
	} {
		assertReceiptRejected(t, resolve, signFixtureParts(private, encoding.EncodeToString([]byte(header)), parts[1]))
	}
	duplicate := encoding.EncodeToString([]byte(strings.TrimSuffix(string(data), "}") + `,"size":12}`))
	assertReceiptRejected(t, resolve, signFixtureParts(private, parts[0], duplicate))
	assertReceiptRejected(t, resolve, parts[0]+"."+parts[1]+".")
	assertReceiptRejected(t, resolve, strings.Repeat("X", MaxSize+1))
}

func fixturePrivate(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return public, private
}

func fixtureReceipt(t *testing.T, kid string, key ed25519.PrivateKey) string {
	t.Helper()
	signer, err := NewSigner(kid, key.Seed(), 1)
	if err != nil {
		t.Fatal(err)
	}
	claim := Claim{Attachment: uuid.New(), Workspace: uuid.New(), Token: uuid.New(), Format: 1}
	evidence := signatures.Evidence{Generation: strings.Repeat("a", 64), Engine: signatures.Engine, DailyVersion: 9, CompletedAt: time.Now().UTC()}
	digest := sha256.Sum256([]byte("fixture data"))
	proof, err := signer.Sign(claim, "clean", digest[:], 12, evidence)
	if err != nil {
		t.Fatal(err)
	}
	return proof
}

func signFixtureParts(private ed25519.PrivateKey, header, payload string) string {
	message := header + "." + payload
	return message + "." + base64.RawURLEncoding.EncodeToString(ed25519.Sign(private, []byte(message)))
}

func assertReceiptRejected(t *testing.T, resolver func(string) (ed25519.PublicKey, error), proof string) {
	t.Helper()
	if _, _, _, err := Verify(proof, resolver); !errors.Is(err, ErrReceipt) {
		t.Fatal("invalid receipt accepted")
	}
}
