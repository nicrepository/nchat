package storage_test

import (
	"context"
	"strings"
	"testing"

	pgxmock "github.com/pashagolub/pgxmock/v2"

	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

func favoritesStatement(t *testing.T, input storage.ListFavoritesInput, args []any) string {
	t.Helper()
	mock := newMock(t)
	mock.ExpectQuery(`FROM chat\.message_favorites f`).WithArgs(args...).
		WillReturnRows(pgxmock.NewRows(favoriteCols()))
	var sql string
	input.WorkspaceID, input.UserID = "ws-1", "user-1"
	store := storage.NewPGXFavoriteStore(&sqlCapturingPool{Pool: mock, captured: &sql})
	if _, err := store.ListFavorites(context.Background(), input); err != nil {
		t.Fatalf("ListFavorites: %v", err)
	}
	checkExpectations(t, mock)
	return sql
}

func expectParts(t *testing.T, sql string, parts []string, present bool) {
	t.Helper()
	for _, part := range parts {
		if strings.Contains(sql, part) != present {
			t.Errorf("%q in the statement: %t, want %t\n%s", part, !present, present, sql)
		}
	}
}

// A client that knows no filter gets the statement it always got; and one that
// filters and pages gets both, each with its own arguments.
func TestPGXFavoriteStore_ListFavorites_FilterIsOptional(t *testing.T) {
	const words, file = "chat.search_fold(words.word)", "chat.message_attachments"
	for name, tc := range map[string]struct {
		input storage.ListFavoritesInput
		args  []any
		want  []string
		// What must not be asked of the database.
		absent []string
	}{
		"none": {args: []any{"ws-1", "user-1", 51}, absent: []string{words, file, "m.channel_id IS NOT NULL\n"}},
		"all, on a later page": {
			input: storage.ListFavoritesInput{
				BeforeCursor: &storage.MessageCursor{ID: "msg-9"},
				Filter:       storage.FavoriteFilter{Words: []string{"ana"}, Kind: storage.FavoriteKindDM, WithAttachment: true},
			},
			args: []any{"ws-1", "user-1", pgxmock.AnyArg(), "msg-9", []string{"ana"}, 51},
			want: []string{"m.dm_conversation_id IS NOT NULL\n", file, words, "unnest($5::text[])", "LIMIT $6"},
		},
		"channels": {
			input: storage.ListFavoritesInput{Filter: storage.FavoriteFilter{Kind: storage.FavoriteKindChannel}},
			args:  []any{"ws-1", "user-1", 51},
			want:  []string{"AND m.channel_id IS NOT NULL\n"},
		},
	} {
		t.Run(name, func(t *testing.T) {
			sql := favoritesStatement(t, tc.input, tc.args)
			expectParts(t, sql, tc.want, true)
			expectParts(t, sql, tc.absent, false)
		})
	}
}
