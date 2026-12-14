package storage_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/nicrepository/nchat/services/search-service/internal/domain"
	"github.com/nicrepository/nchat/services/search-service/internal/service"
	"github.com/nicrepository/nchat/services/search-service/internal/storage"
)

// Issue #1303. Every spelling a person types for the same name finds the same
// things, and a recent message is found before older ones. The handler trims
// the query before it reaches the store, so these carry no outer whitespace.
var joaoSpellings = []string{"João", "Joao", "joao", "joão", "JOAO", "JoAo", "JOÃO"}

const (
	userJoao     = "a0000000-0000-4000-8000-0000000000aa"
	chReuniao    = "c0000000-0000-4000-8000-0000000000aa"
	groupAcao    = "d0000000-0000-4000-8000-0000000000aa"
	msgRecent    = "e0000000-0000-4000-8000-000000000001"
	msgRepeated  = "e0000000-0000-4000-8000-000000000002"
	msgPlain     = "e0000000-0000-4000-8000-000000000003"
	msgDeleted   = "e0000000-0000-4000-8000-000000000004"
	msgForbidden = "e0000000-0000-4000-8000-000000000005"
)

func seedAccentFixture(t *testing.T, conn *pgx.Conn) {
	t.Helper()
	ctx := t.Context()
	now := time.Now().UTC()
	statements := []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO auth.users (id, email, display_name, full_name, status) VALUES ($1, 'joao@x.test', 'joão', 'João Silva', 'active')`, []any{userJoao}},
		{`INSERT INTO chat.workspace_members (workspace_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')`, []any{workspaceID, userJoao}},
		{`INSERT INTO chat.channels (id, workspace_id, slug, display_name, type, status) VALUES ($1, $2, 'reuniao-geral', 'Reunião Geral', 'public', 'active')`, []any{chReuniao, workspaceID}},
		{`INSERT INTO chat.dm_conversations (id, workspace_id, type, title, created_by) VALUES ($1, $2, 'group', 'Ação Rápida', $3)`, []any{groupAcao, workspaceID, userA}},
		{`INSERT INTO chat.dm_members (conversation_id, user_id, status) VALUES ($1, $2, 'active'), ($1, $3, 'active')`, []any{groupAcao, userA, userB}},
		// Old and "more relevant": the name three times, a month ago.
		{`INSERT INTO chat.messages (id, workspace_id, channel_id, sender_id, body_text, created_at) VALUES ($1, $2, $3, $4, 'João, João e João fecharam o backup', $5)`,
			[]any{msgRepeated, workspaceID, chPublic, userB, now.Add(-30 * 24 * time.Hour)}},
		// Written without the accent, ten days ago.
		{`INSERT INTO chat.messages (id, workspace_id, channel_id, sender_id, body_text, created_at) VALUES ($1, $2, $3, $4, 'o joao revisou a pauta', $5)`,
			[]any{msgPlain, workspaceID, chPublic, userB, now.Add(-10 * 24 * time.Hour)}},
		// The recent one names him once.
		{`INSERT INTO chat.messages (id, workspace_id, channel_id, sender_id, body_text, created_at) VALUES ($1, $2, $3, $4, 'Falei com o JOÃO agora há pouco', $5)`,
			[]any{msgRecent, workspaceID, chPublic, userB, now.Add(-time.Minute)}},
		// Never a result: deleted, and a channel userA does not read.
		{`INSERT INTO chat.messages (id, workspace_id, channel_id, sender_id, body_text, status, deleted_at, created_at) VALUES ($1, $2, $3, $4, 'João apagado', 'deleted', now(), $5)`,
			[]any{msgDeleted, workspaceID, chPublic, userB, now}},
		{`INSERT INTO chat.messages (id, workspace_id, channel_id, sender_id, body_text, created_at) VALUES ($1, $2, $3, $4, 'segredo do João', $5)`,
			[]any{msgForbidden, workspaceID, chPrivB, userB, now}},
	}
	for _, s := range statements {
		if _, err := conn.Exec(ctx, s.sql, s.args...); err != nil {
			t.Fatalf("seed: %v\n%s", err, s.sql)
		}
	}
	seedAttachment(t, conn, msgPlain, "channel_id", chPublic, "Relatório-Técnico.pdf", "clean", false)
}

func TestSearchIgnoresAccentsAndCaseAndFindsRecentFirstPostgreSQL(t *testing.T) {
	conn := openSearchTestDatabase(t)
	seedSearchFixture(t, conn)
	seedAccentFixture(t, conn)
	store := storage.NewPGXSearchStore(conn)
	ctx := t.Context()

	t.Run("messages: every spelling finds the same messages, newest first", func(t *testing.T) {
		for _, q := range joaoSpellings {
			rows, err := store.Messages(ctx, userA, q, 50, domain.TimeCursor{})
			if err != nil {
				t.Fatal(err)
			}
			got := ids(rows, func(r domain.MessageResult) string { return r.ID })
			want := []string{msgRecent, msgPlain, msgRepeated}
			if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] || got[2] != want[2] {
				t.Fatalf("%q: got %v, want %v in this order", q, got, want)
			}
			// Recency, not score, decides: the repeated name scores higher.
			if rows[2].Score <= rows[0].Score {
				t.Fatalf("%q: fixture lost its point, scores %v", q, []float64{rows[0].Score, rows[2].Score})
			}
		}
	})

	t.Run("messages: pages newest first without repeating or skipping", func(t *testing.T) {
		svc := service.New(store)
		var seen []string
		cursor := ""
		for range 5 {
			page, err := svc.SearchMessages(ctx, userA, "joao", 1, cursor)
			if err != nil {
				t.Fatal(err)
			}
			for _, item := range page.Items {
				seen = append(seen, item.ID)
			}
			if page.NextCursor == "" {
				break
			}
			cursor = page.NextCursor
		}
		if len(seen) != 3 || seen[0] != msgRecent || seen[1] != msgPlain || seen[2] != msgRepeated {
			t.Fatalf("paged = %v", seen)
		}
	})

	t.Run("people, channels, groups and files ignore accents and case", func(t *testing.T) {
		for _, q := range joaoSpellings {
			users, err := store.Users(ctx, userA, q, 50, domain.NameCursor{})
			if err != nil {
				t.Fatal(err)
			}
			assertSameIDs(t, ids(users, func(r domain.UserResult) string { return r.ID }), userJoao)
		}
		for _, q := range []string{"reuniao", "REUNIÃO", "Reunião G", "reuniao-geral"} {
			channels, err := store.Channels(ctx, userA, q, 50, domain.NameCursor{})
			if err != nil {
				t.Fatal(err)
			}
			assertSameIDs(t, ids(channels, func(r domain.ChannelResult) string { return r.ID }), chReuniao)
		}
		for _, q := range []string{"acao", "AÇÃO", "Acao Rapida"} {
			groups, err := store.Groups(ctx, userA, q, 50, domain.NameCursor{})
			if err != nil {
				t.Fatal(err)
			}
			assertSameIDs(t, ids(groups, func(r domain.GroupResult) string { return r.ID }), groupAcao)
		}
		for _, q := range []string{"relatorio", "RELATÓRIO-tecnico"} {
			files, err := store.Files(ctx, userA, q, 50, domain.TimeCursor{})
			if err != nil {
				t.Fatal(err)
			}
			if len(files) != 1 || files[0].Filename != "Relatório-Técnico.pdf" {
				t.Fatalf("%q: files = %+v", q, files)
			}
		}
	})

	t.Run("LIKE wildcards in the query stay literal after folding", func(t *testing.T) {
		users, err := store.Users(ctx, userA, "jo%o", 50, domain.NameCursor{})
		if err != nil || len(users) != 0 {
			t.Fatalf("wildcard matched: %+v err=%v", users, err)
		}
	})

	// Blue/Green (#948): a search-service from before #1303 still reads
	// search_vector with its unfolded query, and the trigger keeps both vectors.
	t.Run("the previous vector is still maintained for the previous release", func(t *testing.T) {
		var previous, folded bool
		err := conn.QueryRow(ctx, `SELECT search_vector @@ plainto_tsquery('portuguese','João'),
 search_vector_unaccented @@ plainto_tsquery('portuguese', chat.search_fold('joao'))
 FROM chat.messages WHERE id=$1`, msgRecent).Scan(&previous, &folded)
		if err != nil || !previous || !folded {
			t.Fatalf("previous=%v folded=%v err=%v", previous, folded, err)
		}
		var cleared bool
		if err := conn.QueryRow(ctx, `SELECT search_vector IS NULL AND search_vector_unaccented IS NULL FROM chat.messages WHERE id=$1`,
			msgDeleted).Scan(&cleared); err != nil || !cleared {
			t.Fatalf("a deleted message kept a vector: %v err=%v", cleared, err)
		}
	})

	t.Run("an edit refreshes the folded vector", func(t *testing.T) {
		if _, err := conn.Exec(context.Background(), `UPDATE chat.messages SET body_text='pauta revisada' WHERE id=$1`, msgPlain); err != nil {
			t.Fatal(err)
		}
		rows, err := store.Messages(ctx, userA, "joao", 50, domain.TimeCursor{})
		if err != nil {
			t.Fatal(err)
		}
		for _, r := range rows {
			if r.ID == msgPlain {
				t.Fatal("an edited message still matches its old text")
			}
		}
	})
}
