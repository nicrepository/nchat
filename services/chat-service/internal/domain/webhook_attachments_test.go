package domain

import (
	"errors"
	"strings"
	"testing"
)

func TestNormalizeWebhookIncomingV1_AttachmentsAndFallback(t *testing.T) {
	t.Run("rich card without text synthesizes fallback", func(t *testing.T) {
		msg, err := NormalizeWebhookIncomingV1("", "", "evt-1", nil, []WebhookAttachment{
			{
				Type:        "card",
				Title:       "  Deploy prod ",
				Severity:    "SUCCESS",
				Description: "Release v1.2.3\r\nOk",
				Fields: []WebhookAttachmentField{
					{Label: " Env ", Value: " production "},
				},
				Actions: []WebhookAttachmentAction{
					{Type: "link", Label: " Ver logs ", URL: "https://ci.example.com/runs/42"},
				},
				Footer: " Pipeline #42 ",
			},
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if msg.SchemaVersion != WebhookSchemaVersionV1 {
			t.Fatalf("schema version = %q", msg.SchemaVersion)
		}
		if !strings.Contains(msg.Text, "**Deploy prod**") || !strings.Contains(msg.Text, "Release v1.2.3\nOk") {
			t.Fatalf("unexpected synthesized fallback text: %q", msg.Text)
		}
		if len(msg.Attachments) != 1 {
			t.Fatalf("attachments len = %d", len(msg.Attachments))
		}
		card := msg.Attachments[0]
		if card.Severity != WebhookSeveritySuccess || card.Title != "Deploy prod" || card.Footer != "Pipeline #42" {
			t.Fatalf("unexpected normalized card: %+v", card)
		}
		if card.Fields[0].Label != "Env" || card.Fields[0].Value != "production" {
			t.Fatalf("unexpected normalized field: %+v", card.Fields[0])
		}
		if card.Actions[0].Label != "Ver logs" || card.Actions[0].URL != "https://ci.example.com/runs/42" {
			t.Fatalf("unexpected normalized action: %+v", card.Actions[0])
		}
	})

	t.Run("default severity and schema version", func(t *testing.T) {
		msg, err := NormalizeWebhookIncomingV1("1", "Texto explicito", "", nil, []WebhookAttachment{
			{Type: "card", Description: "Sem titulo"},
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if msg.Text != "Texto explicito" || msg.Attachments[0].Severity != WebhookSeverityInfo {
			t.Fatalf("unexpected msg: %+v", msg)
		}
	})

	t.Run("rejects invalid inputs", func(t *testing.T) {
		tooManyCards := make([]WebhookAttachment, MaxWebhookAttachments+1)
		for i := range tooManyCards {
			tooManyCards[i] = WebhookAttachment{Type: "card", Title: "c"}
		}
		tooManyFields := make([]WebhookAttachmentField, MaxWebhookCardFields+1)
		for i := range tooManyFields {
			tooManyFields[i] = WebhookAttachmentField{Label: "k", Value: "v"}
		}
		tooManyActions := make([]WebhookAttachmentAction, MaxWebhookCardActions+1)
		for i := range tooManyActions {
			tooManyActions[i] = WebhookAttachmentAction{Type: "link", Label: "Open", URL: "https://example.com"}
		}

		cases := []struct {
			name    string
			version string
			text    string
			cards   []WebhookAttachment
		}{
			{name: "bad schema version", version: "2", text: "ok"},
			{name: "empty text and no cards", text: "   "},
			{name: "control char in text", text: "hi\x00there"},
			{name: "too many cards", cards: tooManyCards},
			{name: "wrong card type", cards: []WebhookAttachment{{Type: "image", Title: "x"}}},
			{name: "card missing title and desc", cards: []WebhookAttachment{{Type: "card"}}},
			{name: "invalid severity", cards: []WebhookAttachment{{Type: "card", Title: "x", Severity: "fatal"}}},
			{name: "control char in title", cards: []WebhookAttachment{{Type: "card", Title: "x\ny"}}},
			{name: "description too long", cards: []WebhookAttachment{{Type: "card", Description: strings.Repeat("a", MaxWebhookCardDescriptionRunes+1)}}},
			{name: "too many fields", cards: []WebhookAttachment{{Type: "card", Title: "x", Fields: tooManyFields}}},
			{name: "empty field label", cards: []WebhookAttachment{{Type: "card", Title: "x", Fields: []WebhookAttachmentField{{Label: " ", Value: "1"}}}}},
			{name: "empty field value", cards: []WebhookAttachment{{Type: "card", Title: "x", Fields: []WebhookAttachmentField{{Label: "k", Value: ""}}}}},
			{name: "too many actions", cards: []WebhookAttachment{{Type: "card", Title: "x", Actions: tooManyActions}}},
			{name: "callback action not allowed", cards: []WebhookAttachment{{Type: "card", Title: "x", Actions: []WebhookAttachmentAction{{Type: "button", Label: "Approve", URL: "https://example.com"}}}}},
			{name: "javascript action url", cards: []WebhookAttachment{{Type: "card", Title: "x", Actions: []WebhookAttachmentAction{{Type: "link", Label: "Click", URL: "javascript:alert(1)"}}}}},
			{name: "data action url", cards: []WebhookAttachment{{Type: "card", Title: "x", Actions: []WebhookAttachmentAction{{Type: "link", Label: "Click", URL: "data:text/html,hi"}}}}},
			{name: "userinfo in action url", cards: []WebhookAttachment{{Type: "card", Title: "x", Actions: []WebhookAttachmentAction{{Type: "link", Label: "Click", URL: "https://alice@example.com/a"}}}}},
			{name: "relative action url", cards: []WebhookAttachment{{Type: "card", Title: "x", Actions: []WebhookAttachmentAction{{Type: "link", Label: "Click", URL: "/internal"}}}}},
			{name: "empty action label", cards: []WebhookAttachment{{Type: "card", Title: "x", Actions: []WebhookAttachmentAction{{Type: "link", Label: " ", URL: "https://example.com"}}}}},
		}

		for _, tc := range cases {
			_, err := NormalizeWebhookIncomingV1(tc.version, tc.text, "", nil, tc.cards)
			if !errors.Is(err, ErrInvalidInput) {
				t.Errorf("%s: got %v, want ErrInvalidInput", tc.name, err)
			}
		}
	})

	t.Run("synthesizes truncated fallback on empty description", func(t *testing.T) {
		if got := SynthesizeWebhookFallbackText(nil); got != "" {
			t.Fatalf("empty attachments should produce empty string, got %q", got)
		}
		longDesc := strings.Repeat("á", MaxWebhookCardDescriptionRunes)
		longTitle := strings.Repeat("b", MaxWebhookCardTitleRunes)
		out := SynthesizeWebhookFallbackText([]WebhookAttachment{
			{Type: "card", Title: longTitle, Description: longDesc, Footer: "footer"},
		})
		if out == "" {
			t.Fatal("expected non-empty fallback")
		}
		if got := truncateRunes("abcdef", 3); got != "abc" {
			t.Fatalf("truncateRunes = %q", got)
		}
	})
}
