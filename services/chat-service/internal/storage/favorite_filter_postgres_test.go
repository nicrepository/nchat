package storage_test

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// Issue #1398: the filters of the favorites against a real PostgreSQL. What a
// word matches, which page a row falls on and whose rows can be reached are all
// decided by the statement, so no fake can answer for them.
const (
	favWS      = "f1000000-0000-4000-8000-000000000001"
	favGeneral = "f1000000-0000-4000-8000-000000000010"
	favPrivate = "f1000000-0000-4000-8000-000000000011"
	favDM      = "f1000000-0000-4000-8000-000000000020"
	favReader  = "f1000000-0000-4000-8000-00000000000a"
	favJoao    = "f1000000-0000-4000-8000-00000000000b"
)

// keptMessage is one message the reader kept, newest first in the fixture.
type keptMessage struct {
	name, body, author string
	place              string // favGeneral, favPrivate or favDM
	set                string // extra assignment on chat.messages
	file               string // "", "shown" or "removed"
}

var keptMessages = []keptMessage{
	{name: "budget", body: "Segue o **orçamento** da Libéria", author: favJoao, place: favGeneral, file: "shown"},
	{name: "lunch", body: "almoço às 12", author: favReader, place: favDM},
	{name: "percent", body: `desconto de 100% no item a\_b`, author: favReader, place: favGeneral},
	{name: "mention", body: "@[Bia](mention:user:0abc1234-0000-4000-8000-000000000000) veja", author: favReader, place: favDM, file: "shown"},
	{name: "gonefile", body: "planilha", author: favReader, place: favGeneral, file: "removed"},
	{name: "deleted", body: "segredo apagado", author: favJoao, place: favGeneral, file: "shown",
		set: "status = 'deleted', deleted_at = now()"},
	{name: "malicious", body: "segredo perigoso", author: favJoao, place: favGeneral, set: "link_safety_state = 'malicious'"},
	{name: "private", body: "orçamento restrito", author: favJoao, place: favPrivate, file: "shown"},
}

func favoriteFilterFixture(t *testing.T) (*pgxpool.Pool, map[string]string) {
	t.Helper()
	pool := newLinkScanTestPool(t)
	ctx := t.Context()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("seed favorites: %v", err)
		}
	}
	clean := func() {
		ctx := context.Background()
		_, _ = pool.Exec(ctx, `DELETE FROM files.attachments WHERE workspace_id = $1`, favWS)
		_, _ = pool.Exec(ctx, `DELETE FROM chat.workspaces WHERE id = $1`, favWS)
		_, _ = pool.Exec(ctx, `DELETE FROM auth.users WHERE id = ANY($1::uuid[])`, []string{favReader, favJoao})
	}
	clean()
	t.Cleanup(clean)
	exec(`INSERT INTO auth.users (id, email, display_name, status) VALUES
		($1, 'fav-1398-reader@e.test', 'Rita', 'active'), ($2, 'fav-1398-joao@e.test', 'João Prado', 'active')`,
		favReader, favJoao)
	exec(`WITH ws AS (INSERT INTO chat.workspaces (id, slug, name, status) VALUES ($1, 'fav-1398', 'F', 'active'))
		INSERT INTO chat.channels (id, workspace_id, slug, display_name, type, is_general, status) VALUES
		($2, $1, 'geral', 'Geral', 'public', true, 'active'), ($3, $1, 'restrito', 'Restrito', 'private', false, 'active')`,
		favWS, favGeneral, favPrivate)
	exec(`INSERT INTO chat.workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active'), ($1, $3, 'active')`,
		favWS, favReader, favJoao)
	exec(`INSERT INTO chat.dm_conversations (id, workspace_id, type, status, created_by, title)
		VALUES ($1, $2, 'group', 'active', $3, 'Equipe')`, favDM, favWS, favReader)
	exec(`INSERT INTO chat.dm_members (conversation_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')`, favDM, favReader)

	names := make(map[string]string, len(keptMessages))
	for i, row := range keptMessages {
		id := fmt.Sprintf("f1000000-0000-4000-8000-0000000001%02d", i)
		names[id] = row.name
		column := "channel_id"
		if row.place == favDM {
			column = "dm_conversation_id"
		}
		exec(`INSERT INTO chat.messages (id, workspace_id, `+column+`, sender_id, body_text, body_format)
			VALUES ($1, $2, $3, $4, $5, 'v3')`, id, favWS, row.place, row.author, row.body)
		exec(`INSERT INTO chat.message_favorites (user_id, message_id, created_at) VALUES ($1, $2, $3)`,
			favReader, id, time.Date(2026, 1, 5, 12, 0, 0, 0, time.UTC).Add(-time.Duration(i)*time.Minute))
		if row.file != "" {
			fileID := fmt.Sprintf("f1000000-0000-4000-8000-0000000002%02d", i)
			exec(`INSERT INTO files.attachments
					(id, workspace_id, uploader_id, destination_kind, `+strings.TrimPrefix(column, "dm_")+`,
					 original_filename, declared_mime, size_bytes, status, storage_provider, storage_object_key,
					 envelope_version, dek_wrap_version, wrapped_dek, kek_key_id, deleted_at)
				VALUES ($1::uuid, $2, $3, $4, $5, 'a.pdf', 'application/pdf', 1, 'pending_scan', 'seaweedfs', $1::uuid::text,
					1, 2, '\\x00', 'test', CASE WHEN $6 THEN now() END)`,
				fileID, favWS, row.author, map[bool]string{true: "dm", false: "channel"}[row.place == favDM], row.place,
				row.file == "removed")
			exec(`INSERT INTO chat.message_attachments (message_id, attachment_id) VALUES ($1, $2)`, id, fileID)
		}
		if row.set != "" {
			exec(`UPDATE chat.messages SET `+row.set+` WHERE id = $1`, id)
		}
	}
	return pool, names
}

// keptBy reads every page of `filter`, `limit` rows at a time.
func keptBy(t *testing.T, pool storage.Pool, names map[string]string, filter storage.FavoriteFilter, limit int) []string {
	t.Helper()
	found := []string{}
	var before *storage.MessageCursor
	for {
		page, err := storage.NewPGXFavoriteStore(pool).ListFavorites(t.Context(), storage.ListFavoritesInput{
			WorkspaceID: favWS, UserID: favReader, BeforeCursor: before, Filter: filter, Limit: limit,
		})
		if err != nil {
			t.Fatalf("ListFavorites: %v", err)
		}
		for _, favorite := range page.Favorites {
			found = append(found, names[favorite.Message.ID])
		}
		if page.NextCursor == nil {
			return found
		}
		before = page.NextCursor
	}
}

func expectKept(t *testing.T, pool storage.Pool, names map[string]string, filter storage.FavoriteFilter, want ...string) {
	t.Helper()
	// One row at a time as well: the cursor has to hold under the filter too.
	for _, limit := range []int{1, 2, 50} {
		if got := keptBy(t, pool, names, filter, limit); !slices.Equal(got, want) {
			t.Fatalf("limit %d: found %v, want %v", limit, got, want)
		}
	}
}

func TestFavoriteFilterPostgreSQL(t *testing.T) {
	pool, names := favoriteFilterFixture(t)
	words := func(words ...string) storage.FavoriteFilter { return storage.FavoriteFilter{Words: words} }

	for _, tc := range []struct {
		name   string
		filter storage.FavoriteFilter
		want   []string
	}{
		{"no filter lists what it always did", storage.FavoriteFilter{},
			[]string{"budget", "lunch", "percent", "mention", "gonefile", "deleted", "malicious"}},
		{"accents and case do not matter", words("ORCAMENTO", "liberia"), []string{"budget"}},
		{"nor when only the search has them", words("plánilha"), []string{"gonefile"}},
		{"part of a word is enough", words("almo"), []string{"lunch"}},
		{"the author's name", words("joao"), []string{"budget", "deleted", "malicious"}},
		{"author and text together", words("prado", "segue"), []string{"budget"}},
		{"every word must be there", words("segue", "almoço"), []string{}},
		{"wildcards are ordinary characters", words("%"), []string{"percent"}},
		{"escapes are not part of the text", words("a_b"), []string{"percent"}},
		{"nor are the ids behind mentions", words("0abc1234"), []string{}},
		{"a mention is found by its name", words("bia"), []string{"mention"}},
		{"withheld words cannot be guessed", words("segredo"), []string{}},
		{"channels", storage.FavoriteFilter{Kind: storage.FavoriteKindChannel},
			[]string{"budget", "percent", "gonefile", "deleted", "malicious"}},
		{"direct conversations and groups", storage.FavoriteFilter{Kind: storage.FavoriteKindDM}, []string{"lunch", "mention"}},
		{"a file that is still shown", storage.FavoriteFilter{WithAttachment: true}, []string{"budget", "mention"}},
		{"everything at once", storage.FavoriteFilter{
			Words: []string{"rita"}, Kind: storage.FavoriteKindDM, WithAttachment: true,
		}, []string{"mention"}},
	} {
		t.Run(tc.name, func(t *testing.T) { expectKept(t, pool, names, tc.filter, tc.want...) })
	}

	t.Run("access lost is lost to the search too", func(t *testing.T) {
		if _, err := pool.Exec(t.Context(),
			`DELETE FROM chat.dm_members WHERE conversation_id = $1`, favDM); err != nil {
			t.Fatal(err)
		}
		expectKept(t, pool, names, words("rita"), "percent", "gonefile")
	})
}
