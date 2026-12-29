package storage_test

import (
	"context"
	"encoding/base64"
	"errors"
	"testing"
	"time"

	pgxmock "github.com/pashagolub/pgxmock/v2"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// The unit half of issue #1221's message_seq order; what the SQL does is proved
// by the TestMessageSequencePostgreSQL_ family.

func TestCursor_InSequenceOrderRoundTripsAndRefusesGarbage(t *testing.T) {
	for _, seq := range []int64{-9007199254740993, 0, 9007199254740993} {
		decoded, err := storage.DecodeCursor(storage.EncodeCursor(storage.MessageCursor{Seq: &seq}))
		if err != nil || decoded.Seq == nil || *decoded.Seq != seq || decoded.ID != "" {
			t.Fatalf("round trip of %d = %+v, %v", seq, decoded, err)
		}
	}
	for _, raw := range []string{"seq|", "seq|1.5", "seq|99999999999999999999", "seq|1|2", "seq"} {
		if _, err := storage.DecodeCursor(base64.RawURLEncoding.EncodeToString([]byte(raw))); !errors.Is(err, domain.ErrInvalidCursor) {
			t.Fatalf("%q: err = %v, want ErrInvalidCursor", raw, err)
		}
	}
}

func TestPGXMessageStore_ListChannelMessagesInSequenceOrder(t *testing.T) {
	now := time.Now()
	before := int64(9)
	row := func(id string, seq int64) []any {
		return append(listMessageWithQuoteRow(id, "ws-1", "ch-1", "", now), &seq)
	}
	for name, tc := range map[string]struct {
		input storage.ListChannelMessagesInput
		args  []any
	}{
		"first page":          {storage.ListChannelMessagesInput{SequenceOrder: true}, []any{"ws-1", "ch-1", "user-1", 2}},
		"continued by cursor": {storage.ListChannelMessagesInput{BeforeCursor: &storage.MessageCursor{Seq: &before}}, []any{"ws-1", "ch-1", "user-1", before, 2}},
	} {
		t.Run(name, func(t *testing.T) {
			mock := newMock(t)
			mock.ExpectQuery(`(?s), m\.message_seq\s+FROM chat\.messages m.*ORDER BY m\.message_seq DESC`).WithArgs(tc.args...).
				WillReturnRows(pgxmock.NewRows(append(listMessageWithQuoteCols(), "message_seq")).AddRow(row("m-8", 8)...).AddRow(row("m-7", 7)...))
			expectReactionBatch(mock, emptyReactionRows())
			expectAttachmentBatch(mock, emptyAttachmentRows())
			tc.input.WorkspaceID, tc.input.ChannelID, tc.input.UserID, tc.input.Limit = "ws-1", "ch-1", "user-1", 1
			result, err := storage.NewPGXMessageStore(mock).ListChannelMessages(context.Background(), tc.input)
			if err != nil {
				t.Fatal(err)
			}
			if len(result.Messages) != 1 || *result.Messages[0].Seq != 8 || result.NextCursor == nil || *result.NextCursor.Seq != 8 {
				t.Fatalf("result = %+v", result)
			}
			checkExpectations(t, mock)
		})
	}
}

func TestPGXMessageStore_MessageSequence(t *testing.T) {
	mock := newMock(t)
	const query = `SELECT message_seq FROM chat\.messages WHERE workspace_id = \$1 AND id = \$2`
	mock.ExpectQuery(query).WithArgs("ws-1", "m-1").WillReturnRows(pgxmock.NewRows([]string{"message_seq"}).AddRow(ptr(int64(5))))
	mock.ExpectQuery(query).WithArgs("ws-1", "m-2").WillReturnError(errors.New("down"))
	store := storage.NewPGXMessageStore(mock)
	if seq, err := store.MessageSequence(context.Background(), "ws-1", "m-1"); err != nil || *seq != 5 {
		t.Fatalf("sequence = %v, %v", seq, err)
	}
	if _, err := store.MessageSequence(context.Background(), "ws-1", "m-2"); err == nil {
		t.Fatal("a failed read was not reported")
	}
	checkExpectations(t, mock)
}

func TestPGXConversationReadStateStore_DerivesUnreadFromTheFrontier(t *testing.T) {
	mock := newMock(t)
	at := time.Date(2026, 7, 15, 10, 0, 0, 0, time.UTC)
	columns := append(append([]string{}, readStateColumns...), "unread_seq", "first_unread_seq")
	mock.ExpectQuery(`(?s)SELECT 'channel'.*m\.message_seq > COALESCE\(rs\.unread_seq.*UNION ALL.*SELECT 'dm'`).WithArgs("ws-1", "user-1").
		WillReturnRows(pgxmock.NewRows(columns).
			AddRow("channel", "read", &at, &at, ptr("msg-1"), int64(1), int64(100), int64(7), ptr(int64(40)), &at, ptr(int64(30)), ptr(int64(32))).
			AddRow("dm", "unseeded", &at, &at, ptr("msg-1"), int64(0), int64(2), int64(1), (*int64)(nil), (*time.Time)(nil), (*int64)(nil), ptr(int64(-2))))
	states, err := storage.NewPGXConversationReadStateStore(mock).WithSequenceUnread(true).ReadStates(context.Background(), "ws-1", "user-1")
	if err != nil {
		t.Fatal(err)
	}
	read, unseeded := states["channel\x00read"], states["dm\x00unseeded"]
	if read.UnreadCount != 100 || read.UnreadMentionCount != 7 || *read.ReadThrough.Seq != 30 || *read.FirstUnreadSeq != 32 {
		t.Fatalf("read = %+v", read)
	}
	// No frontier: nothing is read, whatever the legacy claims say.
	if unseeded.ReadThrough != nil || *unseeded.FirstUnreadSeq != -2 {
		t.Fatalf("unseeded = %+v", unseeded)
	}
	checkExpectations(t, mock)
}
