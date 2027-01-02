#!/usr/bin/env bash
# Open or close the collection of individual read exposures (issue #1364, E7;
# decision T-6 of #1226).
#
#   message-exposure.sh --status
#   NCHAT_PROD_MESSAGE_EXPOSURE_APPROVAL='#<issue>' message-exposure.sh --set true
#   message-exposure.sh --set false
#
# No workflow and no deploy runs it. Opening needs, all checked here before
# nchat-config changes:
#
#   - the reference of the human approval;
#   - one settled release in every slot that has pods, the rollback target
#     included, each one knowing the gate (nchat.io/capability-read-exposure-gate).
#     A slot drained to zero is no rollback target until it is deployed again, and
#     cutover and rollback check it then;
#   - scripts/db/open-exposure-collection.sql, which refuses unless the
#     migrations, triggers, notices of seven days, message sequencing and the
#     exposures already kept are what they have to be. After a restore it also
#     wants NCHAT_PROD_MESSAGE_EXPOSURE_RESTORE_REF.
#
# Closing needs no approval. It closes the database first, which stops every
# process at once, and then the configuration. No receipt is erased.
#
# MIGRATIONS_DATABASE_URL is the migration owner's, without a password
# (PGPASSFILE). Every other step is chat-capability.sh. Runbook:
# docs/runbooks/read-exposure-rollout-1364.md.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=scripts/deploy/nchat-prod/lib.sh
source "$SCRIPT_DIR/lib.sh"

NCHAT_PROD_CAPABILITY_KEY="$NCHAT_PROD_EXPOSURE_KEY"
NCHAT_PROD_CAPABILITY_PRECONDITION="Precondition, checked below: approval, both slots on releases that know the collection
gate, and a database that finds every notice, control and sequence in place."

# shellcheck source=scripts/deploy/nchat-prod/chat-capability.sh
source "$SCRIPT_DIR/chat-capability.sh"

# The SQL below as the migration owner, never with a password in the arguments.
exposure_sql() {
  local script="$1"
  shift
  [[ -n "${MIGRATIONS_DATABASE_URL:-}" ]] || { echo "MIGRATIONS_DATABASE_URL is not set" >&2; return 1; }
  if [[ "$MIGRATIONS_DATABASE_URL" =~ ://[^/@]*:[^/@]*@ || "$MIGRATIONS_DATABASE_URL" == *password=* ]]; then
    echo "MIGRATIONS_DATABASE_URL contains a password; provide it through PGPASSFILE instead" >&2
    return 1
  fi
  psql -Xq --no-password -v ON_ERROR_STOP=1 "$@" -f "$SCRIPT_DIR/../../db/$script" "$MIGRATIONS_DATABASE_URL"
}

# "<slot>=<sha>:<id>,…" of every slot that may serve, each proved to know the gate.
# A Deployment that cannot be read is a failure, never an absent slot.
exposure_writer_releases() {
  local slot component replicas release gaps releases=""
  for slot in "${NCHAT_PROD_SLOTS[@]}"; do
    if ! { component="$(deployment_component "chat-service-$slot")" &&
      replicas="$(deployment_replicas "chat-service-$slot")" && gaps="$(slot_exposure_gaps "$slot" serving)"; }; then
      prod_fail "could not read the chat-service of slot $slot; nothing was changed"
    fi
    [[ -n "$component" ]] || continue
    [[ -z "$gaps" ]] || {
      echo "$gaps" >&2
      prod_fail "slot $slot runs a chat-service that does not know the collection gate; deploy a release from issue #1364 E7 on into it, or drain it, first"
    }
    [[ "${replicas:-0}" != 0 ]] || continue
    release="$(slot_release "$slot")" ||
      prod_fail "slot $slot does not run one settled release; nothing was changed"
    releases="${releases:+$releases,}$slot=$release"
  done
  [[ -n "$releases" ]] || prod_fail "no slot runs chat-service; nothing was changed"
  printf '%s' "$releases"
}

EXPOSURE_RELEASES=""
EXPOSURE_CLOSED=false

capability_precheck() {
  [[ "${NCHAT_PROD_MESSAGE_EXPOSURE_APPROVAL:-}" =~ ^#[0-9]+[A-Za-z0-9._-]*$ ]] ||
    prod_fail "set NCHAT_PROD_MESSAGE_EXPOSURE_APPROVAL to the approval's reference, such as '#1364'; nothing was changed"
  EXPOSURE_RELEASES="$(exposure_writer_releases)"
  echo "releases proved: $EXPOSURE_RELEASES"
}
capability_before_enable() {
  exposure_sql open-exposure-collection.sql -v approval_ref="$NCHAT_PROD_MESSAGE_EXPOSURE_APPROVAL" \
    -v writer_releases="$EXPOSURE_RELEASES" -v restore_ref="${NCHAT_PROD_MESSAGE_EXPOSURE_RESTORE_REF:-}" ||
    prod_fail "the database did not open the collection; the capability was not changed"
}
capability_after_enable() {
  exposure_writer_releases >/dev/null
  exposure_sql verify-exposure-collection.sql ||
    prod_fail "the collection is open and no longer passes its own verification; close it (--set false)"
}
# A database that cannot be reached does not keep the configuration open.
capability_at_disable() {
  if exposure_sql close-exposure-collection.sql -v reason=message-exposure.sh; then
    EXPOSURE_CLOSED=true
  else
    echo "the database could not be closed; turning the configuration off anyway" >&2
  fi
}
capability_after_disable() {
  [[ "$EXPOSURE_CLOSED" == true ]] || exposure_sql close-exposure-collection.sql -v reason=message-exposure.sh ||
    prod_fail "the capability is off, but the database still has the collection open; run this command again"
}

capability_main "$@"
