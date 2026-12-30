package storage

import (
	"strconv"
	"strings"
)

// Where a favorite was written, as ListFavoritesInput.Kind.
const (
	FavoriteKindChannel = "channel"
	FavoriteKindDM      = "dm"
)

// FavoriteFilter narrows the caller's own favorites (issue #1398). The zero
// value keeps every one of them, and the listing is then the one it always was.
type FavoriteFilter struct {
	// Words must all be found, each in the author's name or in the text.
	Words []string
	// Kind is one of the FavoriteKind constants; empty means both.
	Kind string
	// WithAttachment keeps only messages that still show a file.
	WithAttachment bool
}

// senderNameColumn is the name a message is listed under.
func senderNameColumn(alias string) string {
	return `COALESCE(NULLIF(u.display_name, ''), (SELECT mwo.integration_name FROM chat.message_webhook_origins mwo WHERE mwo.message_id = ` + alias + `.id), '')`
}

// searchableBody is what the caller is shown of a message's text, and nothing
// else: a removed message and one withheld for a malicious link are listed
// without their words, so a search must not be a way of guessing them. The
// markup nobody reads, escapes and the ids behind mentions, is left out.
func searchableBody(alias string) string {
	return `CASE WHEN ` + alias + `.status = 'active' THEN regexp_replace(` +
		withheldIfMalicious(alias+`.body_text`, alias+`.link_safety_state`) +
		`, '\\|\(mention:[a-z]+:[0-9a-fA-F-]+\)', '', 'g') ELSE '' END`
}

// conditions adds the filter to a listing over chat.messages m and auth.users u.
// It only ever narrows: who may read what stays with the listing's own rules.
//
// ponytail: the words are looked for row by row, over one person's favorites
// alone. An index on them only pays with many thousands of favorites per person.
func (f FavoriteFilter) conditions(args []any) (string, []any) {
	var sql strings.Builder
	switch f.Kind {
	case FavoriteKindChannel:
		sql.WriteString(`
		  AND m.channel_id IS NOT NULL`)
	case FavoriteKindDM:
		sql.WriteString(`
		  AND m.dm_conversation_id IS NOT NULL`)
	}
	if f.WithAttachment {
		sql.WriteString(`
		  AND m.status = 'active'
		  AND EXISTS (
			SELECT 1 FROM chat.message_attachments ma
			JOIN files.attachments a ON a.id = ma.attachment_id
			WHERE ma.message_id = m.id AND a.deleted_at IS NULL)`)
	}
	if len(f.Words) > 0 {
		args = append(args, f.Words)
		// position, not LIKE: % and _ are characters like any other.
		sql.WriteString(`
		  AND (
			SELECT bool_and(position(chat.search_fold(words.word) IN hay.stack) > 0)
			FROM unnest($` + strconv.Itoa(len(args)) + `::text[]) AS words(word),
			     (SELECT chat.search_fold(` + senderNameColumn("m") + ` || ' ' || ` + searchableBody("m") + `) AS stack OFFSET 0) AS hay)`)
	}
	return sql.String(), args
}
