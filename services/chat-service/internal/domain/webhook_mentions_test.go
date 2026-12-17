package domain

import (
	"fmt"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestResolveWebhookMentions(t *testing.T) {
	aliceID := "11111111-1111-4111-8111-111111111111"
	bobID := "22222222-2222-4222-8222-222222222222"
	outsiderID := "33333333-3333-4333-8333-333333333333"
	nilID := uuid.Nil.String()

	members := map[string]string{
		aliceID: "Alice [Dev]",
		bobID:   "Bob",
	}

	t.Run("rewrites spoofed label to current display name and preserves valid token", func(t *testing.T) {
		input := "Oi @[Admin Fake](mention:user:" + aliceID + "), confira!"
		got, validated, hasAll := ResolveWebhookMentions(input, members, false, MaxWebhookMentionsPerMessage)
		want := `Oi @[Alice \[Dev\]](mention:user:` + aliceID + `), confira!`
		if got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
		if hasAll || len(validated) != 1 || validated[0] != (WebhookMention{Type: "user", ID: aliceID, Label: "Alice [Dev]"}) {
			t.Fatalf("unexpected validated=%+v hasAll=%v", validated, hasAll)
		}
	})

	t.Run("degrades non-member, malformed, channel, and forged-all markers to plain @label", func(t *testing.T) {
		input := strings.Join([]string{
			"@[Fora](mention:user:" + outsiderID + ")",
			"@[Invalido](mention:user:not-a-uuid)",
			"@[Canal](mention:channel:" + bobID + ")",
			"@[FalsoAll](mention:all:" + bobID + ")",
			"@[SemFechamento](mention:role:admin)",
		}, " ")
		got, validated, hasAll := ResolveWebhookMentions(input, members, true, MaxWebhookMentionsPerMessage)
		want := "@Fora @Invalido @Canal @FalsoAll @SemFechamento"
		if got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
		if hasAll || len(validated) != 0 {
			t.Fatalf("expected zero validated mentions, got %+v hasAll=%v", validated, hasAll)
		}
	})

	t.Run("@all requires allowAll permission and rewrites label to all", func(t *testing.T) {
		input := "Alerta @[Equipe](mention:all:" + nilID + ")"
		deniedText, deniedMentions, deniedAll := ResolveWebhookMentions(input, members, false, MaxWebhookMentionsPerMessage)
		if deniedText != "Alerta @Equipe" || deniedAll || len(deniedMentions) != 0 {
			t.Fatalf("denied @all failed: text=%q mentions=%+v all=%v", deniedText, deniedMentions, deniedAll)
		}

		allowedText, allowedMentions, allowedAll := ResolveWebhookMentions(input, members, true, MaxWebhookMentionsPerMessage)
		if allowedText != "Alerta @[all](mention:all:"+nilID+")" || !allowedAll || len(allowedMentions) != 1 {
			t.Fatalf("allowed @all failed: text=%q mentions=%+v all=%v", allowedText, allowedMentions, allowedAll)
		}
		if allowedMentions[0] != (WebhookMention{Type: "all", ID: nilID, Label: "all"}) {
			t.Fatalf("unexpected all mention: %+v", allowedMentions[0])
		}
	})

	t.Run("enforces max distinct mentions cap and deduplicates repeated user", func(t *testing.T) {
		manyMembers := make(map[string]string, 12)
		var parts []string
		for i := 1; i <= 12; i++ {
			id := fmt.Sprintf("11111111-1111-4111-8111-%012d", i)
			manyMembers[id] = fmt.Sprintf("User %d", i)
			parts = append(parts, fmt.Sprintf("@[Fake %d](mention:user:%s)", i, id))
		}
		// Repeat user 1 again after the cap — should still resolve because already accepted.
		parts = append(parts, "@[Again](mention:user:11111111-1111-4111-8111-000000000001)")
		got, validated, _ := ResolveWebhookMentions(strings.Join(parts, " "), manyMembers, false, MaxWebhookMentionsPerMessage)
		if len(validated) != MaxWebhookMentionsPerMessage {
			t.Fatalf("got %d validated, want %d", len(validated), MaxWebhookMentionsPerMessage)
		}
		if !strings.Contains(got, "@Fake 11") || !strings.Contains(got, "@Fake 12") {
			t.Fatalf("expected mentions past cap to degrade to plain text: %q", got)
		}
		if strings.Contains(got, "000000000011)") || strings.Contains(got, "000000000012)") {
			t.Fatalf("raw mention marker past cap leaked: %q", got)
		}
		if !strings.Contains(got, "@[User 1](mention:user:11111111-1111-4111-8111-000000000001)") {
			t.Fatalf("expected accepted user repeat to stay valid: %q", got)
		}
	})

	t.Run("ignores escaped backslash-at literal and preserves markdown links", func(t *testing.T) {
		input := `\@\[Nao\](mention:user:` + aliceID + `) e [Doc](https://example.com)`
		got, validated, _ := ResolveWebhookMentions(input, members, true, MaxWebhookMentionsPerMessage)
		if got != input || len(validated) != 0 {
			t.Fatalf("escaped/markdown altered: got=%q validated=%+v", got, validated)
		}
	})

	t.Run("ExtractCandidateWebhookMentionUserIDs returns unique valid user UUIDs", func(t *testing.T) {
		input := "@[A](mention:user:" + strings.ToUpper(aliceID) + ") @[A2](mention:user:" + aliceID + ") @[All](mention:all:" + nilID + ") @[Bad](mention:user:xyz)"
		ids := ExtractCandidateWebhookMentionUserIDs(input)
		if len(ids) != 1 || ids[0] != aliceID {
			t.Fatalf("ExtractCandidateWebhookMentionUserIDs = %+v, want [%s]", ids, aliceID)
		}
	})
}
