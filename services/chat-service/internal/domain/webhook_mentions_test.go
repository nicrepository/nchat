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

	dir := WebhookMentionDirectory{
		ByUserID: map[string]string{
			aliceID: "Alice [Dev]",
			bobID:   "Bob",
		},
		ByEmail: map[string]WebhookMentionMember{
			"alice@empresa.com": {UserID: aliceID, DisplayName: "Alice [Dev]"},
			"bob@empresa.com":   {UserID: bobID, DisplayName: "Bob"},
			"bad@empresa.com":   {UserID: "not-a-uuid", DisplayName: "Bad UUID"},
			"empty@empresa.com": {UserID: outsiderID, DisplayName: "   "},
		},
	}

	t.Run("rewrites spoofed label to current display name and preserves valid token", func(t *testing.T) {
		input := "Oi @[Admin Fake](mention:user:" + aliceID + "), confira!"
		got, validated, hasAll := ResolveWebhookMentions(input, dir, false, MaxWebhookMentionsPerMessage)
		want := `Oi @[Alice \[Dev\]](mention:user:` + aliceID + `), confira!`
		if got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
		if hasAll || len(validated) != 1 || validated[0] != (WebhookMention{Type: "user", ID: aliceID, Label: "Alice [Dev]"}) {
			t.Fatalf("unexpected validated=%+v hasAll=%v", validated, hasAll)
		}
	})

	t.Run("resolves email mentions case-insensitively with spoofed or empty label", func(t *testing.T) {
		input := "Oi @[Fake](mention:email:Alice@Empresa.COM) e @[](mention:email:  bob@empresa.com  )!"
		got, validated, hasAll := ResolveWebhookMentions(input, dir, false, MaxWebhookMentionsPerMessage)
		want := `Oi @[Alice \[Dev\]](mention:user:` + aliceID + `) e @[Bob](mention:user:` + bobID + `)!`
		if got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
		if hasAll || len(validated) != 2 {
			t.Fatalf("unexpected validated=%+v hasAll=%v", validated, hasAll)
		}
		if strings.Contains(got, "mention:email:") || strings.Contains(strings.ToLower(got), "@empresa.com") {
			t.Fatalf("email leaked in rewritten body: %q", got)
		}
	})

	t.Run("degrades unresolved, malformed, or email-labeled email mentions without leaking full email", func(t *testing.T) {
		input := strings.Join([]string{
			"@[](mention:email:outsider@empresa.com)",
			"@[fora@empresa.com](mention:email:fora@empresa.com)",
			"@[Carlos](mention:email:carlos@empresa.com)",
			"@[](mention:email:not-an-email)",
			"@[x@empresa.com](mention:email:invalid)",
			"@[](mention:email:bad@empresa.com)",
			"@[](mention:email:empty@empresa.com)",
		}, " ")
		got, validated, hasAll := ResolveWebhookMentions(input, dir, true, MaxWebhookMentionsPerMessage)
		want := "@outsider @fora @Carlos  @x @bad @empty"
		if got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
		if hasAll || len(validated) != 0 {
			t.Fatalf("expected zero validated mentions, got %+v hasAll=%v", validated, hasAll)
		}
		if strings.Contains(got, "mention:email:") || strings.Contains(got, "@empresa.com") {
			t.Fatalf("full email or marker leaked: %q", got)
		}
	})

	t.Run("deduplicates email mentions across casing and mixed UUID+email", func(t *testing.T) {
		input := "@[A1](mention:email:ALICE@empresa.com) @[A2](mention:email:alice@EMPRESA.com) @[A3](mention:user:" + aliceID + ")"
		got, validated, hasAll := ResolveWebhookMentions(input, dir, false, MaxWebhookMentionsPerMessage)
		token := `@[Alice \[Dev\]](mention:user:` + aliceID + `)`
		want := strings.Join([]string{token, token, token}, " ")
		if got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
		if hasAll || len(validated) != 1 || validated[0].ID != aliceID {
			t.Fatalf("expected single deduplicated mention, got %+v hasAll=%v", validated, hasAll)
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
		got, validated, hasAll := ResolveWebhookMentions(input, dir, true, MaxWebhookMentionsPerMessage)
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
		deniedText, deniedMentions, deniedAll := ResolveWebhookMentions(input, dir, false, MaxWebhookMentionsPerMessage)
		if deniedText != "Alerta @Equipe" || deniedAll || len(deniedMentions) != 0 {
			t.Fatalf("denied @all failed: text=%q mentions=%+v all=%v", deniedText, deniedMentions, deniedAll)
		}

		allowedText, allowedMentions, allowedAll := ResolveWebhookMentions(input, dir, true, MaxWebhookMentionsPerMessage)
		if allowedText != "Alerta @[all](mention:all:"+nilID+")" || !allowedAll || len(allowedMentions) != 1 {
			t.Fatalf("allowed @all failed: text=%q mentions=%+v all=%v", allowedText, allowedMentions, allowedAll)
		}
		if allowedMentions[0] != (WebhookMention{Type: "all", ID: nilID, Label: "all"}) {
			t.Fatalf("unexpected all mention: %+v", allowedMentions[0])
		}
	})

	t.Run("shares max distinct mentions cap across UUID and email mentions", func(t *testing.T) {
		manyDir := WebhookMentionDirectory{
			ByUserID: make(map[string]string, 6),
			ByEmail:  make(map[string]WebhookMentionMember, 6),
		}
		var parts []string
		for i := 1; i <= 6; i++ {
			id := fmt.Sprintf("11111111-1111-4111-8111-%012d", i)
			manyDir.ByUserID[id] = fmt.Sprintf("User %d", i)
			parts = append(parts, fmt.Sprintf("@[Fake %d](mention:user:%s)", i, id))
		}
		for i := 7; i <= 12; i++ {
			id := fmt.Sprintf("11111111-1111-4111-8111-%012d", i)
			email := fmt.Sprintf("u%d@empresa.com", i)
			manyDir.ByEmail[email] = WebhookMentionMember{UserID: id, DisplayName: fmt.Sprintf("User %d", i)}
			parts = append(parts, fmt.Sprintf("@[](mention:email:%s)", email))
		}
		// Repeat user 1 again after the cap — should still resolve because already accepted.
		parts = append(parts, "@[Again](mention:user:11111111-1111-4111-8111-000000000001)")
		got, validated, _ := ResolveWebhookMentions(strings.Join(parts, " "), manyDir, false, MaxWebhookMentionsPerMessage)
		if len(validated) != MaxWebhookMentionsPerMessage {
			t.Fatalf("got %d validated, want %d", len(validated), MaxWebhookMentionsPerMessage)
		}
		if !strings.Contains(got, "@u11") || !strings.Contains(got, "@u12") {
			t.Fatalf("expected email mentions past cap to degrade to @local: %q", got)
		}
		if strings.Contains(got, "mention:email:") || strings.Contains(got, "@empresa.com") {
			t.Fatalf("raw email marker or domain leaked past cap: %q", got)
		}
		if !strings.Contains(got, "@[User 1](mention:user:11111111-1111-4111-8111-000000000001)") {
			t.Fatalf("expected accepted user repeat to stay valid: %q", got)
		}
	})

	t.Run("ignores escaped backslash-at literal, empty user/all labels, and preserves markdown links", func(t *testing.T) {
		input := `\@\[Nao\](mention:user:` + aliceID + `) \@\[Nao\](mention:email:alice@empresa.com) @[](mention:user:` + aliceID + `) @[ ](mention:email: ) e [Doc](https://example.com)`
		got, validated, _ := ResolveWebhookMentions(input, dir, true, MaxWebhookMentionsPerMessage)
		if got != input || len(validated) != 0 {
			t.Fatalf("escaped/markdown altered: got=%q validated=%+v", got, validated)
		}
	})

	t.Run("ExtractWebhookMentionCandidates deduplicates, validates, and caps candidates", func(t *testing.T) {
		var parts []string
		for i := 1; i <= MaxWebhookMentionCandidates+5; i++ {
			id := fmt.Sprintf("11111111-1111-4111-8111-%012d", i)
			parts = append(parts, fmt.Sprintf("@[U%d](mention:user:%s)", i, strings.ToUpper(id)))
			parts = append(parts, fmt.Sprintf("@[](mention:email:U%d@Empresa.COM)", i))
		}
		// Duplicates and malformed entries.
		parts = append(parts,
			"@[Dup](mention:user:11111111-1111-4111-8111-000000000001)",
			"@[DupE](mention:email:u1@empresa.com)",
			"@[All](mention:all:"+nilID+")",
			"@[BadID](mention:user:xyz)",
			"@[NoAt](mention:email:invalid)",
			"@[TwoAt](mention:email:a@b@c.com)",
			"@[NoDot](mention:email:a@localhost)",
			"@[DotStart](mention:email:a@.b.com)",
			"@[DotEnd](mention:email:a@b.com.)",
			"@[EmptyLabel](mention:email:a@b..com)",
			"@[Space](mention:email:a b@c.com)",
			"@[Bracket](mention:email:a[b]@c.com)",
			"@[Ctrl](mention:email:a\x00b@c.com)",
			"@[LongLocal](mention:email:"+strings.Repeat("a", 65)+"@c.com)",
			"@[LongEmail](mention:email:"+strings.Repeat("a", 60)+"@"+strings.Repeat("b", 200)+".com)",
		)
		candidates := ExtractWebhookMentionCandidates(strings.Join(parts, " "))
		if len(candidates.UserIDs) != MaxWebhookMentionCandidates {
			t.Fatalf("len(UserIDs) = %d, want %d", len(candidates.UserIDs), MaxWebhookMentionCandidates)
		}
		if len(candidates.Emails) != MaxWebhookMentionCandidates {
			t.Fatalf("len(Emails) = %d, want %d", len(candidates.Emails), MaxWebhookMentionCandidates)
		}
		if candidates.UserIDs[0] != "11111111-1111-4111-8111-000000000001" {
			t.Fatalf("expected lowercased canonical UUID, got %q", candidates.UserIDs[0])
		}
		if candidates.Emails[0] != "u1@empresa.com" {
			t.Fatalf("expected lowercased email, got %q", candidates.Emails[0])
		}
	})

	t.Run("ExtractWebhookMentionCandidates ignores invalid email formats when below cap", func(t *testing.T) {
		bad := []string{
			"@[](mention:email:no-at)",
			"@[](mention:email:@domain.com)",
			"@[](mention:email:local@)",
			"@[](mention:email:a@b@c.com)",
			"@[](mention:email:a@nodot)",
			"@[](mention:email:a@.domain.com)",
			"@[](mention:email:a@domain.com.)",
			"@[](mention:email:a@dom..ain.com)",
			"@[](mention:email:has space@domain.com)",
			"@[](mention:email:bad[char]@domain.com)",
			"@[](mention:email:bad\tchar@domain.com)",
			"@[](mention:email:" + strings.Repeat("a", 65) + "@domain.com)",
			"@[](mention:email:" + strings.Repeat("a", 60) + "@" + strings.Repeat("b", 200) + ".com)",
		}
		candidates := ExtractWebhookMentionCandidates(strings.Join(bad, " "))
		if len(candidates.Emails) != 0 {
			t.Fatalf("expected zero valid emails, got %+v", candidates.Emails)
		}
		// Valid duplicate still deduplicates below cap.
		dups := ExtractWebhookMentionCandidates("@[](mention:email:Ana@Empresa.COM) @[](mention:email:ana@empresa.com)")
		if len(dups.Emails) != 1 || dups.Emails[0] != "ana@empresa.com" {
			t.Fatalf("expected single deduped email, got %+v", dups.Emails)
		}
	})
}
