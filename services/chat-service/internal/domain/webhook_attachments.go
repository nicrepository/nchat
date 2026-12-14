package domain

import (
	"fmt"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	// WebhookSchemaVersionV1 is the current version of the incoming webhook
	// payload contract. Empty schema_version defaults to this value.
	WebhookSchemaVersionV1 = "1"
	// WebhookAttachmentTypeCard is the rich card attachment type supported in v1.
	WebhookAttachmentTypeCard = "card"
	// WebhookActionTypeLink is the only rich card action supported in Phase 2.
	WebhookActionTypeLink = "link"

	WebhookSeverityInfo    = "info"
	WebhookSeveritySuccess = "success"
	WebhookSeverityWarning = "warning"
	WebhookSeverityError   = "error"

	// Bounds on incoming rich attachments keep message rows, realtime events,
	// and timelines predictable against oversized webhook payloads.
	MaxWebhookAttachments          = 5
	MaxWebhookCardTitleRunes       = 160
	MaxWebhookCardDescriptionRunes = 2000
	MaxWebhookCardFields           = 10
	MaxWebhookCardFieldLabelRunes  = 64
	MaxWebhookCardFieldValueRunes  = 300
	MaxWebhookCardActions          = 5
	MaxWebhookCardActionLabelRunes = 48
	MaxWebhookCardActionURLBytes   = 2048
	MaxWebhookCardFooterRunes      = 160
)

var allowedWebhookSeverities = map[string]struct{}{
	WebhookSeverityInfo:    {},
	WebhookSeveritySuccess: {},
	WebhookSeverityWarning: {},
	WebhookSeverityError:   {},
}

// WebhookAttachmentField is one labeled key/value entry inside a webhook card.
type WebhookAttachmentField struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

// WebhookAttachmentAction is an explicit external link button on a card.
type WebhookAttachmentAction struct {
	Type  string `json:"type"`
	Label string `json:"label"`
	URL   string `json:"url"`
}

// WebhookAttachment is a structured rich attachment carried by an incoming
// webhook message (issue #1322).
type WebhookAttachment struct {
	Type        string                    `json:"type"`
	Title       string                    `json:"title,omitempty"`
	Severity    string                    `json:"severity,omitempty"`
	Description string                    `json:"description,omitempty"`
	Fields      []WebhookAttachmentField  `json:"fields,omitempty"`
	Actions     []WebhookAttachmentAction `json:"actions,omitempty"`
	Footer      string                    `json:"footer,omitempty"`
}

// NormalizeWebhookSchemaVersion accepts empty or "1" and refuses unsupported
// payload versions with ErrInvalidInput.
func NormalizeWebhookSchemaVersion(raw string) (string, error) {
	version := strings.TrimSpace(raw)
	if version == "" || version == WebhookSchemaVersionV1 {
		return WebhookSchemaVersionV1, nil
	}
	return "", fmt.Errorf("%w: unsupported schema_version", ErrInvalidInput)
}

// NormalizeWebhookAttachments validates and normalizes incoming webhook rich
// cards, enforcing bounds, enum values, and safe link schemes.
func NormalizeWebhookAttachments(raw []WebhookAttachment) ([]WebhookAttachment, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	if len(raw) > MaxWebhookAttachments {
		return nil, fmt.Errorf("%w: at most %d attachments are allowed", ErrInvalidInput, MaxWebhookAttachments)
	}
	out := make([]WebhookAttachment, len(raw))
	for i, item := range raw {
		card, err := normalizeWebhookCard(item)
		if err != nil {
			return nil, err
		}
		out[i] = card
	}
	return out, nil
}

func normalizeWebhookCard(raw WebhookAttachment) (WebhookAttachment, error) {
	kind := strings.TrimSpace(raw.Type)
	if kind != WebhookAttachmentTypeCard {
		return WebhookAttachment{}, fmt.Errorf("%w: attachment type must be %q", ErrInvalidInput, WebhookAttachmentTypeCard)
	}
	title, err := normalizeCardSingleLine(raw.Title, MaxWebhookCardTitleRunes, "title")
	if err != nil {
		return WebhookAttachment{}, err
	}
	desc, err := normalizeCardMultiline(raw.Description, MaxWebhookCardDescriptionRunes, "description")
	if err != nil {
		return WebhookAttachment{}, err
	}
	if title == "" && desc == "" {
		return WebhookAttachment{}, fmt.Errorf("%w: card must include title or description", ErrInvalidInput)
	}
	return buildNormalizedCard(raw, kind, title, desc)
}

func buildNormalizedCard(raw WebhookAttachment, kind, title, desc string) (WebhookAttachment, error) {
	severity, err := normalizeCardSeverity(raw.Severity)
	if err != nil {
		return WebhookAttachment{}, err
	}
	footer, err := normalizeCardSingleLine(raw.Footer, MaxWebhookCardFooterRunes, "footer")
	if err != nil {
		return WebhookAttachment{}, err
	}
	fields, err := normalizeCardFields(raw.Fields)
	if err != nil {
		return WebhookAttachment{}, err
	}
	actions, err := normalizeCardActions(raw.Actions)
	if err != nil {
		return WebhookAttachment{}, err
	}
	return WebhookAttachment{
		Type:        kind,
		Title:       title,
		Severity:    severity,
		Description: desc,
		Fields:      fields,
		Actions:     actions,
		Footer:      footer,
	}, nil
}

func normalizeCardSeverity(raw string) (string, error) {
	sev := strings.ToLower(strings.TrimSpace(raw))
	if sev == "" {
		return WebhookSeverityInfo, nil
	}
	if _, ok := allowedWebhookSeverities[sev]; !ok {
		return "", fmt.Errorf("%w: invalid card severity", ErrInvalidInput)
	}
	return sev, nil
}

func normalizeCardFields(raw []WebhookAttachmentField) ([]WebhookAttachmentField, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	if len(raw) > MaxWebhookCardFields {
		return nil, fmt.Errorf("%w: at most %d card fields are allowed", ErrInvalidInput, MaxWebhookCardFields)
	}
	out := make([]WebhookAttachmentField, len(raw))
	for i, field := range raw {
		label, err := normalizeRequiredSingleLine(field.Label, MaxWebhookCardFieldLabelRunes, "field.label")
		if err != nil {
			return nil, err
		}
		value, err := normalizeRequiredMultiline(field.Value, MaxWebhookCardFieldValueRunes, "field.value")
		if err != nil {
			return nil, err
		}
		out[i] = WebhookAttachmentField{Label: label, Value: value}
	}
	return out, nil
}

func normalizeCardActions(raw []WebhookAttachmentAction) ([]WebhookAttachmentAction, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	if len(raw) > MaxWebhookCardActions {
		return nil, fmt.Errorf("%w: at most %d card actions are allowed", ErrInvalidInput, MaxWebhookCardActions)
	}
	out := make([]WebhookAttachmentAction, len(raw))
	for i, action := range raw {
		if strings.TrimSpace(action.Type) != WebhookActionTypeLink {
			return nil, fmt.Errorf("%w: action type must be %q", ErrInvalidInput, WebhookActionTypeLink)
		}
		label, err := normalizeRequiredSingleLine(action.Label, MaxWebhookCardActionLabelRunes, "action.label")
		if err != nil {
			return nil, err
		}
		href, err := normalizeWebhookActionURL(action.URL)
		if err != nil {
			return nil, err
		}
		out[i] = WebhookAttachmentAction{Type: WebhookActionTypeLink, Label: label, URL: href}
	}
	return out, nil
}

func normalizeWebhookActionURL(raw string) (string, error) {
	value := strings.TrimSpace(raw)
	if value == "" || len(value) > MaxWebhookCardActionURLBytes || hasControlChars(value, false) {
		return "", fmt.Errorf("%w: action.url is invalid", ErrInvalidInput)
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Host == "" || parsed.User != nil {
		return "", fmt.Errorf("%w: action.url must be an http or https URL", ErrInvalidInput)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("%w: action.url scheme must be http or https", ErrInvalidInput)
	}
	return value, nil
}

func normalizeRequiredSingleLine(raw string, maxRunes int, field string) (string, error) {
	val, err := normalizeCardSingleLine(raw, maxRunes, field)
	if err != nil {
		return "", err
	}
	if val == "" {
		return "", fmt.Errorf("%w: %s is required", ErrInvalidInput, field)
	}
	return val, nil
}

func normalizeCardSingleLine(raw string, maxRunes int, field string) (string, error) {
	val := strings.TrimSpace(raw)
	if utf8.RuneCountInString(val) > maxRunes || hasControlChars(val, false) {
		return "", fmt.Errorf("%w: %s is invalid", ErrInvalidInput, field)
	}
	return val, nil
}

func normalizeRequiredMultiline(raw string, maxRunes int, field string) (string, error) {
	val, err := normalizeCardMultiline(raw, maxRunes, field)
	if err != nil {
		return "", err
	}
	if val == "" {
		return "", fmt.Errorf("%w: %s is required", ErrInvalidInput, field)
	}
	return val, nil
}

func normalizeCardMultiline(raw string, maxRunes int, field string) (string, error) {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	val := strings.TrimSpace(normalized)
	if utf8.RuneCountInString(val) > maxRunes || hasControlChars(val, true) {
		return "", fmt.Errorf("%w: %s is invalid", ErrInvalidInput, field)
	}
	return val, nil
}

func hasControlChars(s string, allowNewline bool) bool {
	for _, r := range s {
		if allowNewline && (r == '\n' || r == '\t') {
			continue
		}
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}

// SynthesizeWebhookFallbackText creates a plain textual summary from structured
// attachments when an incoming delivery omits top-level text, keeping older
// clients, search, and notification previews informative.
func SynthesizeWebhookFallbackText(attachments []WebhookAttachment) string {
	if len(attachments) == 0 {
		return ""
	}
	first := attachments[0]
	var parts []string
	if first.Title != "" {
		parts = append(parts, "**"+first.Title+"**")
	}
	if first.Description != "" {
		parts = append(parts, first.Description)
	}
	if first.Footer != "" {
		parts = append(parts, first.Footer)
	}
	summary := strings.TrimSpace(strings.Join(parts, "\n"))
	return truncateRunes(summary, MaxWebhookIncomingTextRunes)
}

func truncateRunes(s string, limit int) string {
	if utf8.RuneCountInString(s) <= limit {
		return s
	}
	runes := []rune(s)
	return string(runes[:limit])
}
