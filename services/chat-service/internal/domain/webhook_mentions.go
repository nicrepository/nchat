package domain

import (
	"strings"

	"github.com/google/uuid"
)

// WebhookMention represents one server-validated mention carried by an incoming
// webhook message (issue #1341).
type WebhookMention struct {
	Type  string `json:"type"`
	ID    string `json:"id"`
	Label string `json:"label"`
}

type parsedWebhookMention struct {
	start    int
	end      int
	rawLabel string
	kind     string
	rawID    string
}

const mentionTargetPrefix = "](mention:"

// HasWebhookMentionSyntax reports whether text contains a candidate mention
// marker, avoiding database queries for ordinary webhook messages.
func HasWebhookMentionSyntax(text string) bool {
	return strings.Contains(text, "@[") && strings.Contains(text, mentionTargetPrefix)
}

// ExtractCandidateWebhookMentionUserIDs returns the unique valid UUIDs named by
// user mention tokens in text so storage can check active conversation
// membership in a single batch query.
func ExtractCandidateWebhookMentionUserIDs(text string) []string {
	seen := make(map[string]struct{})
	var ids []string
	for _, tok := range scanWebhookMentionTokens(text) {
		if tok.kind != "user" {
			continue
		}
		parsed, err := uuid.Parse(tok.rawID)
		if err != nil {
			continue
		}
		canonical := parsed.String()
		if _, dup := seen[canonical]; dup {
			continue
		}
		seen[canonical] = struct{}{}
		ids = append(ids, canonical)
	}
	return ids
}

// ResolveWebhookMentions validates every mention token in text against
// activeMembers (userID -> current display_name) and allowAll, rewrites valid
// tokens with authoritative labels, and degrades invalid, unauthorized, or
// over-limit tokens to plain "@label" text.
func ResolveWebhookMentions(
	text string,
	activeMembers map[string]string,
	allowAll bool,
	maxMentions int,
) (string, []WebhookMention, bool) {
	tokens := scanWebhookMentionTokens(text)
	if len(tokens) == 0 {
		return text, nil, false
	}
	if maxMentions <= 0 {
		maxMentions = MaxWebhookMentionsPerMessage
	}

	accepted := make(map[string]WebhookMention)
	var validated []WebhookMention
	var out strings.Builder
	last := 0
	hasAll := false

	for _, tok := range tokens {
		out.WriteString(text[last:tok.start])
		mention, ok := resolveSingleWebhookMention(tok, activeMembers, allowAll, accepted, maxMentions)
		if ok {
			key := mention.Type + ":" + mention.ID
			if _, exists := accepted[key]; !exists {
				accepted[key] = mention
				validated = append(validated, mention)
			}
			if mention.Type == "all" {
				hasAll = true
			}
			out.WriteString(formatWebhookMentionToken(mention))
		} else {
			out.WriteByte('@')
			out.WriteString(unescapeWebhookMentionLabel(tok.rawLabel))
		}
		last = tok.end
	}
	out.WriteString(text[last:])
	return out.String(), validated, hasAll
}

func resolveSingleWebhookMention(
	tok parsedWebhookMention,
	activeMembers map[string]string,
	allowAll bool,
	accepted map[string]WebhookMention,
	maxMentions int,
) (WebhookMention, bool) {
	candidate, ok := canonicalizeWebhookMention(tok, activeMembers, allowAll)
	if !ok {
		return WebhookMention{}, false
	}
	key := candidate.Type + ":" + candidate.ID
	if _, already := accepted[key]; already || len(accepted) < maxMentions {
		return candidate, true
	}
	return WebhookMention{}, false
}

func canonicalizeWebhookMention(
	tok parsedWebhookMention,
	activeMembers map[string]string,
	allowAll bool,
) (WebhookMention, bool) {
	parsed, err := uuid.Parse(tok.rawID)
	if err != nil {
		return WebhookMention{}, false
	}
	id := parsed.String()
	switch tok.kind {
	case "user":
		displayName, member := activeMembers[id]
		if !member || strings.TrimSpace(displayName) == "" {
			return WebhookMention{}, false
		}
		return WebhookMention{Type: "user", ID: id, Label: displayName}, true
	case "all":
		if !allowAll || id != uuid.Nil.String() {
			return WebhookMention{}, false
		}
		return WebhookMention{Type: "all", ID: id, Label: "all"}, true
	default:
		return WebhookMention{}, false
	}
}

func scanWebhookMentionTokens(text string) []parsedWebhookMention {
	var tokens []parsedWebhookMention
	for start := 0; start < len(text)-len(mentionTargetPrefix); start++ {
		if text[start] != '@' || text[start+1] != '[' || isEscapedBackslashAt(text, start) {
			continue
		}
		tok, ok := parseWebhookMentionAt(text, start)
		if !ok {
			continue
		}
		tokens = append(tokens, tok)
		start = tok.end - 1
	}
	return tokens
}

func parseWebhookMentionAt(text string, start int) (parsedWebhookMention, bool) {
	labelEnd := findMentionLabelClose(text, start+2)
	if labelEnd < 0 || !strings.HasPrefix(text[labelEnd:], mentionTargetPrefix) {
		return parsedWebhookMention{}, false
	}
	rawLabel := text[start+2 : labelEnd]
	if strings.TrimSpace(rawLabel) == "" {
		return parsedWebhookMention{}, false
	}
	contentStart := labelEnd + len(mentionTargetPrefix)
	contentEnd := findMentionParenClose(text, contentStart)
	if contentEnd < 0 {
		return parsedWebhookMention{}, false
	}
	kind, rawID := splitMentionTarget(text[contentStart:contentEnd])
	return parsedWebhookMention{
		start:    start,
		end:      contentEnd + 1,
		rawLabel: rawLabel,
		kind:     kind,
		rawID:    rawID,
	}, true
}

func findMentionLabelClose(text string, from int) int {
	for i := from; i < len(text); i++ {
		ch := text[i]
		if ch == '\n' {
			return -1
		}
		if ch == '\\' {
			i++
			continue
		}
		if ch == ']' {
			return i
		}
	}
	return -1
}

func findMentionParenClose(text string, from int) int {
	for i := from; i < len(text); i++ {
		ch := text[i]
		if ch == '\n' {
			return -1
		}
		if ch == ')' {
			return i
		}
	}
	return -1
}

func splitMentionTarget(target string) (string, string) {
	idx := strings.IndexByte(target, ':')
	if idx < 0 {
		return target, ""
	}
	return target[:idx], target[idx+1:]
}

func isEscapedBackslashAt(text string, index int) bool {
	slashes := 0
	for i := index - 1; i >= 0 && text[i] == '\\'; i-- {
		slashes++
	}
	return slashes%2 == 1
}

func formatWebhookMentionToken(m WebhookMention) string {
	return "@[" + escapeWebhookMentionLabel(m.Label) + "](mention:" + m.Type + ":" + m.ID + ")"
}

func escapeWebhookMentionLabel(label string) string {
	return strings.NewReplacer(
		"\\", "\\\\",
		"@", "\\@",
		"[", "\\[",
		"]", "\\]",
		"(", "\\(",
		")", "\\)",
	).Replace(label)
}

func unescapeWebhookMentionLabel(label string) string {
	var out strings.Builder
	out.Grow(len(label))
	escaped := false
	for _, r := range label {
		if !escaped && r == '\\' {
			escaped = true
			continue
		}
		out.WriteRune(r)
		escaped = false
	}
	return out.String()
}
