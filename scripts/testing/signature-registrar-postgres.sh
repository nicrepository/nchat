#!/usr/bin/env bash
# Registrar authority (files/000025) on owned, network-none PostgreSQL, plus the
# real helper and sigtool in the pinned ClamAV image. No workstation DSN.
# Usage: signature-registrar-postgres.sh 16|17|18.6|postgres@sha256:<digest>
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
CLAMAV_IMAGE='clamav/clamav@sha256:ac15046e610610347c459afabea6683a52cd041c7a10adf5f050ebb05525d62d'
case "${1:-}" in
 16) PG_IMAGE='postgres@sha256:1a6ab3f5345eb6dbe04a1349529caabdb0ab09293a09590fad07b2246bfa4b54' ;;
 17) PG_IMAGE='postgres@sha256:31ba9c94a03ada9988f2bb493a22a75eef3a185884533e5cdbcd498ea835b08f' ;;
 18.6) PG_IMAGE='postgres@sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42' ;;
 postgres@sha256:*) PG_IMAGE="$1" ;;
 *) echo "usage: $0 16|17|18.6|postgres@sha256:<digest>" >&2; exit 2 ;;
esac
TASK_DIR="$(mktemp -d)"
PG="nchat-op2-registrar-pg-$$"
SOCKET="$PG-socket"
cleanup() {
 docker rm -f -v "$PG" >/dev/null 2>&1 || true
 docker volume rm "$SOCKET" >/dev/null 2>&1 || true
 rm -rf "$TASK_DIR"
}
trap cleanup EXIT

psql_as() { local user="$1" db="$2"; shift 2; docker exec -i "$PG" psql -X -q -v ON_ERROR_STOP=1 -U "$user" -d "$db" "$@"; }

migrate() {
 local db="$1" skip="${2:-}"
 docker exec -e DB="$db" -e SKIP="$skip" "$PG" bash -c 'set -e; shopt -s nullglob
  for schema in auth chat files notifications; do for f in /repo/migrations/$schema/*.up.sql; do
   [[ -n "$SKIP" && "$f" == *"$SKIP"* ]] && continue
   psql -X -q -U nchat_migrator -d "$DB" -v ON_ERROR_STOP=1 -f "$f"; done; done' >/dev/null
 psql_as postgres "$db" -f /repo/scripts/db/grant-runtime.sql
}

start_postgres() {
 docker volume create "$SOCKET" >/dev/null
 docker run -d --pull=never --name "$PG" --network none --label nchat.test=signature-registrar \
  --memory 512m --cpus 1 --tmpfs /var/lib/postgresql:rw,size=512m \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=nchat_registrar_test \
  --mount "type=volume,src=$SOCKET,dst=/var/run/postgresql" \
  --mount "type=bind,src=$ROOT/migrations,dst=/repo/migrations,readonly" \
  --mount "type=bind,src=$ROOT/scripts/db/grant-runtime.sql,dst=/repo/scripts/db/grant-runtime.sql,readonly" \
  --mount "type=bind,src=$ROOT/scripts/testing,dst=/repo/scripts/testing,readonly" "$PG_IMAGE" >/dev/null
 for _ in {1..60}; do
  if docker exec "$PG" pg_isready -h 127.0.0.1 -U postgres -d nchat_registrar_test >/dev/null 2>&1; then break; fi
  sleep 1
 done
 psql_as postgres nchat_registrar_test -c 'SELECT version();'
 psql_as postgres nchat_registrar_test <<'SQL'
CREATE ROLE nchat_migrator LOGIN; CREATE ROLE nchat_app LOGIN;
ALTER DATABASE nchat_registrar_test OWNER TO nchat_migrator;
CREATE DATABASE nchat_registrar_cycle OWNER nchat_migrator;
CREATE DATABASE nchat_registrar_e2e OWNER nchat_migrator;
CREATE ROLE nchat_file_ingest IN ROLE nchat_app; CREATE ROLE nchat_scan_worker; CREATE ROLE nchat_scan_verifier;
CREATE ROLE nchat_signature_registrar NOLOGIN;
CREATE ROLE nchat_fixture_ingest LOGIN IN ROLE nchat_file_ingest;
CREATE ROLE nchat_fixture_scanner LOGIN IN ROLE nchat_scan_worker;
CREATE ROLE nchat_fixture_verifier LOGIN IN ROLE nchat_scan_verifier;
CREATE ROLE nchat_fixture_registrar LOGIN IN ROLE nchat_signature_registrar;
CREATE ROLE nchat_fixture_norole LOGIN;
CREATE ROLE nchat_fixture_dual LOGIN IN ROLE nchat_signature_registrar, nchat_scan_verifier;
SQL
}

# Two registrars: the second blocks on the registry lock, then sees the first.
test_concurrency() {
 local db=nchat_registrar_test out="$TASK_DIR/concurrency" g4 g5 g6 now
 now="$(psql_as postgres "$db" -At -c "SELECT now()")"
 g4="SELECT files.register_signature_generation(encode(sha256('g4'),'hex'),'1.4.7',110,'$now'::timestamptz-interval '30 minutes')"
 g5="SELECT files.register_signature_generation(encode(sha256('g5'),'hex'),'1.4.7',112,'$now'::timestamptz-interval '10 minutes')"
 g6="SELECT files.register_signature_generation(encode(sha256('g6'),'hex'),'1.4.7',111,'$now'::timestamptz-interval '20 minutes')"
 psql_as nchat_fixture_registrar "$db" -At -c "BEGIN; $g4; SELECT pg_sleep(3); COMMIT;" >"$out.a" &
 local first=$!
 sleep 1
 psql_as nchat_fixture_registrar "$db" -At -c "$g4" >"$out.b"
 wait "$first"
 [[ "$(grep -c . "$out.a")" -ge 1 && "$(grep -x registered "$out.a")" == registered && "$(cat "$out.b")" == already_registered ]] || {
  echo 'concurrent duplicate registration not serialized' >&2; return 1; }
 psql_as nchat_fixture_registrar "$db" -At -c "BEGIN; $g5; SELECT pg_sleep(3); COMMIT;" >"$out.c" &
 first=$!
 sleep 1
 if psql_as nchat_fixture_registrar "$db" -At -c "$g6" >"$out.d" 2>&1; then
  echo 'concurrent downgrade accepted' >&2; return 1
 fi
 wait "$first"
 grep -q 'downgrade' "$out.d" || { cat "$out.d" >&2; return 1; }
 echo 'ok: concurrent duplicate idempotent, concurrent downgrade refused after the lock'
}

# Down restores the 000023/000024 contract exactly, drops retired rows, and
# refuses while any revocation exists.
test_cycle() {
 local db=nchat_registrar_cycle defs="SELECT md5(string_agg(pg_get_functiondef(p.oid),'' ORDER BY p.proname)) FROM pg_proc p WHERE p.pronamespace='files'::regnamespace AND p.proname IN ('persist_scan_receipt','scan_verifier_ready')"
 local before after
 migrate "$db" 000025_
 before="$(psql_as postgres "$db" -At -c "$defs")"
 psql_as nchat_migrator "$db" -f /repo/migrations/files/000025_signature_generation_registrar.up.sql
 psql_as postgres "$db" -c "UPDATE files.signature_policy SET max_age_seconds=86400"
 psql_as nchat_fixture_registrar "$db" -At -c "SELECT files.register_signature_generation(encode(sha256('c1'),'hex'),'1.4.7',1,now()-interval '2 hours')" >/dev/null
 psql_as nchat_fixture_registrar "$db" -At -c "SELECT files.register_signature_generation(encode(sha256('c2'),'hex'),'1.4.7',2,now()-interval '1 hour')" >/dev/null
 psql_as nchat_fixture_registrar "$db" -At -c "SELECT files.retire_superseded_signature_generations(encode(sha256('c2'),'hex'))" >/dev/null
 psql_as nchat_migrator "$db" -f /repo/migrations/files/000025_signature_generation_registrar.down.sql
 after="$(psql_as postgres "$db" -At -c "$defs")"
 [[ "$before" == "$after" ]] || { echo 'down did not restore the receipt contract' >&2; return 1; }
 [[ "$(psql_as postgres "$db" -At -c "SELECT string_agg(generation,',') FROM files.scan_receipt_generations")" == "$(psql_as postgres "$db" -At -c "SELECT encode(sha256('c2'),'hex')")" ]] || {
  echo 'down reopened a retired generation' >&2; return 1; }
 [[ "$(psql_as postgres "$db" -At -c "SELECT has_schema_privilege('nchat_signature_registrar','files','USAGE')")" == f ]] || {
  echo 'down left registrar schema access' >&2; return 1; }
 psql_as nchat_migrator "$db" -f /repo/migrations/files/000025_signature_generation_registrar.up.sql
 psql_as nchat_migrator "$db" -c "SELECT files.apply_signature_registrar_grants(); SELECT files.revoke_signature_generation(encode(sha256('c2'),'hex'),'cycle test')"
 if psql_as nchat_migrator "$db" -f /repo/migrations/files/000025_signature_generation_registrar.down.sql 2>"$TASK_DIR/down.err"; then
  echo 'down discarded a revocation' >&2; return 1
 fi
 grep -q 'revoked signature generations' "$TASK_DIR/down.err" || { cat "$TASK_DIR/down.err" >&2; return 1; }
 echo 'ok: up/down/up restores functions, drops retired rows, refuses to forget revocations'
}

# Real helper binary, sigtool and clamscan against the same PostgreSQL socket.
test_end_to_end() {
 local db=nchat_registrar_e2e
 migrate "$db"
 psql_as postgres "$db" -c "UPDATE files.signature_policy SET max_age_seconds=2592000"
 (cd "$ROOT/services/file-service" &&
  CGO_ENABLED=0 go build -cover -covermode=atomic -coverpkg=./cmd/clamav-signatures,./internal/signatures -o "$TASK_DIR/clamav-signatures" ./cmd/clamav-signatures &&
  CGO_ENABLED=0 go test -c -covermode=atomic -coverpkg=./cmd/clamav-signatures,./internal/signatures -o "$TASK_DIR/registrar.test" ./cmd/clamav-signatures)
 mkdir -p "$TASK_DIR/cover"
 chmod 0755 "$TASK_DIR" "$TASK_DIR/clamav-signatures" "$TASK_DIR/registrar.test"
 chmod 0777 "$TASK_DIR/cover"
 docker run --rm --pull=never --network none --user 100:101 --memory 2g --cpus 2 \
  --tmpfs /tmp:rw,size=1g,mode=1777 \
  --mount "type=volume,src=$SOCKET,dst=/pgsocket" \
  --mount "type=bind,src=$TASK_DIR,dst=/work,readonly" \
  --mount "type=bind,src=$TASK_DIR/cover,dst=/cover" \
  -e NCHAT_REGISTRAR_E2E=owned-network-none -e REGISTRAR_HELPER=/work/clamav-signatures -e GOCOVERDIR=/cover \
  -e REGISTRAR_DB="$db" --entrypoint /work/registrar.test "$CLAMAV_IMAGE" \
  -test.run '^TestRegistrarEndToEnd$' -test.v -test.timeout 20m -test.coverprofile /cover/e2e-test.out
 if [[ -n "${REGISTRAR_COVERAGE_DIR:-}" ]]; then
  mkdir -p "$REGISTRAR_COVERAGE_DIR"
  go tool covdata textfmt -i "$TASK_DIR/cover" -o "$REGISTRAR_COVERAGE_DIR/helper-${PG_IMAGE##*:}.out"
  cp "$TASK_DIR/cover/e2e-test.out" "$REGISTRAR_COVERAGE_DIR/e2e-${PG_IMAGE##*:}.out"
 fi
}

start_postgres
migrate nchat_registrar_test
echo "==> registrar SQL authority"
psql_as postgres nchat_registrar_test -f /repo/scripts/testing/signature-registrar.sql
echo "==> concurrency"
test_concurrency
echo "==> down/up cycle"
test_cycle
echo "==> helper end to end in the ClamAV image"
test_end_to_end
echo "signature registrar checks passed on $PG_IMAGE"
