package domain

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math"
	"strings"
	"time"

	"github.com/google/uuid"
)

const (
	CursorVersion         = 1
	MaxCursorEncodedBytes = 1024
	// CursorMessages is the legacy message cursor, byte-compatible with the
	// one search-service issued before #900: an old and a new service accept
	// each other's cursors while both are live.
	CursorMessages = "messages"
	// CursorMessagesRecent pages /v2/messages newest first (issue #1303). It
	// replaced "messages.v2", which paged by relevance score: a cursor of one
	// order names no position in the other, so each refuses the other's.
	CursorMessagesRecent = "messages.v2.recent"
	CursorUsers          = "users"
	CursorChannels       = "channels"
	CursorGroups         = "groups"
	CursorFiles          = "files"
	CursorLinks          = "links"
	// MaxLinkRank is the weakest link match (see storage.Links).
	MaxLinkRank = 3
)

var ErrInvalidCursor = errors.New("invalid cursor")

// LegacyMessageCursor is the pre-#900 message cursor, unchanged.
type LegacyMessageCursor struct {
	Version   int       `json:"v"`
	Type      string    `json:"t"`
	QueryHash string    `json:"q"`
	Score     float64   `json:"s"`
	CreatedAt time.Time `json:"c"`
	ID        string    `json:"id"`
}

// TimeCursor pages newest first by (CreatedAt, ID).
type TimeCursor struct {
	Version   int       `json:"v"`
	Type      string    `json:"t"`
	QueryHash string    `json:"q"`
	CreatedAt time.Time `json:"c"`
	ID        string    `json:"id"`
}
type NameCursor struct {
	Version   int    `json:"v"`
	Type      string `json:"t"`
	QueryHash string `json:"q"`
	Name      string `json:"n"`
	ID        string `json:"id"`
}

// LinkCursor pages links by (Rank, CreatedAt desc, MessageID desc, TargetKey
// desc). It names the target by its key, never by its URL.
type LinkCursor struct {
	Version   int       `json:"v"`
	Type      string    `json:"t"`
	QueryHash string    `json:"q"`
	Rank      int       `json:"k"`
	CreatedAt time.Time `json:"c"`
	MessageID string    `json:"id"`
	TargetKey string    `json:"u"`
}

func EncodeLinkCursor(query string, rank int, createdAt time.Time, messageID, targetKey string) (string, error) {
	if !validLinkCursor(rank, createdAt, messageID, targetKey) {
		return "", ErrInvalidCursor
	}
	return encodeCursor(LinkCursor{CursorVersion, CursorLinks, queryHash(query), rank, createdAt.UTC(), messageID, targetKey})
}

func DecodeLinkCursor(raw, query string) (LinkCursor, error) {
	var c LinkCursor
	if err := decodeCursor(raw, &c); err != nil || c.Version != CursorVersion || c.Type != CursorLinks || c.QueryHash != queryHash(query) || !validLinkCursor(c.Rank, c.CreatedAt, c.MessageID, c.TargetKey) {
		return LinkCursor{}, ErrInvalidCursor
	}
	return c, nil
}

func validLinkCursor(rank int, createdAt time.Time, messageID, targetKey string) bool {
	return rank >= 0 && rank <= MaxLinkRank && !createdAt.IsZero() && validID(messageID) && validTargetKey(targetKey)
}

// validTargetKey accepts chat-service's LinkTargetKey shape: 32 lowercase hex.
func validTargetKey(key string) bool {
	if len(key) != 32 {
		return false
	}
	_, err := hex.DecodeString(key)
	return err == nil && strings.ToLower(key) == key
}

// EncodeMessageCursor pages /v2/messages by (created_at, id), newest first.
func EncodeMessageCursor(query string, createdAt time.Time, id string) (string, error) {
	return encodeTimeCursor(CursorMessagesRecent, query, createdAt, id)
}

func DecodeMessageCursor(raw, query string) (TimeCursor, error) {
	return decodeTimeCursor(raw, CursorMessagesRecent, query)
}

func EncodeLegacyMessageCursor(query string, score float64, createdAt time.Time, id string) (string, error) {
	if !validID(id) || math.IsNaN(score) || math.IsInf(score, 0) || createdAt.IsZero() {
		return "", ErrInvalidCursor
	}
	return encodeCursor(LegacyMessageCursor{CursorVersion, CursorMessages, queryHash(query), score, createdAt.UTC(), id})
}

func DecodeLegacyMessageCursor(raw, query string) (LegacyMessageCursor, error) {
	var c LegacyMessageCursor
	if err := decodeCursor(raw, &c); err != nil || c.Version != CursorVersion || c.Type != CursorMessages || c.QueryHash != queryHash(query) || !validID(c.ID) || c.CreatedAt.IsZero() || math.IsNaN(c.Score) || math.IsInf(c.Score, 0) {
		return LegacyMessageCursor{}, ErrInvalidCursor
	}
	return c, nil
}

func EncodeNameCursor(kind, query, name, id string) (string, error) {
	if !validNameKind(kind) || name == "" || !validID(id) {
		return "", ErrInvalidCursor
	}
	return encodeCursor(NameCursor{CursorVersion, kind, queryHash(query), name, id})
}

func DecodeNameCursor(raw, kind, query string) (NameCursor, error) {
	var c NameCursor
	if err := decodeCursor(raw, &c); err != nil || c.Version != CursorVersion || c.Type != kind || !validNameKind(c.Type) || c.QueryHash != queryHash(query) || c.Name == "" || !validID(c.ID) {
		return NameCursor{}, ErrInvalidCursor
	}
	return c, nil
}

func EncodeFileCursor(query string, createdAt time.Time, id string) (string, error) {
	return encodeTimeCursor(CursorFiles, query, createdAt, id)
}

func DecodeFileCursor(raw, query string) (TimeCursor, error) {
	return decodeTimeCursor(raw, CursorFiles, query)
}

func encodeTimeCursor(kind, query string, createdAt time.Time, id string) (string, error) {
	if !validID(id) || createdAt.IsZero() {
		return "", ErrInvalidCursor
	}
	return encodeCursor(TimeCursor{CursorVersion, kind, queryHash(query), createdAt.UTC(), id})
}

func decodeTimeCursor(raw, kind, query string) (TimeCursor, error) {
	var c TimeCursor
	if err := decodeCursor(raw, &c); err != nil || c.Version != CursorVersion || c.Type != kind || c.QueryHash != queryHash(query) || !validID(c.ID) || c.CreatedAt.IsZero() {
		return TimeCursor{}, ErrInvalidCursor
	}
	return c, nil
}

func encodeCursor(value any) (string, error) {
	b, err := json.Marshal(value)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func decodeCursor(raw string, dst any) error {
	if raw == "" || len(raw) > MaxCursorEncodedBytes {
		return ErrInvalidCursor
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(raw)
	if err != nil {
		return ErrInvalidCursor
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return ErrInvalidCursor
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return ErrInvalidCursor
	}
	return nil
}

func queryHash(query string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(query)))
	return hex.EncodeToString(sum[:])
}
func validID(id string) bool {
	parsed, err := uuid.Parse(id)
	return err == nil && parsed.String() == strings.ToLower(id)
}
func validNameKind(kind string) bool {
	return kind == CursorUsers || kind == CursorChannels || kind == CursorGroups
}
