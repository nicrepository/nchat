package storage_test

import (
	"context"
	"slices"
	"testing"

	"github.com/nicrepository/nchat/services/chat-service/internal/domain"
	"github.com/nicrepository/nchat/services/chat-service/internal/storage"
)

// Issue #1431: every people search finds a person by the beginning of any word of
// the name, whatever the case and the accents. They are asserted together because
// the rule used to be a copy in each, and the mention popup mixes two of them.
func TestPeopleSearchPostgreSQL_FindsAnyPartOfTheName(t *testing.T) {
	pool, ctx := addMembersPostgres(t)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}
	for id, name := range map[string]string{
		amActive1: "Ana Souza", amActive2: "João Araujo", amActive3: "Souzane 100%_Lima",
		amSuspended: "Souza Suspensa", amDeleted: "Souza Excluída", amForeignU: "Souza de Fora",
	} {
		exec(`UPDATE auth.users SET display_name = $2 WHERE id = $1`, id, name)
	}
	const group = "f1000000-0000-4000-8000-000000000041"
	exec(`INSERT INTO chat.dm_conversations (id, workspace_id, type, status, created_by) VALUES ($1, $2, 'group', 'active', $3)`, group, amWS, amAdmin)
	for _, id := range []string{amAdmin, amActive1, amActive2, amActive3} {
		exec(`INSERT INTO chat.dm_members (conversation_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')`, group, id)
		exec(`INSERT INTO chat.channel_members (channel_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING`, amGeneral, id)
	}
	addPrivateActorMembership(t, pool, ctx, amAdmin)
	exec(`INSERT INTO chat.dm_members (conversation_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')`, amGroup, amAdmin)
	exec(`DELETE FROM chat.dm_members WHERE conversation_id = $1 AND user_id = $2`, amGroup, amActive1)

	members, dms, meetings := storage.NewPGXMemberStore(pool), storage.NewPGXDMStore(pool), storage.NewPGXMeetingStore(pool)
	searches := map[string]func(context.Context, string) ([]string, error){
		"new conversation": func(ctx context.Context, q string) ([]string, error) {
			got, err := members.SearchDMCandidates(ctx, amWS, amAdmin, q, 20)
			return candidateNames(got), err
		},
		"add to a channel": func(ctx context.Context, q string) ([]string, error) {
			got, err := members.SearchChannelMemberCandidates(ctx, amWS, amPrivate, amAdmin, q, 20)
			return candidateNames(got), err
		},
		"add to a group": func(ctx context.Context, q string) ([]string, error) {
			got, err := dms.SearchGroupParticipantCandidates(ctx, amWS, amGroup, amAdmin, q, 20)
			return candidateNames(got), err
		},
		"mention in a channel": func(ctx context.Context, q string) ([]string, error) {
			got, err := members.SearchChannelMembers(ctx, amWS, amGeneral, q, 20)
			return mentionNames(got), err
		},
		"mention in a group": func(ctx context.Context, q string) ([]string, error) {
			got, err := members.SearchDMConversationMembers(ctx, amWS, group, amAdmin, q, 20)
			return mentionNames(got), err
		},
		"meeting": func(ctx context.Context, q string) ([]string, error) {
			page, err := meetings.ListMeetingCandidates(ctx, storage.MeetingCandidateScope{
				WorkspaceID: amWS, ActorID: amAdmin,
				Conversation: domain.MeetingConversation{Kind: domain.MeetingConversationDM, ID: group},
			}, storage.MeetingPageQuery{Search: q})
			names := make([]string, 0, len(page.Items))
			for _, item := range page.Items {
				names = append(names, item.DisplayName)
			}
			return names, err
		},
	}
	for name, search := range searches {
		for query, want := range map[string][]string{
			"souza":  {"Souzane 100%_Lima", "Ana Souza"}, // who is called that comes first
			"SOUZA":  {"Souzane 100%_Lima", "Ana Souza"},
			"araújo": {"João Araujo"},
			"joao":   {"João Araujo"},
			"ana s":  {"Ana Souza"},
			"uza":    {}, // the middle of a word is not a name
			"%":      {}, // nor is a wildcard one
			"100%_":  {"Souzane 100%_Lima"},
		} {
			got, err := search(ctx, query)
			if err != nil {
				t.Fatalf("%s %q: %v", name, query, err)
			}
			if name == "meeting" { // paged by id: only what it finds is compared
				slices.Sort(got)
				want = slices.Sorted(slices.Values(want))
			}
			if !slices.Equal(got, want) {
				t.Errorf("%s %q = %q, want %q", name, query, got, want)
			}
		}
	}

	everyone, err := members.SearchDMCandidates(ctx, amWS, amAdmin, "", 20)
	if want := []string{"Ana Souza", "João Araujo", "Souzane 100%_Lima"}; err != nil || !slices.Equal(candidateNames(everyone), want) {
		t.Errorf("nothing typed = %q (%v), want %q", candidateNames(everyone), err, want)
	}
}

func candidateNames(candidates []domain.DMCandidate) []string {
	names := make([]string, 0, len(candidates))
	for _, candidate := range candidates {
		names = append(names, candidate.DisplayName)
	}
	return names
}

func mentionNames(candidates []domain.MentionCandidate) []string {
	names := make([]string, 0, len(candidates))
	for _, candidate := range candidates {
		names = append(names, candidate.Label)
	}
	return names
}
