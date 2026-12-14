package domain

import (
	"encoding/base64"
	"encoding/json"
	"sort"
	"strings"
	"testing"
	"time"
)

func TestMessageCursorRoundTripAndBinding(t *testing.T) {
	created := time.Date(2026, 8, 18, 12, 0, 0, 123, time.UTC)
	raw, err := EncodeMessageCursor("mensagem segura", created, "11111111-1111-4111-8111-111111111111")
	if err != nil {
		t.Fatal(err)
	}
	got, err := DecodeMessageCursor(raw, "mensagem segura")
	if err != nil {
		t.Fatal(err)
	}
	if got.Type != CursorMessagesRecent || !got.CreatedAt.Equal(created) || got.ID != "11111111-1111-4111-8111-111111111111" {
		t.Fatalf("unexpected cursor: %+v", got)
	}
	if _, err := DecodeMessageCursor(raw, "outra consulta"); err == nil {
		t.Fatal("cursor reused with another query must be rejected")
	}
}

func TestNameCursorRejectsWrongTypeUnknownFieldsAndOversize(t *testing.T) {
	raw, err := EncodeNameCursor(CursorUsers, "ana", "ana", "22222222-2222-4222-8222-222222222222")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := DecodeNameCursor(raw, CursorChannels, "ana"); err == nil {
		t.Fatal("cursor reused with another result type must be rejected")
	}
	if _, err := DecodeNameCursor("eyJ2IjoxLCJ0IjoidXNlcnMiLCJxIjoieCIsIm4iOiJhIiwiaWQiOiIyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyMjIiLCJ4Ijp0cnVlfQ", CursorUsers, "ana"); err == nil {
		t.Fatal("unknown cursor field must be rejected")
	}
	if _, err := DecodeNameCursor(strings.Repeat("a", MaxCursorEncodedBytes+1), CursorUsers, "ana"); err == nil {
		t.Fatal("oversized cursor must be rejected before decoding")
	}
}

func TestGroupCursorIsItsOwnType(t *testing.T) {
	raw, err := EncodeNameCursor(CursorGroups, "projeto", "projeto nchat", "33333333-3333-4333-8333-333333333333")
	if err != nil {
		t.Fatal(err)
	}
	if got, err := DecodeNameCursor(raw, CursorGroups, "projeto"); err != nil || got.Name != "projeto nchat" {
		t.Fatalf("got=%+v err=%v", got, err)
	}
	for _, kind := range []string{CursorUsers, CursorChannels} {
		if _, err := DecodeNameCursor(raw, kind, "projeto"); err == nil {
			t.Fatalf("group cursor accepted as %s", kind)
		}
	}
	if _, err := EncodeNameCursor(CursorFiles, "q", "n", "33333333-3333-4333-8333-333333333333"); err == nil {
		t.Fatal("files is not a name cursor")
	}
}

func TestFileCursorRoundTripAndBinding(t *testing.T) {
	created := time.Date(2026, 9, 1, 10, 0, 0, 0, time.UTC)
	id := "44444444-4444-4444-8444-444444444444"
	raw, err := EncodeFileCursor("backup", created, id)
	if err != nil {
		t.Fatal(err)
	}
	got, err := DecodeFileCursor(raw, "backup")
	if err != nil || got.ID != id || !got.CreatedAt.Equal(created) {
		t.Fatalf("got=%+v err=%v", got, err)
	}
	if _, err := DecodeFileCursor(raw, "outro"); err == nil {
		t.Fatal("file cursor reused with another query must be rejected")
	}
	if _, err := DecodeNameCursor(raw, CursorGroups, "backup"); err == nil {
		t.Fatal("file cursor accepted as a name cursor")
	}
	msg, _ := EncodeMessageCursor("backup", created, id)
	if _, err := DecodeFileCursor(msg, "backup"); err == nil {
		t.Fatal("message cursor accepted as a file cursor")
	}
	if _, err := EncodeFileCursor("backup", time.Time{}, id); err == nil {
		t.Fatal("zero time must not encode")
	}
	if _, err := EncodeFileCursor("backup", created, "not-a-uuid"); err == nil {
		t.Fatal("invalid id must not encode")
	}
}

// Issue #1303: messages page newest first. A cursor of the relevance order the
// previous release issued ("messages.v2", score plus ranking clock) names no
// position in this order and is refused, as is a legacy one; and a recent-order
// cursor is never taken for a file cursor with the same shape.
func TestMessageCursorRefusesTheRelevanceOrder(t *testing.T) {
	created := time.Date(2026, 8, 18, 12, 0, 0, 0, time.UTC)
	id := "11111111-1111-4111-8111-111111111111"
	relevance, _ := encodeCursor(struct {
		V  int       `json:"v"`
		T  string    `json:"t"`
		Q  string    `json:"q"`
		S  float64   `json:"s"`
		C  time.Time `json:"c"`
		ID string    `json:"id"`
		R  time.Time `json:"r"`
	}{CursorVersion, "messages.v2", queryHash("q"), 1, created, id, created})
	if _, err := DecodeMessageCursor(relevance, "q"); err == nil {
		t.Fatal("a relevance-order cursor was accepted by the recent order")
	}
	legacy, _ := EncodeLegacyMessageCursor("q", 1, created, id)
	if _, err := DecodeMessageCursor(legacy, "q"); err == nil {
		t.Fatal("legacy message cursor accepted")
	}
	recent, _ := EncodeMessageCursor("q", created, id)
	if _, err := DecodeFileCursor(recent, "q"); err == nil {
		t.Fatal("message cursor accepted as a file cursor")
	}
	if _, err := EncodeMessageCursor("q", time.Time{}, id); err == nil {
		t.Fatal("zero time must not encode")
	}
	if _, err := EncodeMessageCursor("q", created, "not-a-uuid"); err == nil {
		t.Fatal("invalid id must not encode")
	}
}

// The legacy cursor is byte-compatible with the one search-service issued
// before #900, so an old and a new service honour each other's cursors while
// both are live behind the same route.
func TestLegacyMessageCursorKeepsThePreviousWireFormat(t *testing.T) {
	created := time.Date(2026, 8, 18, 12, 0, 0, 0, time.UTC)
	id := "11111111-1111-4111-8111-111111111111"
	raw, err := EncodeLegacyMessageCursor("backup", 0.5, created, id)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := base64.RawURLEncoding.DecodeString(raw)
	var fields map[string]any
	if err := json.Unmarshal(b, &fields); err != nil {
		t.Fatal(err)
	}
	keys := make([]string, 0, len(fields))
	for k := range fields {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if strings.Join(keys, ",") != "c,id,q,s,t,v" || fields["t"] != "messages" {
		t.Fatalf("legacy cursor wire format changed: %s", b)
	}
	// A cursor written by the previous release, field for field.
	previous, _ := encodeCursor(struct {
		V  int       `json:"v"`
		T  string    `json:"t"`
		Q  string    `json:"q"`
		S  float64   `json:"s"`
		C  time.Time `json:"c"`
		ID string    `json:"id"`
	}{1, "messages", queryHash("backup"), 0.5, created, id})
	if got, err := DecodeLegacyMessageCursor(previous, "backup"); err != nil || got.ID != id {
		t.Fatalf("previous-release cursor rejected: %v", err)
	}
	if _, err := DecodeMessageCursor(previous, "backup"); err == nil {
		t.Fatal("legacy cursor accepted as a v2 cursor")
	}
	v2, _ := EncodeMessageCursor("backup", created, id)
	if _, err := DecodeLegacyMessageCursor(v2, "backup"); err == nil {
		t.Fatal("v2 cursor accepted as a legacy cursor")
	}
	if _, err := EncodeLegacyMessageCursor("backup", 0.5, created, "bad"); err == nil {
		t.Fatal("invalid id must not encode")
	}
}

func TestLinkCursorRoundTripAndBinding(t *testing.T) {
	const id, key = "11111111-1111-4111-8111-111111111111", "abababababababababababababababab"
	created := time.Date(2026, 9, 1, 9, 41, 0, 0, time.UTC)
	raw, err := EncodeLinkCursor("docs.example.com", 2, created, id, key)
	if err != nil {
		t.Fatal(err)
	}
	got, err := DecodeLinkCursor(raw, "  docs.example.com ")
	got.CreatedAt = got.CreatedAt.In(time.UTC)
	if want := (LinkCursor{CursorVersion, CursorLinks, queryHash("docs.example.com"), 2, created, id, key}); err != nil || got != want {
		t.Fatalf("got=%+v err=%v", got, err)
	}
	// The cursor never carries the URL itself, only the target key.
	if decoded, _ := base64.RawURLEncoding.DecodeString(raw); strings.Contains(string(decoded), "docs.example.com") {
		t.Fatalf("cursor leaks the query: %s", decoded)
	}
	if _, err := DecodeLinkCursor(raw, "runbook"); err == nil {
		t.Fatal("link cursor reused with another query")
	}
	fileRaw, _ := EncodeFileCursor("docs.example.com", created, id)
	if _, err := DecodeLinkCursor(fileRaw, "docs.example.com"); err == nil {
		t.Fatal("file cursor accepted as a link cursor")
	}
	if _, err := DecodeFileCursor(raw, "docs.example.com"); err == nil {
		t.Fatal("link cursor accepted as a file cursor")
	}
	if _, err := DecodeLinkCursor("%%%", "docs.example.com"); err == nil {
		t.Fatal("corrupt cursor accepted")
	}
}

func TestLinkCursorRejectsEveryInvalidField(t *testing.T) {
	const id, key = "11111111-1111-4111-8111-111111111111", "abababababababababababababababab"
	created := time.Date(2026, 9, 1, 9, 41, 0, 0, time.UTC)
	for _, tc := range []struct {
		rank    int
		created time.Time
		id, key string
	}{
		{-1, created, id, key},
		{MaxLinkRank + 1, created, id, key},
		{0, time.Time{}, id, key},
		{0, created, "not-a-uuid", key},
		{0, created, id, "short"},
		{0, created, id, strings.ToUpper(key)},
		{0, created, id, strings.Repeat("z", 32)},
	} {
		if _, err := EncodeLinkCursor("q", tc.rank, tc.created, tc.id, tc.key); err == nil {
			t.Fatalf("encoded invalid link cursor %+v", tc)
		}
		forged, _ := encodeCursor(LinkCursor{CursorVersion, CursorLinks, queryHash("q"), tc.rank, tc.created, tc.id, tc.key})
		if _, err := DecodeLinkCursor(forged, "q"); err == nil {
			t.Fatalf("decoded invalid link cursor %+v", tc)
		}
	}
}
