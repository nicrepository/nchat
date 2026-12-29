#!/usr/bin/env bash
# Seeds the unread frontier (chat/000084, issue #1221) from the legacy read
# state, before the capability is ever opened. Runs as the migration owner,
# outside any deploy, after the message history was backfilled and once no
# release older than #1221 writes read state.
#
#   seed-unread-seq.sh [batch-size]
#
# One transaction per batch. A frontier is only established or lowered, so an
# interrupted run is resumed by running it again, and two runs cannot disagree.
# Every batch refuses to run while the capability is open, or still loaded by a
# connected chat-service: the legacy claims it reads are not what decides unread
# then. Closed again, they are, and opening it another time takes another run.
# Output carries counts only.
#
# MIGRATIONS_DATABASE_URL must not contain a password: psql arguments are visible
# in the process table. Provide it through PGPASSFILE (or ~/.pgpass).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ZERO_UUID=00000000-0000-0000-0000-000000000000

: "${MIGRATIONS_DATABASE_URL:?set MIGRATIONS_DATABASE_URL for the migration owner}"
if [[ "$MIGRATIONS_DATABASE_URL" =~ ://[^/@]*:[^/@]*@ || "$MIGRATIONS_DATABASE_URL" == *password=* ]]; then
  echo "MIGRATIONS_DATABASE_URL contains a password; provide it through PGPASSFILE instead" >&2
  exit 2
fi
batch_size="${1:-500}"
if [[ $# -gt 1 || ! "$batch_size" =~ ^[1-9][0-9]{0,3}$ ]]; then
  echo "usage: seed-unread-seq.sh [batch-size 1-9999]" >&2
  exit 2
fi

# Prints "<last user> <last target>|read|seeded|blocked" for one batch.
seed_batch() {
  {
    printf 'BEGIN;\nSET LOCAL lock_timeout = '"'2s'"';\nSET LOCAL statement_timeout = '"'60s'"';\n\\o /dev/null\n'
    # What precedes the marker only checks and locks; its output is discarded.
    sed 's/^-- @seed$/\\o/' "$SCRIPT_DIR/seed-unread-seq-batch.sql"
    printf 'COMMIT;\n'
  } | psql -XqAt --no-password -v ON_ERROR_STOP=1 -v target="$1" -v after_user="$2" -v after_target="$3" \
    -v batch_size="$batch_size" "$MIGRATIONS_DATABASE_URL"
}

seed_target() {
  local target="$1" user="$ZERO_UUID" conversation="$ZERO_UUID" result last read seeded blocked
  local total_read=0 total_seeded=0 total_blocked=0
  while :; do
    result="$(seed_batch "$target" "$user" "$conversation")" || { echo "seeding stopped at a failed batch; run it again once the cause above is gone" >&2; exit 1; }
    [[ "$result" =~ ^[0-9a-f\ -]*\|[0-9]+\|[0-9]+\|[0-9]+$ ]] || { echo "invalid seeding batch result" >&2; exit 1; }
    IFS='|' read -r last read seeded blocked <<<"$result"
    [[ -n "$last" ]] || break
    user="${last% *}"
    conversation="${last#* }"
    total_read=$((total_read + read))
    total_seeded=$((total_seeded + seeded))
    total_blocked=$((total_blocked + blocked))
  done
  printf '%s: %s rows, %s seeded or lowered, %s blocked by unsequenced messages\n' \
    "$target" "$total_read" "$total_seeded" "$total_blocked"
  [[ "$total_blocked" -eq 0 ]]
}

status=0
seed_target channel_id || status=1
seed_target dm_conversation_id || status=1
[[ "$status" -eq 0 ]] || echo "seeding is incomplete: finish the backfill, then run it again" >&2
exit "$status"
