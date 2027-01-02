#!/usr/bin/env bash
# Proves the production backup and restore procedure keeps least privilege.
#
#   scripts/db/postgres-restore-test.sh
#
# The failure this exists to catch is silent and late. A dump restored by the
# admin role leaves every table owned by the admin; nchat_migrator then cannot
# ALTER them, so the next migration fails -- and grant-runtime.sql fails with
# it, which takes nchat_app's access down too. Nothing notices at restore time.
# The database looks complete and is unmaintainable.
#
# So this walks the whole contract on a real PostgreSQL: bootstrap the roles,
# migrate as nchat_migrator, dump, restore into an empty database, and then
# require that migrations still apply and that nchat_app still has exactly the
# access it is supposed to have and no more.
#
# Requires Docker and nothing else -- it starts and removes its own container,
# needs no compose stack and no cluster, which is why it can be run on a laptop
# before a release. It is deliberately NOT in `pnpm ci`: the same reason
# migrations-smoke is not, a CI runner is not guaranteed a Docker daemon.
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
BOOTSTRAP="$ROOT_DIR/infra/k8s/overlays/k3s-prod/stateful/postgres-bootstrap.sh"
GRANTS="$ROOT_DIR/scripts/db/grant-runtime.sql"
MIGRATIONS="$ROOT_DIR/migrations"
# The image the production stateful layer pins, so the test exercises the
# version production actually runs -- extension trust rules in particular are a
# property of the server version.
IMAGE="${NCHAT_RESTORE_TEST_IMAGE:-postgres:16.10-alpine}"
CONTAINER="nchat-restore-test-$$"
# A second cluster from the same image: its first database reuses the source OID.
PEER_CONTAINER="nchat-restore-peer-$$"
# Test-local credentials for a throwaway container that is never published.
# Production's come from Secrets and are never handled by this script.
ADMIN_USER=nchat_admin_test
ADMIN_PASSWORD=test-admin-password
MIGRATOR_PASSWORD=test-migrator-password
APP_PASSWORD=test-app-password
SCHEMAS=(auth chat files)
GATE_RELEASE="blue=$(printf '%040d' 0):$(printf '%064d' 0)"

ERRORS=0
fail() { echo "  [FAIL] $*" >&2; ERRORS=$((ERRORS + 1)); }
ok() { echo "  [OK]   $*"; }

cleanup() { docker rm -f "$CONTAINER" "$PEER_CONTAINER" >/dev/null 2>&1 || true; }
trap cleanup EXIT

# Passwords travel as environment variables into the container, never as
# command-line arguments, so they stay out of the host's and the container's
# process listings.
as_admin() {
  docker exec -e PGPASSWORD="$ADMIN_PASSWORD" "$CONTAINER" \
    psql -U "$ADMIN_USER" -h 127.0.0.1 -d nchat -q -v ON_ERROR_STOP=1 "$@"
}
# client_min_messages=warning silences the "already exists, skipping" notices
# the idempotent migrations emit; a real error still stops the run through
# ON_ERROR_STOP.
as_migrator() {
  docker exec -e PGPASSWORD="$MIGRATOR_PASSWORD" \
    -e PGOPTIONS="-c client_min_messages=warning" "$CONTAINER" \
    psql -U nchat_migrator -h 127.0.0.1 -d nchat -q -v ON_ERROR_STOP=1 "$@"
}
as_app() {
  docker exec -e PGPASSWORD="$APP_PASSWORD" "$CONTAINER" \
    psql -U nchat_app -h 127.0.0.1 -d nchat -q -v ON_ERROR_STOP=1 "$@"
}
scalar() { as_admin -tA -c "$1" | tr -d '\r'; }

# expect_refusal <what> <sqlstate> <message> <command...>: the server must refuse
# the command with that SQLSTATE and message. Success fails the check, and so
# does a failure of any other kind -- no connection, no container, a syntax
# error, a missing file: none of them is the refusal being tested.
expect_refusal() {
  local what="$1" state="$2" message="$3" output
  shift 3
  if output="$("$@" -v VERBOSITY=verbose 2>&1)"; then
    fail "$what was accepted"
  elif ! grep -qF "ERROR:  $state: $message" <<<"$output"; then
    fail "$what failed for another reason than $state $message: $output"
  fi
}

start_postgres() {
  docker run -d --name "$CONTAINER" \
    -e POSTGRES_USER="$ADMIN_USER" \
    -e POSTGRES_PASSWORD="$ADMIN_PASSWORD" \
    -e POSTGRES_DB=nchat \
    "$IMAGE" >/dev/null
  # Ready means the connection every check makes: authenticated TCP to
  # 127.0.0.1. The image's entrypoint first runs a temporary server on the Unix
  # socket only (listen_addresses=''), so a socket probe passes before the real
  # server is up; only the real server accepts TCP.
  local attempt
  for attempt in $(seq 1 60); do
    if [[ "$(scalar "SELECT 1" 2>/dev/null)" == 1 ]]; then
      ok "postgres is accepting connections ($IMAGE)"
      return 0
    fi
    sleep 1
  done
  fail "postgres did not become ready"
  return 1
}

# The same script the stateful layer runs as a Job, not a copy of it.
run_bootstrap() {
  docker cp "$BOOTSTRAP" "$CONTAINER:/tmp/postgres-bootstrap.sh" >/dev/null
  docker exec \
    -e POSTGRES_MIGRATOR_PASSWORD="$MIGRATOR_PASSWORD" \
    -e POSTGRES_APP_PASSWORD="$APP_PASSWORD" \
    -e PGUSER="$ADMIN_USER" -e PGDATABASE=nchat \
    "$CONTAINER" sh /tmp/postgres-bootstrap.sh >/dev/null
}

apply_migrations() {
  local schema file files
  local -a inputs=()
  for schema in "${SCHEMAS[@]}"; do
    files="$(docker exec "$CONTAINER" sh -c "ls /tmp/migrations/$schema/*.up.sql 2>/dev/null | sort")"
    [[ -n "$files" ]] || { fail "no migrations found for $schema"; return 1; }
    while IFS= read -r file; do
      inputs+=(-f "$file")
    done <<<"$files"
  done
  as_migrator "${inputs[@]}" >/dev/null
}

# Everything nchat_migrator is supposed to own, and the count, so a restore that
# leaves objects behind is caught as well as one that misassigns them. Only a
# count is printed: a failed query or an empty or non-numeric answer fails the
# call, and the caller stops the run instead of comparing it as zero.
owned_tables() {
  local count
  count="$(scalar "SELECT count(*) FROM pg_tables
          WHERE schemaname = ANY(ARRAY['auth','chat','files'])
            AND tableowner = '$1'")" && [[ "$count" =~ ^[0-9]+$ ]] ||
    { fail "could not count the tables owned by $1 (got '$count')"; return 1; }
  echo "$count"
}

check_schema_owner() {
  local schema owner
  for schema in "${SCHEMAS[@]}"; do
    owner="$(scalar "SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = '$schema'")"
    [[ "$owner" == nchat_migrator ]] ||
      fail "schema $schema is owned by '${owner:-nothing}', expected nchat_migrator ($2)"
  done
}

# nchat_app must be able to read and write, and must not be able to change
# shape. Both halves matter: a restore that grants too little breaks the
# application, and one that grants too much quietly ends least privilege.
check_runtime_privileges() {
  local stage="$1"
  as_app -tA -c "SELECT count(*) FROM auth.users" >/dev/null 2>&1 ||
    fail "nchat_app cannot read auth.users ($stage)"
  expect_refusal "nchat_app creating a table ($stage)" 42501 "permission denied for schema auth" \
    as_app -c "CREATE TABLE auth.privilege_probe (id int)"
  # A probe nchat_app managed to create is its own, so only it can remove it.
  as_app -c "DROP TABLE IF EXISTS auth.privilege_probe" >/dev/null 2>&1 || true
  expect_refusal "nchat_app dropping a table ($stage)" 42501 "must be owner of table users" \
    as_app -c "DROP TABLE auth.users"
}

# The property a restore is for: the database can still be migrated afterwards.
# A column added and dropped again leaves the schema as it was found.
check_migrator_can_still_migrate() {
  local stage="$1"
  as_migrator -c "ALTER TABLE auth.users ADD COLUMN restore_probe integer" >/dev/null 2>&1 ||
    { fail "nchat_migrator cannot ALTER auth.users ($stage)"; return; }
  as_migrator -c "ALTER TABLE auth.users DROP COLUMN restore_probe" >/dev/null 2>&1 ||
    fail "nchat_migrator cannot DROP a column it just added ($stage)"
}

# ALTER DEFAULT PRIVILEGES only reaches objects created BY nchat_migrator, so a
# table made after the restore is the case that proves the grants are live
# rather than merely present on the restored tables.
check_default_privileges_reach_new_tables() {
  local stage="$1"
  as_migrator -c "CREATE TABLE auth.default_privilege_probe (id integer)" >/dev/null 2>&1 ||
    { fail "nchat_migrator cannot create a table ($stage)"; return; }
  as_app -c "INSERT INTO auth.default_privilege_probe VALUES (1)" >/dev/null 2>&1 ||
    fail "nchat_app cannot write to a table created after the restore; ALTER DEFAULT PRIVILEGES is not in effect ($stage)"
  as_migrator -c "DROP TABLE auth.default_privilege_probe" >/dev/null 2>&1 || true
}

recreate_database() {
  docker exec -e PGPASSWORD="$ADMIN_PASSWORD" "$CONTAINER" \
    psql -U "$ADMIN_USER" -h 127.0.0.1 -d postgres -q -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE nchat" -c "CREATE DATABASE nchat $1" >/dev/null
  run_bootstrap
}

# The whole point: restored objects belong to whoever runs pg_restore, so it
# is run as nchat_migrator. Running it as the admin is the bug this test
# exists for -- see check_restoring_as_admin_is_the_broken_path below.
restore_as_migrator() {
  docker exec -e PGPASSWORD="$MIGRATOR_PASSWORD" "$CONTAINER" \
    pg_restore -U nchat_migrator -h 127.0.0.1 -d nchat \
    --no-owner --exit-on-error /tmp/nchat.dump >/dev/null ||
    { fail "pg_restore as nchat_migrator failed"; return 1; }
}

recover_restore() {
  as_migrator -v approval_ref='#1216-restore-test' -v backup_proof="$1" \
    -f /tmp/recover-message-seq-restore.sql >/dev/null
}

# expect_integrity_refusal <what> <proof> [statement...]: in one transaction the
# admin applies the statements with the triggers off, then nchat_migrator
# recovers with the proof. The recovery must refuse for want of integrity
# evidence, not for any other reason; nothing is committed.
expect_integrity_refusal() {
  local what="$1" proof="$2" statement output
  local -a statements=(-c "SET session_replication_role = replica")
  shift 2
  for statement in "$@"; do statements+=(-c "$statement"); done
  statements+=(-c "SET session_replication_role = origin" -c "SET ROLE nchat_migrator"
    -c "SELECT message_sequence_private.recover('restore', '#1216-restore-test', '$proof')")
  if output="$(as_admin -1 "${statements[@]}" 2>&1)"; then
    fail "restore recovery accepted $what"
  elif ! grep -q 'missing verified integrity evidence' <<<"$output"; then
    fail "restore recovery of $what failed for another reason: $output"
  fi
}

refuse_unproved_restores() {
  expect_integrity_refusal "a wrong proof" "$(printf '%064d' 0)"
  expect_integrity_refusal "a proof of another snapshot" "$STALE_PROOF"
  expect_integrity_refusal "an altered counter" "$BACKUP_PROOF" \
    "UPDATE message_sequence_private.counters SET last_seq = last_seq + 1"
  expect_integrity_refusal "an altered message sequence" "$BACKUP_PROOF" \
    "UPDATE chat.messages SET message_seq = 0 WHERE message_seq = -1"
  expect_integrity_refusal "an altered system identifier" "$BACKUP_PROOF" \
    "UPDATE message_sequence_private.activation SET system_identifier = system_identifier + 1"
  [[ "$(scalar "SELECT count(*) FROM message_sequence_private.recovery_audit")" == 0 ]] ||
    fail "a refused recovery left an audit row"
  ok "wrong, stale and tampered proofs, counters, sequences and origins are refused"
}

# Grants, state, history below zero and the next publication above the counter.
check_restored_sequences() {
  as_migrator -f /tmp/grant-runtime.sql >/dev/null ||
    fail "grant-runtime.sql could not be re-applied after the restore"
  [[ "$(scalar "SELECT message_sequence_private.activation_state()")" == active ]] ||
    fail "the restore did not keep message sequencing active"
  [[ "$(as_app -tA -c "INSERT INTO chat.messages(workspace_id,channel_id,sender_id)
      SELECT workspace_id,id,gen_random_uuid() FROM chat.channels WHERE is_general LIMIT 1
      RETURNING message_seq" | tr -d '\r')" == 2 ]] ||
    fail "restored writer did not continue the sequence"
  [[ "$(scalar "SELECT string_agg(message_seq::text, ',' ORDER BY created_at) FROM chat.messages")" == '1,2,-1' ]] ||
    fail "the restore did not keep history below the publications"
}

# The read exposure gate (chat/000089) comes back saying it is open, and is not: it
# opens for this database again only with a reference of what was done after the
# restore. The controls it sealed have to survive the dump's own rewriting.
check_restored_exposure_gate() {
  [[ "$(scalar "SELECT is_open || ' ' || chat.exposure_collection_open() FROM chat.exposure_gate")" == 'true false' ]] ||
    fail "a restored exposure gate is not closed"
  expect_refusal "opening the restored exposure gate without accounting for the restore" 55000 \
    "read exposure collection stays closed: recovery: this database was restored" \
    as_migrator -v approval_ref='#1364-restore-test' -v writer_releases="$GATE_RELEASE" -f /tmp/open-exposure-collection.sql
  as_migrator -v approval_ref='#1364-restore-test' -v writer_releases="$GATE_RELEASE" -v restore_ref='#1364-restored' \
    -f /tmp/open-exposure-collection.sql >/dev/null ||
    fail "the restored exposure gate cannot be opened with its restore reference"
  [[ "$(scalar "SELECT chat.exposure_collection_open()")" == t ]] || fail "the exposure gate did not open after the restore"
}

# The disaster recovery the database OID alone cannot tell apart: a fresh cluster
# initialized like the source gives its database the source OID.
check_restore_into_another_cluster() {
  echo "--- restore into another cluster under the same database OID ---"
  local source="$CONTAINER"
  local CONTAINER="$PEER_CONTAINER"
  start_postgres || return
  # A failed query must not read as an answer: an empty identifier would pass
  # the "different system" check below.
  local peer_oid peer_system
  peer_oid="$(scalar "SELECT oid FROM pg_database WHERE datname = 'nchat'")" &&
    peer_system="$(scalar "SELECT system_identifier FROM pg_control_system()")" &&
    [[ "$peer_oid" =~ ^[0-9]+$ && "$peer_system" =~ ^[0-9]+$ ]] ||
    { fail "could not read the second cluster's database OID and system identifier"; return; }
  [[ "$peer_oid" == "$SOURCE_OID" ]] ||
    { fail "the second cluster did not reuse the source database OID ($peer_oid, source $SOURCE_OID); this case proves nothing"; return; }
  [[ "$peer_system" != "$SOURCE_SYSTEM" ]] ||
    { fail "the second cluster shares the source system identifier"; return; }
  run_bootstrap
  docker cp "$GRANTS" "$CONTAINER:/tmp/grant-runtime.sql" >/dev/null
  docker cp "$ROOT_DIR/scripts/db/recover-message-seq-restore.sql" "$CONTAINER:/tmp/recover-message-seq-restore.sql" >/dev/null
  docker cp "$ROOT_DIR/scripts/db/open-exposure-collection.sql" "$CONTAINER:/tmp/open-exposure-collection.sql" >/dev/null
  docker exec "$source" cat /tmp/nchat.dump | docker exec -i "$CONTAINER" sh -c 'cat > /tmp/nchat.dump' ||
    { fail "could not copy the dump to the second cluster"; return; }
  restore_as_migrator || return
  [[ "$(scalar "SELECT message_sequence_private.activation_state()")" == inconsistent ]] ||
    fail "restore into the second cluster did not detect replacement catalog identities"
  recover_restore "$BACKUP_PROOF" ||
    { fail "restore recovery refused a legitimate restore into another cluster under the same OID"; return; }
  [[ "$(scalar "SELECT count(*) FROM message_sequence_private.recovery_audit
       WHERE recovery_kind = 'restore' AND source_database = $SOURCE_OID AND restored_database = $SOURCE_OID
         AND source_system_identifier = $SOURCE_SYSTEM AND restored_system_identifier <> $SOURCE_SYSTEM")" == 1 ]] ||
    fail "the cross-cluster restore did not audit both clusters"
  check_restored_sequences
  check_restored_exposure_gate
  ok "restored into another cluster under the same OID with the source proof, sequences continuing"
}

main() {
  echo "=== production backup and restore test ==="
  echo
  command -v docker >/dev/null || { echo "docker is required" >&2; exit 1; }
  echo "--- postgres ---"
  start_postgres || exit 1
  echo

  echo "--- fresh database ---"
  run_bootstrap
  docker cp "$MIGRATIONS" "$CONTAINER:/tmp/migrations" >/dev/null
  docker cp "$GRANTS" "$CONTAINER:/tmp/grant-runtime.sql" >/dev/null
  docker cp "$ROOT_DIR/scripts/db/activate-message-seq.sql" "$CONTAINER:/tmp/activate-message-seq.sql" >/dev/null
  docker cp "$ROOT_DIR/scripts/db/recover-message-seq-restore.sql" "$CONTAINER:/tmp/recover-message-seq-restore.sql" >/dev/null
  docker cp "$ROOT_DIR/scripts/db/open-exposure-collection.sql" "$CONTAINER:/tmp/open-exposure-collection.sql" >/dev/null
  docker cp "$ROOT_DIR/scripts/db/backfill-message-seq.sh" "$CONTAINER:/tmp/backfill-message-seq.sh" >/dev/null
  apply_migrations
  as_migrator -f /tmp/grant-runtime.sql >/dev/null
  [[ "$(scalar "SELECT message_sequence_private.activation_state()")" == expanded ]] ||
    fail "a migration run activated message sequencing"
  expect_refusal "activation without an approval reference and writer releases" \
    22023 "approval_ref is required: activation is never implicit" \
    as_migrator -f /tmp/activate-message-seq.sql
  as_app -c "INSERT INTO chat.messages(workspace_id,channel_id,sender_id,created_at)
      SELECT workspace_id,id,gen_random_uuid(),'2099-01-01' FROM chat.channels WHERE is_general LIMIT 1" ||
    fail "could not seed an unsequenced historical message"
  as_migrator -v approval_ref='#1216-restore-test' \
    -v writer_releases="blue=$(printf '%040d' 0):$(printf '%064d' 0)" -f /tmp/activate-message-seq.sql >/dev/null ||
    fail "explicit message sequence activation failed"
  [[ "$(scalar "SELECT activated_by || ':' || activation_origin FROM message_sequence_private.activation")" == 'nchat_migrator:psql' ]] ||
    fail "activation did not capture the migration login and origin"
  [[ "$(as_app -tA -c "INSERT INTO chat.messages(workspace_id,channel_id,sender_id,created_at)
      SELECT workspace_id,id,gen_random_uuid(),'2020-01-01' FROM chat.channels WHERE is_general LIMIT 1
      RETURNING message_seq" | tr -d '\r')" == 1 ]] ||
    fail "fresh writer did not receive the first sequence"
  # A genuine proof of an earlier snapshot: the backfill below changes what it covers.
  STALE_PROOF="$(as_migrator -tA -c 'SELECT message_sequence_private.backup_proof()')"
  # Without it the "proof of another snapshot" refusal below would test no proof.
  [[ "$STALE_PROOF" =~ ^[0-9a-f]{64}$ ]] || { fail "stale proof unavailable"; exit 1; }
  backfill_output="$(docker exec -e PGPASSWORD="$MIGRATOR_PASSWORD" \
    -e MIGRATIONS_DATABASE_URL='postgresql://nchat_migrator@127.0.0.1/nchat' \
    "$CONTAINER" bash /tmp/backfill-message-seq.sh all 1)" ||
    fail "backfill-message-seq.sh failed"
  grep -q 'unsequenced visible messages remaining: 0' <<<"$backfill_output" ||
    fail "backfill did not complete"
  [[ "$(scalar "SELECT string_agg(message_seq::text, ',' ORDER BY created_at) FROM chat.messages")" == '1,-1' ]] ||
    fail "backfill did not distinguish history from the backdated publication"
  ok "backfill-message-seq.sh numbered only history under the activation barrier"
  # This test applies the files itself, so it writes the runner's record the gate reads.
  as_migrator -c "CREATE TABLE public.schema_migrations(domain text, filename text, dirty boolean, in_progress boolean)" \
    -c "INSERT INTO public.schema_migrations SELECT 'chat', '0000' || n || '_applied', false, false FROM generate_series(86, 89) n" \
    -v approval_ref='#1364-restore-test' -v writer_releases="$GATE_RELEASE" -f /tmp/open-exposure-collection.sql >/dev/null ||
    fail "the exposure gate did not open"
  BASELINE="$(owned_tables nchat_migrator)" || exit 1
  [[ "$BASELINE" -gt 0 ]] || fail "migrations created no tables owned by nchat_migrator"
  ok "migrations applied as nchat_migrator; it owns $BASELINE tables"
  # pgcrypto, citext and unaccent (chat 000072, issue #1303) are trusted
  # extensions, which is why a non-superuser migrator can install them -- and
  # therefore why it can restore them too.
  [[ "$(scalar "SELECT count(*) FROM pg_extension WHERE extname IN ('pgcrypto','citext','unaccent')")" -eq 3 ]] ||
    fail "the trusted extensions the migrations install are missing"
  check_schema_owner nchat_migrator "fresh"
  check_runtime_privileges "fresh"
  ok "nchat_app reads and writes; it cannot create or drop"
  echo

  echo "--- backup ---"
  # The disposable source is quiescent throughout this proof and its dump.
  BACKUP_PROOF="$(as_migrator -tA -c 'SELECT message_sequence_private.backup_proof()')"
  [[ "$BACKUP_PROOF" =~ ^[0-9a-f]{64}$ ]] || { fail "backup proof unavailable"; exit 1; }
  # As the admin, which can read every object regardless of owner, and named
  # explicitly: inside the container psql would otherwise default to the Unix
  # user, which is not this role.
  docker exec -e PGPASSWORD="$ADMIN_PASSWORD" "$CONTAINER" \
    pg_dump -U "$ADMIN_USER" -h 127.0.0.1 -d nchat \
    --format=custom --no-owner --no-privileges -f /tmp/nchat.dump >/dev/null ||
    { fail "pg_dump failed"; exit 1; }
  [[ "$(docker exec "$CONTAINER" sh -c 'test -s /tmp/nchat.dump && echo yes')" == yes ]] ||
    fail "the dump file is empty"
  ok "custom-format dump created, without owners and without privileges"
  echo

  SOURCE_OID="$(scalar "SELECT oid FROM pg_database WHERE datname = 'nchat'")"
  SOURCE_SYSTEM="$(scalar "SELECT system_identifier FROM pg_control_system()")"

  echo "--- the source cluster and OID never pass as a restore ---"
  recreate_database "OID $SOURCE_OID"
  restore_as_migrator || return
  [[ "$(scalar "SELECT oid FROM pg_database WHERE datname = 'nchat'")" == "$SOURCE_OID" ]] ||
    fail "the database was not recreated under the source OID; this case proves nothing"
  expect_integrity_refusal "the source cluster and OID" "$BACKUP_PROOF"
  [[ "$(scalar "SELECT message_sequence_private.activation_state()")" == inconsistent ]] ||
    fail "a refused recovery changed the activation state"
  ok "DROP and CREATE under the same OID in the same cluster is refused, even with the source proof"
  echo

  echo "--- restore into an empty database ---"
  recreate_database ""
  restore_as_migrator || return
  [[ "$(scalar "SELECT message_sequence_private.activation_state()")" == inconsistent ]] ||
    fail "restore did not detect replacement catalog identities"
  expect_refusal "the grant hook on an unverified restore" \
    55000 "message sequence activation is inconsistent; follow the reviewed recovery procedure" \
    as_migrator -f /tmp/grant-runtime.sql
  refuse_unproved_restores
  recover_restore "$BACKUP_PROOF" || { fail "explicit restore verification failed"; exit 1; }
  [[ "$(scalar "SELECT count(*) FROM message_sequence_private.recovery_audit
       WHERE recovered_by = 'nchat_migrator' AND recovery_kind = 'restore'
         AND (source_system_identifier, source_database) = ($SOURCE_SYSTEM, $SOURCE_OID)
         AND restored_system_identifier = $SOURCE_SYSTEM AND restored_database <> $SOURCE_OID")" == 1 ]] ||
    fail "verified restore did not audit the migration identity, its origin and its destination"
  check_restored_sequences
  check_restored_exposure_gate
  ok "restored as nchat_migrator and re-applied the runtime grants"
  echo

  echo "--- after restore ---"
  RESTORED="$(owned_tables nchat_migrator)" || exit 1
  [[ "$RESTORED" -eq "$BASELINE" ]] ||
    fail "nchat_migrator owns $RESTORED tables after the restore, expected $BASELINE"
  ADMIN_OWNED="$(owned_tables "$ADMIN_USER")" || exit 1
  [[ "$ADMIN_OWNED" -eq 0 ]] ||
    fail "tables in the application schemas are owned by the admin role after the restore"
  check_schema_owner nchat_migrator "after restore"
  ok "every schema and all $RESTORED tables are owned by nchat_migrator"
  check_migrator_can_still_migrate "after restore"
  ok "nchat_migrator can still apply DDL"
  check_runtime_privileges "after restore"
  ok "nchat_app still reads and writes, and still cannot create or drop"
  check_default_privileges_reach_new_tables "after restore"
  ok "ALTER DEFAULT PRIVILEGES still reaches tables created after the restore"
  echo

  check_restore_into_another_cluster
  echo

  check_restoring_as_admin_is_the_broken_path
  echo

  [[ "$ERRORS" -eq 0 ]] || {
    echo "backup and restore test failed with $ERRORS error(s)." >&2
    exit 1
  }
  echo "production backup and restore test passed."
}

# The negative case, stated as a test so the procedure cannot be "simplified"
# back into the failure it was written to avoid. Restoring as the admin must
# leave a database nchat_migrator cannot migrate.
check_restoring_as_admin_is_the_broken_path() {
  echo "--- restoring as the admin role is refused by reality ---"
  docker exec -e PGPASSWORD="$ADMIN_PASSWORD" "$CONTAINER" \
    psql -U "$ADMIN_USER" -h 127.0.0.1 -d postgres -q -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE nchat" -c "CREATE DATABASE nchat" >/dev/null
  run_bootstrap
  # The preconditions, or the refusal below proves nothing: the admin restore
  # ran, and it left the schemas it created and every table owned by the admin.
  # nchat_migrator then cannot even reach auth.users.
  local output admin_owned errors_before="$ERRORS"
  output="$(docker exec -e PGPASSWORD="$ADMIN_PASSWORD" "$CONTAINER" \
    pg_restore -U "$ADMIN_USER" -h 127.0.0.1 -d nchat --no-owner --exit-on-error /tmp/nchat.dump 2>&1)" ||
    { fail "pg_restore as the admin failed; this case proves nothing: $output"; return; }
  admin_owned="$(owned_tables "$ADMIN_USER")" || exit 1
  [[ "$admin_owned" -eq "$BASELINE" ]] ||
    { fail "the admin restore left $admin_owned of $BASELINE tables owned by the admin; this case proves nothing"; return; }
  [[ "$(scalar "SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'auth'")" == "$ADMIN_USER" ]] ||
    { fail "the admin restore did not leave schema auth owned by the admin; this case proves nothing"; return; }
  expect_refusal "nchat_migrator altering a table the admin restored" 42501 "permission denied for schema auth" \
    as_migrator -c "ALTER TABLE auth.users ADD COLUMN should_not_work integer"
  if [[ "$ERRORS" -eq "$errors_before" ]]; then
    ok "an admin-owned restore leaves nchat_migrator unable to migrate, as documented"
  fi
}

main "$@"
