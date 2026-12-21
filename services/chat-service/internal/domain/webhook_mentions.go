package domain

import (
	"strings"
	"unicode"

	"github.com/google/uuid"
)

// WebhookMention represents one server-validated mention carried by an incoming
// webhook message (issue #1341).
type WebhookMention struct {
	Type  string `json:"type"`
	ID    string `json:"id"`
	Label string `json:"label"`
}

// WebhookMentionMember identifies an active conversation member returned by a
// mention lookup.
type WebhookMentionMember struct {
	UserID      string
	DisplayName string
}

// WebhookMentionCandidates carries the deduplicated, bounded candidate user IDs
// and normalized emails extracted from an incoming webhook message body.
type WebhookMentionCandidates struct {
	UserIDs []string
	Emails  []string
}

// WebhookMentionDirectory holds active conversation members keyed by canonical
// user UUID and lowercase email.
type WebhookMentionDirectory struct {
	ByUserID map[string]string
	ByEmail  map[string]WebhookMentionMember
}

type parsedWebhookMention struct {
	start    int
	end      int
	rawLabel string
	kind     string
	rawID    string
}

const (
	mentionTargetPrefix             = "](mention:"
	maxWebhookMentionEmailBytes     = 254
	maxWebhookMentionEmailLocalSize = 64
	disallowedWebhookEmailChars     = "[]()<>\\,;:\""
)

// HasWebhookMentionSyntax reports whether text contains a candidate mention
// marker, avoiding database queries for ordinary webhook messages.
func HasWebhookMentionSyntax(text string) bool {
	return strings.Contains(text, "@[") && strings.Contains(text, mentionTargetPrefix)
}

// ExtractWebhookMentionCandidates returns the unique, bounded valid user UUIDs
// and normalized emails named by mention tokens in text so storage can check
// active conversation membership in batch queries.
func ExtractWebhookMentionCandidates(text string) WebhookMentionCandidates {
	seenIDs := make(map[string]struct{})
	seenEmails := make(map[string]struct{})
	var out WebhookMentionCandidates

	for _, tok := range scanWebhookMentionTokens(text) {
		switch tok.kind {
		case "user":
			out.UserIDs = appendCandidateUserID(out.UserIDs, seenIDs, tok.rawID)
		case "email":
			out.Emails = appendCandidateEmail(out.Emails, seenEmails, tok.rawID)
		}
	}
	return out
}

func appendCandidateUserID(ids []string, seen map[string]struct{}, rawID string) []string {
	if len(ids) >= MaxWebhookMentionCandidates {
		return ids
	}
	parsed, err := uuid.Parse(rawID)
	if err != nil {
		return ids
	}
	canonical := parsed.String()
	if _, dup := seen[canonical]; dup {
		return ids
	}
	seen[canonical] = struct{}{}
	return append(ids, canonical)
}

func appendCandidateEmail(emails []string, seen map[string]struct{}, rawEmail string) []string {
	if len(emails) >= MaxWebhookMentionCandidates {
		return emails
	}
	email, ok := normalizeWebhookMentionEmail(rawEmail)
	if !ok {
		return emails
	}
	if _, dup := seen[email]; dup {
		return emails
	}
	seen[email] = struct{}{}
	return append(emails, email)
}

// ResolveWebhookMentions validates every mention token in text against dir
// (active conversation members keyed by UUID and email) and allowAll, rewrites
// valid tokens with authoritative labels in canonical format, and degrades
// invalid, unauthorized, or over-limit tokens to safe plain text without
// exposing email addresses.
func ResolveWebhookMentions(
	text string,
	dir WebhookMentionDirectory,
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
		mention, ok := resolveSingleWebhookMention(tok, dir, allowAll, accepted, maxMentions)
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
			out.WriteString(fallbackWebhookMentionText(tok))
		}
		last = tok.end
	}
	out.WriteString(text[last:])
	return out.String(), validated, hasAll
}

func resolveSingleWebhookMention(
	tok parsedWebhookMention,
	dir WebhookMentionDirectory,
	allowAll bool,
	accepted map[string]WebhookMention,
	maxMentions int,
) (WebhookMention, bool) {
	candidate, ok := canonicalizeWebhookMention(tok, dir, allowAll)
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
	dir WebhookMentionDirectory,
	allowAll bool,
) (WebhookMention, bool) {
	switch tok.kind {
	case "user":
		return canonicalizeUserMention(tok.rawID, dir.ByUserID)
	case "email":
		return canonicalizeEmailMention(tok.rawID, dir.ByEmail)
	case "all":
		return canonicalizeAllMention(tok.rawID, allowAll)
	default:
		return WebhookMention{}, false
	}
}

func canonicalizeUserMention(rawID string, byUserID map[string]string) (WebhookMention, bool) {
	parsed, err := uuid.Parse(rawID)
	if err != nil {
		return WebhookMention{}, false
	}
	id := parsed.String()
	displayName, member := byUserID[id]
	if !member || strings.TrimSpace(displayName) == "" {
		return WebhookMention{}, false
	}
	return WebhookMention{Type: "user", ID: id, Label: displayName}, true
}

func canonicalizeEmailMention(rawEmail string, byEmail map[string]WebhookMentionMember) (WebhookMention, bool) {
	email, ok := normalizeWebhookMentionEmail(rawEmail)
	if !ok {
		return WebhookMention{}, false
	}
	member, found := byEmail[email]
	if !found || strings.TrimSpace(member.DisplayName) == "" {
		return WebhookMention{}, false
	}
	parsed, err := uuid.Parse(member.UserID)
	if err != nil {
		return WebhookMention{}, false
	}
	return WebhookMention{Type: "user", ID: parsed.String(), Label: member.DisplayName}, true
}

func canonicalizeAllMention(rawID string, allowAll bool) (WebhookMention, bool) {
	if !allowAll {
		return WebhookMention{}, false
	}
	parsed, err := uuid.Parse(rawID)
	if err != nil || parsed != uuid.Nil {
		return WebhookMention{}, false
	}
	return WebhookMention{Type: "all", ID: uuid.Nil.String(), Label: "all"}, true
}

func fallbackWebhookMentionText(tok parsedWebhookMention) string {
	label := unescapeWebhookMentionLabel(tok.rawLabel)
	if tok.kind == "email" {
		return fallbackEmailMentionText(strings.TrimSpace(label), tok.rawID)
	}
	return "@" + label
}

func fallbackEmailMentionText(label, rawEmail string) string {
	if label != "" && !isEmailLikeLabel(label) {
		return "@" + label
	}
	if email, ok := normalizeWebhookMentionEmail(rawEmail); ok {
		local, _, _ := splitSingleAt(email)
		return "@" + local
	}
	if local, _, ok := splitSingleAt(label); ok {
		return "@" + local
	}
	if label == "" {
		return ""
	}
	return "@" + label
}

func isEmailLikeLabel(label string) bool {
	_, ok := normalizeWebhookMentionEmail(label)
	return ok
}

func normalizeWebhookMentionEmail(raw string) (string, bool) {
	email := strings.ToLower(strings.TrimSpace(raw))
	if email == "" || len(email) > maxWebhookMentionEmailBytes || hasDisallowedEmailChar(email) {
		return "", false
	}
	local, domainPart, ok := splitSingleAt(email)
	if !ok || len(local) == 0 || len(local) > maxWebhookMentionEmailLocalSize || !isValidEmailDomain(domainPart) {
		return "", false
	}
	return email, true
}

func hasDisallowedEmailChar(s string) bool {
	for _, r := range s {
		if unicode.IsControl(r) || unicode.IsSpace(r) || strings.ContainsRune(disallowedWebhookEmailChars, r) {
			return true
		}
	}
	return false
}

func splitSingleAt(s string) (string, string, bool) {
	at := strings.IndexByte(s, '@')
	if at <= 0 || at == len(s)-1 || strings.IndexByte(s[at+1:], '@') >= 0 {
		return "", "", false
	}
	return s[:at], s[at+1:], true
}

func isValidEmailDomain(domainPart string) bool {
	if !strings.ContainsRune(domainPart, '.') || strings.HasPrefix(domainPart, ".") || strings.HasSuffix(domainPart, ".") {
		return false
	}
	for _, label := range strings.Split(domainPart, ".") {
		if label == "" {
			return false
		}
	}
	return true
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
	contentStart := labelEnd + len(mentionTargetPrefix)
	contentEnd := findMentionParenClose(text, contentStart)
	if contentEnd < 0 {
		return parsedWebhookMention{}, false
	}
	kind, rawID := splitMentionTarget(text[contentStart:contentEnd])
	if strings.TrimSpace(rawLabel) == "" && (kind != "email" || strings.TrimSpace(rawID) == "") {
		return parsedWebhookMention{}, false
	}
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
