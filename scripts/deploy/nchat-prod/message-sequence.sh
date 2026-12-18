#!/usr/bin/env bash
# Activate per-conversation message sequencing (issue #1216) after migrations
# 000078 and 000079 expanded the schema.
#
#   message-sequence.sh --activate <approval-ref>
#
# Activation makes every later publish take a sequence, and from then on a writer
# without the Link Safety publish-first contract (#807, PR #922) would publish
# rows the guard rejects. Each deployed slot must prove its sealed manifest,
# source capability, Deployment and every running writer before activation.
#
# The database step is scripts/db/activate-message-seq.sql as the migration
# owner, through MIGRATIONS_DATABASE_URL without a password (PGPASSFILE): psql
# arguments are visible in the process table. Runbook: "Message sequence
# activation (chat/000078)".
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=scripts/deploy/nchat-prod/lib.sh
source "$SCRIPT_DIR/lib.sh"
# shellcheck source=scripts/deploy/nchat-prod/message-sequence-gate.sh
source "$SCRIPT_DIR/message-sequence-gate.sh"
trap sequence_unlock EXIT

usage() {
  echo "usage: $(basename "$0") --activate <approval-ref>" >&2
  exit 2
}

# "<slot>=<sha>:<id>" for one deployed slot whose writers are all proved, nothing
# for a slot that is not deployed, a failure otherwise.
slot_writer_release() {
  local slot="$1" deployment="chat-service-$1" component release
  component="$(deployment_component "$deployment")" ||
    prod_fail "could not read $deployment; nothing was changed"
  [[ -n "$component" ]] || return 0
  release="$(slot_release "$slot")" ||
    prod_fail "slot $slot does not run one settled release; nothing was changed"
  sequence_slot_manifest "$slot" "$release" || return 1
  printf '%s=%s' "$slot" "$release"
}

main() {
  local approval slot release phase origin state releases=""
  [[ $# -eq 2 && "$1" == --activate && -n "$2" ]] || usage
  approval="$2"
  [[ "$approval" =~ ^[A-Za-z0-9#._:/-]{3,200}$ ]] || usage
  [[ "${GITHUB_ACTIONS:-}" == true && "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ &&
     "${GITHUB_RUN_ATTEMPT:-}" =~ ^[0-9]+$ && "${GITHUB_ACTOR_ID:-}" =~ ^[0-9]+$ &&
     "${GITHUB_WORKFLOW_REF:-}" == 'nicrepository/nchat/.github/workflows/activate-message-sequence.yml@refs/heads/main' &&
     "${GITHUB_REF:-}" == 'refs/heads/main' && "${GITHUB_EVENT_NAME:-}" == workflow_dispatch ]] ||
    prod_fail "run activation in the production message sequencing workflow"
  origin="github:$GITHUB_RUN_ID:$GITHUB_RUN_ATTEMPT:$GITHUB_ACTOR_ID"
  : "${MIGRATIONS_DATABASE_URL:?set MIGRATIONS_DATABASE_URL for the migration owner}"
  if [[ "$MIGRATIONS_DATABASE_URL" =~ ://[^/@]*:[^/@]*@ || "$MIGRATIONS_DATABASE_URL" == *password=* ]]; then
    prod_fail "MIGRATIONS_DATABASE_URL contains a password; provide it through PGPASSFILE instead"
  fi
  require_context
  require_namespace
  sequence_lock
  for slot in "${NCHAT_PROD_SLOTS[@]}"; do
    release="$(slot_writer_release "$slot")"
    [[ -n "$release" ]] || continue
    releases="${releases:+$releases,}$release"
  done
  [[ -n "$releases" ]] || prod_fail "no slot runs chat-service; nothing was changed"
  phase="$(sequence_phase)" || prod_fail "message sequence release state cannot be proved"
  if [[ "$phase" == open ]]; then
    sequence_state_change approval "$NCHAT_SEQUENCE_LOCK" "$approval"
    sequence_state_change origin "$NCHAT_SEQUENCE_LOCK" "$origin"
    sequence_state_change phase "$NCHAT_SEQUENCE_LOCK" intent
  elif [[ "$phase" == intent ]]; then
    state="$(sequence_state)" || prod_fail "activation intent is unreadable"
    [[ "$(jq -r .approval <<<"$state")" == "$approval" ]] ||
      prod_fail "retry requires the approval reference in the recorded intent"
  fi
  echo "writers proved: $releases"
  psql -X --no-password -v ON_ERROR_STOP=1 -v approval_ref="$approval" -v writer_releases="$releases" \
    -v activation_origin="$origin" "$MIGRATIONS_DATABASE_URL" -f "$SCRIPT_DIR/../../db/activate-message-seq.sql"
  sequence_state_change phase "$NCHAT_SEQUENCE_LOCK" active
}

main "$@"
