package domain

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestWebhookActorCanManage(t *testing.T) {
	tests := []struct {
		name  string
		actor WebhookActor
		want  bool
	}{
		{"workspace owner", WebhookActor{Kind: WebhookConversationPublicChannel, WorkspaceRole: WorkspaceRoleOwner}, true},
		{"workspace admin", WebhookActor{Kind: WebhookConversationGroup, WorkspaceRole: WorkspaceRoleAdmin}, true},
		{"channel moderator", WebhookActor{Kind: WebhookConversationPrivateChannel, WorkspaceRole: WorkspaceRoleMember, ChannelRole: ChannelRoleModerator}, true},
		{"creator", WebhookActor{Kind: WebhookConversationGroup, WorkspaceRole: WorkspaceRoleMember, IsCreator: true}, true},
		{"conversation owner", WebhookActor{Kind: WebhookConversationGroup, WorkspaceRole: WorkspaceRoleMember, ConversationRole: ConversationOwner}, true},
		{"conversation admin", WebhookActor{Kind: WebhookConversationPrivateChannel, WorkspaceRole: WorkspaceRoleMember, ConversationRole: ConversationAdmin}, true},
		{"plain member", WebhookActor{Kind: WebhookConversationPublicChannel, WorkspaceRole: WorkspaceRoleMember, ChannelRole: ChannelRoleMember, ConversationRole: ConversationMember}, false},
		{"guest", WebhookActor{Kind: WebhookConversationPrivateChannel, WorkspaceRole: WorkspaceRoleGuest}, false},
		{"workspace moderator is not a channel manager", WebhookActor{Kind: WebhookConversationPublicChannel, WorkspaceRole: WorkspaceRoleModerator}, false},
		{"direct participant", WebhookActor{Kind: WebhookConversationDirect, WorkspaceRole: WorkspaceRoleGuest}, true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := tt.actor.CanManage(); got != tt.want {
				t.Fatalf("CanManage() = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestWebhookActorDirectMessageRules(t *testing.T) {
	author := WebhookActor{UserID: "a", Kind: WebhookConversationDirect}
	other := WebhookActor{UserID: "b", Kind: WebhookConversationDirect}
	hook := ConversationWebhook{CreatedBy: "a"}

	if !author.CanChange(hook) || other.CanChange(hook) {
		t.Fatal("only the author of a direct-message webhook may change it")
	}
	if author.CanDecideConsent(hook) || !other.CanDecideConsent(hook) {
		t.Fatal("only the other participant may decide consent")
	}
	if author.InitialConsent() != WebhookConsentPending {
		t.Fatal("a direct-message webhook starts pending")
	}
	channel := WebhookActor{UserID: "a", Kind: WebhookConversationGroup, WorkspaceRole: WorkspaceRoleAdmin}
	if channel.InitialConsent() != WebhookConsentNotRequired || channel.CanDecideConsent(ConversationWebhook{CreatedBy: "z"}) {
		t.Fatal("consent applies to direct messages only")
	}
	if !channel.CanChange(ConversationWebhook{CreatedBy: "z"}) {
		t.Fatal("a manager of a group may change any of its webhooks")
	}
}

func TestConsentAfterChange(t *testing.T) {
	tests := []struct {
		current WebhookConsentStatus
		changed bool
		want    WebhookConsentStatus
	}{
		{WebhookConsentNotRequired, true, WebhookConsentNotRequired},
		{WebhookConsentApproved, false, WebhookConsentApproved},
		{WebhookConsentApproved, true, WebhookConsentPending},
		{WebhookConsentRevoked, true, WebhookConsentPending},
		{WebhookConsentPending, false, WebhookConsentPending},
	}
	for _, tt := range tests {
		if got := ConsentAfterChange(tt.current, tt.changed); got != tt.want {
			t.Errorf("ConsentAfterChange(%s,%v) = %s, want %s", tt.current, tt.changed, got, tt.want)
		}
	}
}

func TestWebhookDelivering(t *testing.T) {
	ok := ConversationWebhook{Enabled: true, Health: WebhookHealthActive, ConsentStatus: WebhookConsentNotRequired}
	if !ok.Delivering() {
		t.Fatal("enabled, healthy webhook must deliver")
	}
	for name, hook := range map[string]ConversationWebhook{
		"disabled":      {Enabled: false, Health: WebhookHealthActive, ConsentStatus: WebhookConsentNotRequired},
		"auto disabled": {Enabled: true, Health: WebhookHealthAutoDisabled, ConsentStatus: WebhookConsentNotRequired},
		"pending":       {Enabled: true, Health: WebhookHealthActive, ConsentStatus: WebhookConsentPending},
		"revoked":       {Enabled: true, Health: WebhookHealthActive, ConsentStatus: WebhookConsentRevoked},
	} {
		if hook.Delivering() {
			t.Errorf("%s webhook must not deliver", name)
		}
	}
	failing := ConversationWebhook{Enabled: true, Health: WebhookHealthFailing, ConsentStatus: WebhookConsentApproved}
	if !failing.Delivering() {
		t.Fatal("a failing webhook keeps trying until it is auto-disabled")
	}
}

func TestNormalizeWebhookName(t *testing.T) {
	got, err := NormalizeWebhookName("  CI/CD  ")
	if err != nil || got != "CI/CD" {
		t.Fatalf("got %q, %v", got, err)
	}
	for _, bad := range []string{"", "   ", strings.Repeat("a", 81), "line\nbreak", "bell\x07"} {
		if _, err := NormalizeWebhookName(bad); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("%q must be refused, got %v", bad, err)
		}
	}
	if _, err := NormalizeWebhookName(strings.Repeat("é", 80)); err != nil {
		t.Fatalf("80 runes must be accepted: %v", err)
	}
}

func TestNormalizeWebhookAvatarURL(t *testing.T) {
	if got, err := NormalizeWebhookAvatarURL("  "); err != nil || got != "" {
		t.Fatalf("empty avatar is allowed, got %q %v", got, err)
	}
	if got, err := NormalizeWebhookAvatarURL("https://cdn.example.com/a.png"); err != nil || got == "" {
		t.Fatalf("https avatar must pass: %v", err)
	}
	for _, bad := range []string{
		"http://cdn.example.com/a.png", "javascript:alert(1)", "https://u:p@cdn.example.com/a.png",
		"https:///a.png", "//cdn.example.com/a.png", "https://x.example/" + strings.Repeat("a", 520),
	} {
		if _, err := NormalizeWebhookAvatarURL(bad); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("%q must be refused, got %v", bad, err)
		}
	}
}

func TestNormalizeWebhookTargetURLText(t *testing.T) {
	if _, err := NormalizeWebhookTargetURLText(" "); !errors.Is(err, ErrInvalidInput) {
		t.Fatal("empty target must be refused")
	}
	if _, err := NormalizeWebhookTargetURLText("https://x.example/" + strings.Repeat("a", 2100)); !errors.Is(err, ErrInvalidInput) {
		t.Fatal("oversized target must be refused")
	}
	if got, err := NormalizeWebhookTargetURLText(" https://x.example/h "); err != nil || got != "https://x.example/h" {
		t.Fatalf("got %q %v", got, err)
	}
}

func TestNormalizeWebhookEvents(t *testing.T) {
	got, err := NormalizeWebhookEvents([]string{"reaction.added", "message.created", "message.created", " member.added "})
	if err != nil {
		t.Fatal(err)
	}
	want := []WebhookEventType{WebhookEventMemberAdded, WebhookEventMessageCreated, WebhookEventReactionAdded}
	if !SameWebhookEvents(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for _, bad := range [][]string{nil, {}, {"nope"}, {"webhook.test"}, {"message.created", ""}} {
		if _, err := NormalizeWebhookEvents(bad); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("%v must be refused, got %v", bad, err)
		}
	}
	if SameWebhookEvents(want, want[:2]) || SameWebhookEvents(want, []WebhookEventType{WebhookEventMemberAdded, WebhookEventMessageCreated, WebhookEventMessageUpdated}) {
		t.Fatal("different subscriptions must not compare equal")
	}
}

func TestNormalizeWebhookIncoming(t *testing.T) {
	got, err := NormalizeWebhookIncoming("  hello ", " deploy-1 ", map[string]string{" source ": "ci"})
	if err != nil {
		t.Fatal(err)
	}
	if got.Text != "hello" || got.ExternalID != "deploy-1" || got.Metadata["source"] != "ci" {
		t.Fatalf("unexpected normalization: %+v", got)
	}

	tooManyKeys := map[string]string{}
	for i := 0; i <= MaxWebhookMetadataKeys; i++ {
		tooManyKeys[string(rune('a'+i))] = "v"
	}
	cases := map[string]struct {
		text, ext string
		meta      map[string]string
	}{
		"empty text":    {text: "  "},
		"huge text":     {text: strings.Repeat("x", MaxWebhookIncomingTextRunes+1)},
		"long external": {text: "x", ext: strings.Repeat("e", 129)},
		"too many keys": {text: "x", meta: tooManyKeys},
		"empty key":     {text: "x", meta: map[string]string{" ": "v"}},
		"long value":    {text: "x", meta: map[string]string{"k": strings.Repeat("v", MaxWebhookMetadataValueRunes+1)}},
		"long key":      {text: "x", meta: map[string]string{strings.Repeat("k", 41): "v"}},
	}
	for name, tc := range cases {
		if _, err := NormalizeWebhookIncoming(tc.text, tc.ext, tc.meta); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("%s must be refused, got %v", name, err)
		}
	}
	if _, err := NormalizeWebhookIncoming(strings.Repeat("é", MaxWebhookIncomingTextRunes), "", nil); err != nil {
		t.Fatalf("text at the limit must pass: %v", err)
	}
}

func TestClassifyWebhookStatus(t *testing.T) {
	tests := map[int]WebhookOutcome{
		0: WebhookOutcomeRetry, 200: WebhookOutcomeDelivered, 204: WebhookOutcomeDelivered,
		299: WebhookOutcomeDelivered, 301: WebhookOutcomePermanent, 302: WebhookOutcomePermanent,
		400: WebhookOutcomePermanent, 401: WebhookOutcomePermanent, 404: WebhookOutcomePermanent,
		408: WebhookOutcomeRetry, 410: WebhookOutcomePermanent, 429: WebhookOutcomeRetry,
		500: WebhookOutcomeRetry, 503: WebhookOutcomeRetry,
	}
	for status, want := range tests {
		if got := ClassifyWebhookStatus(status); got != want {
			t.Errorf("status %d = %v, want %v", status, got, want)
		}
	}
}

func TestNextWebhookRetryDelay(t *testing.T) {
	mid := 0.5
	steps := []time.Duration{30 * time.Second, time.Minute, 2 * time.Minute, 4 * time.Minute}
	for i, want := range steps {
		if got := NextWebhookRetryDelay(i+1, mid); got != want {
			t.Errorf("attempt %d at mid jitter = %v, want %v", i+1, got, want)
		}
	}
	if got := NextWebhookRetryDelay(0, mid); got != 30*time.Second {
		t.Errorf("attempt below 1 is treated as the first, got %v", got)
	}
	if got := NextWebhookRetryDelay(40, mid); got != time.Hour {
		t.Errorf("delay must cap at one hour, got %v", got)
	}
	low, high := NextWebhookRetryDelay(1, 0), NextWebhookRetryDelay(1, 1)
	if low != 24*time.Second || high >= 36*time.Second+time.Millisecond || high < 35*time.Second {
		t.Errorf("jitter bounds wrong: %v .. %v", low, high)
	}
	if NextWebhookRetryDelay(1, -3) != low || NextWebhookRetryDelay(1, 9) != high {
		t.Error("out-of-range jitter must clamp")
	}
}

func TestWebhookHealthAfter(t *testing.T) {
	if WebhookHealthAfter(0) != WebhookHealthActive ||
		WebhookHealthAfter(1) != WebhookHealthFailing ||
		WebhookHealthAfter(WebhookAutoDisableFailures-1) != WebhookHealthFailing ||
		WebhookHealthAfter(WebhookAutoDisableFailures) != WebhookHealthAutoDisabled {
		t.Fatal("health thresholds are wrong")
	}
}

func TestWebhookTarget(t *testing.T) {
	channel := WebhookTarget{WorkspaceID: "w", ChannelID: "c"}
	dm := WebhookTarget{WorkspaceID: "w", DMConversationID: "d"}
	if channel.Type() != "channel" || channel.ID() != "c" || dm.Type() != "dm" || dm.ID() != "d" {
		t.Fatal("target type/id mismatch")
	}
	hook := ConversationWebhook{Events: []WebhookEventType{WebhookEventMessageCreated}}
	if !hook.Subscribes(WebhookEventMessageCreated) || hook.Subscribes(WebhookEventMemberAdded) {
		t.Fatal("Subscribes mismatch")
	}
}
