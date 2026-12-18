#!/usr/bin/env bash
# Numbers message history (sequence <= 0) after the explicit activation (#1216).
# Runs as the migration owner, outside any deploy, and never touches read state.
#
#   backfill-message-seq.sh all [batch-size]
#   backfill-message-seq.sh <workspace-uuid> <channel|dm> <conversation-uuid> [batch-size]
#
# Each batch is one psql transaction: the advisory lock (1216,1) and the checkpoint
# commit together, so an interrupted run resumes where it stopped and two runs
# cannot interleave. Output carries counts only, never message or user data.
#
# MIGRATIONS_DATABASE_URL must not contain a password: psql arguments are visible
# in the process table. Provide it through PGPASSFILE (or ~/.pgpass).
set -euo pipefail

usage() {
  echo "usage: backfill-message-seq.sh all [batch-size]" >&2
  echo "       backfill-message-seq.sh <workspace-uuid> <channel|dm> <conversation-uuid> [batch-size]" >&2
  exit 2
}

: "${MIGRATIONS_DATABASE_URL:?set MIGRATIONS_DATABASE_URL for the migration owner}"
if [[ "$MIGRATIONS_DATABASE_URL" =~ ://[^/@]*:[^/@]*@ || "$MIGRATIONS_DATABASE_URL" == *password=* ]]; then
  echo "MIGRATIONS_DATABASE_URL contains a password; provide it through PGPASSFILE instead" >&2
  exit 2
fi

db() {
  psql -XqAt --no-password -v ON_ERROR_STOP=1 "$MIGRATIONS_DATABASE_URL" "$@"
}

# Prints how many messages one batch numbered (0 when the conversation is done).
backfill_batch() {
  local workspace="$1" kind="$2" conversation="$3" batch_size="$4" channel="" dm="" processed
  [[ "$kind" == channel ]] && channel="$conversation" || dm="$conversation"
  processed="$(db -v workspace="$workspace" -v channel="$channel" -v dm="$dm" -v batch_size="$batch_size" <<'SQL'
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SELECT message_sequence_private.backfill_batch(
    :'workspace'::uuid, nullif(:'channel', '')::uuid, nullif(:'dm', '')::uuid, :'batch_size'::integer
);
COMMIT;
SQL
)"
  [[ "$processed" =~ ^[0-9]+$ ]] || { echo "invalid backfill batch result" >&2; return 1; }
  printf '%s' "$processed"
}

backfill_conversation() {
  local total=0 processed
  while processed="$(backfill_batch "$@")" && [[ "$processed" != 0 ]]; do
    total=$((total + processed))
  done
  [[ -n "$processed" ]] || return 1
  printf '%s' "$total"
}

# message_seq has no statistics until the first analyze after migration 000078; the
# planner then takes "IS NULL" as rare and sorts the whole remaining history on every
# batch instead of walking the listing index backwards (measured: ~100x per batch at
# 100k messages). SHARE UPDATE EXCLUSIVE: reads and writes continue.
refresh_statistics() {
  db -c 'SELECT message_sequence_private.verify_runtime()' >/dev/null
  db -c "ANALYZE chat.messages (message_seq, status)"
}

main() {
  local batch_size conversations index=0 count total
  if [[ "${1:-}" == all && $# -le 2 ]]; then
    refresh_statistics
    batch_size="${2:-500}"
    conversations="$(db -c "SELECT workspace_id, 'channel', id FROM chat.channels
      UNION ALL SELECT workspace_id, 'dm', id FROM chat.dm_conversations ORDER BY 1, 2, 3")"
    count="$(grep -c . <<<"$conversations" || true)"
    while IFS='|' read -r workspace kind conversation; do
      [[ -n "$workspace" ]] || continue
      index=$((index + 1))
      total="$(backfill_conversation "$workspace" "$kind" "$conversation" "$batch_size")"
      printf 'conversation %s/%s (%s): %s messages numbered\n' "$index" "$count" "$kind" "$total"
    done <<<"$conversations"
    printf 'unsequenced visible messages remaining: %s\n' "$(db -c "SELECT count(*) FROM chat.messages
      WHERE message_seq IS NULL AND status IN ('active', 'deleted')")"
  elif [[ $# == 3 || $# == 4 ]] && [[ "$2" == channel || "$2" == dm ]]; then
    refresh_statistics
    printf '%s messages numbered\n' "$(backfill_conversation "$1" "$2" "$3" "${4:-500}")"
  else
    usage
  fi
}

main "$@"
