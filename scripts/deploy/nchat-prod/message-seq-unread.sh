#!/usr/bin/env bash
# Open or close unread by message_seq (issue #1221, ADR-0006 D-3 and D-8):
# the sidebar badge, the first unread message and the order of the timeline.
#
#   message-seq-unread.sh --status
#   NCHAT_PROD_MESSAGE_SEQ_UNREAD_APPROVAL='#<issue>' message-seq-unread.sh --set true
#   NCHAT_PROD_MESSAGE_SEQ_UNREAD_CLOSE_APPROVAL='#<issue>' message-seq-unread.sh --set false
#
# Opening needs, all checked here:
#
#   - the reference of the human approval of the order and of the predicate,
#     recorded on nchat-config with the instant;
#   - no chat-service from before #1221 running in either slot: it would keep
#     writing read state without the frontier, and mark-as-unread there would
#     leave the message hidden;
#   - scripts/db/verify-unread-seq.sql passing: sequencing active, no message
#     without a sequence, every read state seeded, nothing the previous
#     predicate calls unread under the frontier.
#
# The first opening is recorded, and from then on cutover and rollback refuse a
# slot from before #1221 (require_seq_unread_capable_target, lib.sh). It is also
# recorded on the database (mark-unread-seq.sql) before any pod can load it, which
# is what stops the seeding and the down of chat/000084.
#
# Closing is not a way back to how things were: what was published out of order
# after the opening is read again by its creation date, so some of it may leave
# the unread count. So it needs both, checked here:
#
#   - the reference of its own approval, not the one that opened it;
#   - a completed measure of how much that is ("legacy-read above the frontier").
#     A divergence is an answer and does not stop it; a measure that could not be
#     taken does. Runbook, 16h.
#
# MIGRATIONS_DATABASE_URL is the migration owner's, without a password
# (PGPASSFILE). Every other step is chat-capability.sh.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=scripts/deploy/nchat-prod/lib.sh
source "$SCRIPT_DIR/lib.sh"

NCHAT_PROD_CAPABILITY_KEY=CHAT_MESSAGE_SEQ_UNREAD_ENABLED
NCHAT_PROD_CAPABILITY_PRECONDITION="Precondition, checked below: approval, no chat-service from before issue #1221 in
either slot (make prod-blue-green-drain-old), and a complete backfill and seeding."

# shellcheck source=scripts/deploy/nchat-prod/chat-capability.sh
source "$SCRIPT_DIR/chat-capability.sh"

# The SQL below as the migration owner, never with a password in the arguments.
unread_seq_sql() {
  [[ -n "${MIGRATIONS_DATABASE_URL:-}" ]] || { echo "MIGRATIONS_DATABASE_URL is not set" >&2; return 1; }
  if [[ "$MIGRATIONS_DATABASE_URL" =~ ://[^/@]*:[^/@]*@ || "$MIGRATIONS_DATABASE_URL" == *password=* ]]; then
    echo "MIGRATIONS_DATABASE_URL contains a password; provide it through PGPASSFILE instead" >&2
    return 1
  fi
  psql -Xq --no-password -v ON_ERROR_STOP=1 "$@" "$MIGRATIONS_DATABASE_URL"
}

verify_unread_seq() { unread_seq_sql -f "$SCRIPT_DIR/../../db/verify-unread-seq.sql"; }
measure_unread_seq() { PGOPTIONS='-c nchat.unread_measure_only=on' verify_unread_seq; }
# mark_unread_seq <open|closed> <approval>
mark_unread_seq() {
  unread_seq_sql -o /dev/null -v state="$1" -v approval="$2" -f "$SCRIPT_DIR/../../db/mark-unread-seq.sql"
}

# require_approval <variable>
require_approval() {
  [[ "${!1:-}" =~ ^#[0-9]+[A-Za-z0-9._-]*$ ]] ||
    prod_fail "set $1 to the approval's reference, such as '#1221'; nothing was changed"
}

capability_precheck() {
  require_approval NCHAT_PROD_MESSAGE_SEQ_UNREAD_APPROVAL
  require_seq_unread_capable_cluster
  verify_unread_seq || prod_fail "the database is not ready for unread by message_seq; nothing was changed"
}
capability_before_enable() {
  mark_unread_seq open "$NCHAT_PROD_MESSAGE_SEQ_UNREAD_APPROVAL" ||
    prod_fail "could not record the opening on the database, or a seeding batch is running; the capability was not changed"
  mark_seq_unread_activated "$NCHAT_PROD_MESSAGE_SEQ_UNREAD_APPROVAL"
}
# Not the database again: from here on a read in message_seq order may cover what
# the previous predicate calls unread, which is right and which the gate refuses.
capability_after_enable() { require_seq_unread_capable_cluster; }
capability_before_disable() {
  require_approval NCHAT_PROD_MESSAGE_SEQ_UNREAD_CLOSE_APPROVAL
  echo "What closing hides is \"legacy-read above the frontier\":"
  measure_unread_seq || prod_fail "what closing would hide could not be measured; nothing was changed"
}
capability_after_disable() {
  mark_unread_seq closed "$NCHAT_PROD_MESSAGE_SEQ_UNREAD_CLOSE_APPROVAL" ||
    prod_fail "the capability is closed, but the database still records it as open and refuses the seeding; run this command again"
}

capability_main "$@"
