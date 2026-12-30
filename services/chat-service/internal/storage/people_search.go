package storage

// personMatches is the rule of every people search (issue #1431): what was typed
// begins any word of the name, whatever the case and the accents. It is a
// position, not a LIKE, so there is no wildcard to escape. Nothing typed matches
// everyone the query already allows.
//
// column and param are SQL written here in the package, never anything received.
func personMatches(column, param string) string {
	return `position(' ' || chat.search_fold(` + param + `) IN ' ' || chat.search_fold(` + column + `)) > 0`
}

// personOrder puts who is called that before who only has it further in the
// name, so a common surname cannot push a first name out of the page. The rest
// is the deterministic (lower(display_name), id) every people list uses.
func personOrder(param string) string {
	return `position(chat.search_fold(` + param + `) IN chat.search_fold(u.display_name)) <> 1, lower(u.display_name), u.id`
}
