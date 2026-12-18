#!/usr/bin/env bash
# Release-upgrade rehearsal on owned, disposable PostgreSQL with production-like TLS.
#
# For each NCHAT_PG_VERSIONS major (16.10, 17, 18.6) the server runs with ssl=on,
# ssl_min_protocol_version=TLSv1.3, scram-sha-256 and a hostssl-only pg_hba, and the
# repository's own migrator (scripts/db/run-migrations.sh, the Dockerfile.migrations
# entrypoint, on its postgres:16.10-alpine base, uid 70, read-only root) connects with
# sslmode=verify-full against a throwaway CA. Only nchat_migrator and nchat_app exist,
# as in production, until the dedicated receipt roles are added on purpose.
#
#   1. NCHAT_PG_RELEASE_PATH: the first ref is the production baseline; each later
#      stop (a git ref, or `worktree` for the checkout including untracked files)
#      is migrated with that tree's migrator and grant hook. Synthetic rows only.
#   2. Old-release statements still work as nchat_app on the new schema (Blue/Green).
#   3. Down to the baseline, schema diff against the baseline, and up again.
#   4. Dedicated roles created after the upgrade (production order), grant hook
#      re-applied, synthetic activation; every login passes
#      scripts/db/verify-file-receipt-runtime.sql over TLS.
#   5. Re-running the baseline migrator after activation reopens receipt authority;
#      re-applying the target grant hook closes it again. A down is then refused.
#   6. NCHAT_PG_GO_INTEGRATION=true: scripts/ci/go-integration-test.sh over verify-full.
#
# NCHAT_PG_EVIDENCE_DIR keeps schema snapshots, diffs and server facts.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
# shellcheck source=scripts/testing/postgres-images.sh
source "$ROOT/scripts/testing/postgres-images.sh"
postgres_versions_valid
read -r -a STOPS <<<"${NCHAT_PG_RELEASE_PATH:-7280865 release/2026.11.04 worktree}"
(( ${#STOPS[@]} >= 2 )) || { echo 'NCHAT_PG_RELEASE_PATH needs a baseline and a target' >&2; exit 2; }
CLIENT_IMAGE="$(postgres_image 16)" # Dockerfile.migrations base: production's psql client
VALKEY_IMAGE='valkey/valkey:8.1.3-alpine@sha256:d827e7f7552cdee40cc7482dbae9da020f42bc47669af6f71182a4ef76a22773'
PG_HOST=postgres.nchat-op2.test
WORK="$(mktemp -d /tmp/nchat-op2-pgrel.XXXXXXXX)"
chmod 0755 "$WORK" # the migrator runs as uid 70, like the production Job
EVIDENCE="${NCHAT_PG_EVIDENCE_DIR:-$WORK/evidence}"
mkdir -p "$EVIDENCE"
CONTAINERS=(); NETWORK=""
cleanup() {
 local name
 for name in "${CONTAINERS[@]}"; do docker rm -f -v "$name" >/dev/null 2>&1 || true; done
 if [[ -n "$NETWORK" ]]; then docker network rm "$NETWORK" >/dev/null 2>&1 || true; fi
 rm -rf -- "$WORK"
}
trap cleanup EXIT

make_tls() {
 local dir="$WORK/tls" other="$WORK/other-ca"
 mkdir -p "$dir" "$other"
 openssl req -x509 -nodes -days 1 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -subj /CN=nchat-op2-test-ca \
  -keyout "$dir/ca.key" -out "$dir/ca.crt" 2>/dev/null
 openssl req -x509 -nodes -days 1 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -subj /CN=nchat-op2-other-ca \
  -keyout "$other/ca.key" -out "$other/ca.crt" 2>/dev/null
 openssl req -new -nodes -newkey ec -pkeyopt ec_paramgen_curve:P-256 -subj "/CN=$PG_HOST" \
  -keyout "$dir/server.key" -out "$WORK/server.csr" 2>/dev/null
 openssl x509 -req -days 1 -in "$WORK/server.csr" -CA "$dir/ca.crt" -CAkey "$dir/ca.key" -CAcreateserial \
  -extfile <(printf 'subjectAltName=DNS:%s,DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' "$PG_HOST") \
  -out "$dir/server.crt" 2>/dev/null
 printf '%s\n' 'local all postgres trust' 'hostssl all all 0.0.0.0/0 scram-sha-256' \
  'hostssl all all ::/0 scram-sha-256' >"$dir/pg_hba.conf"
 rm -f "$dir/ca.key" "$other/ca.key" "$WORK/server.csr"
 chmod 0644 "$dir"/* "$other/ca.crt"
}

start_server() {
 local version="$1" image
 image="$(postgres_image "$version")"
 PG="nchat-op2-pgrel-$version-$$"; CONTAINERS+=("$PG")
 docker run -d --pull=never --name "$PG" --network "$NETWORK" --network-alias "$PG_HOST" \
  -p 127.0.0.1::5432 --memory 3g --cpus 2 --tmpfs /var/lib/postgresql:rw,size=2g \
  -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" \
  --mount "type=bind,source=$WORK/tls,target=/tls-src,readonly" --entrypoint bash "$image" -c \
  'install -d -o postgres -m 700 /tmp/tls && install -o postgres -m 600 /tls-src/server.key /tmp/tls/server.key &&
   install -o postgres -m 644 /tls-src/server.crt /tls-src/pg_hba.conf /tmp/tls/ &&
   exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/tls/server.crt -c ssl_key_file=/tmp/tls/server.key \
    -c ssl_min_protocol_version=TLSv1.3 -c password_encryption=scram-sha-256 -c hba_file=/tmp/tls/pg_hba.conf \
    -c max_connections=300' >/dev/null
 for _ in {1..120}; do
  if docker exec "$PG" pg_isready -q -U postgres 2>/dev/null && DB=postgres super -c 'SELECT 1' >/dev/null 2>&1; then return 0; fi
  sleep 0.5
 done
 docker logs "$PG" >&2; return 1
}

super() { docker exec -i "$PG" psql -XAtq -v ON_ERROR_STOP=1 -U postgres -d "${DB:-nchat}" "$@"; }
dsn() { echo "postgresql://$1:$2@$PG_HOST:5432/${3:-nchat}?sslmode=verify-full&sslrootcert=/ca/ca.crt"; }

# Production client: psql from the migrator base, as uid 70, read-only root.
client() {
 docker run --rm -i --pull=never --network "$NETWORK" --user 70:70 --read-only --cap-drop ALL \
  --security-opt no-new-privileges --tmpfs /tmp:rw,size=16m --mount "type=bind,source=$WORK,target=/work,readonly" \
  --mount "type=bind,source=${CA_DIR:-$WORK/tls},target=/ca,readonly" "$@"
}
as_role() { local url; url="$(dsn "$1" "$2")"; shift 2; client "$CLIENT_IMAGE" psql -X -v ON_ERROR_STOP=1 "$url" "$@"; }

bootstrap() {
 MIGRATOR_PW="$(openssl rand -hex 24)"; APP_PW="$(openssl rand -hex 24)"; IT_PW="$(openssl rand -hex 24)"
 DB=postgres super -v mig="$MIGRATOR_PW" -v app="$APP_PW" -v it="$IT_PW" <<'SQL'
CREATE ROLE nchat_migrator LOGIN PASSWORD :'mig';
CREATE ROLE nchat_app LOGIN PASSWORD :'app';
CREATE ROLE nchat_it LOGIN SUPERUSER PASSWORD :'it';
CREATE DATABASE nchat OWNER nchat_migrator;
SQL
 super -c 'CREATE EXTENSION citext; CREATE EXTENSION pgcrypto;'
}

# TLS 1.3 + verify-full accepted; plaintext, TLS 1.2, wrong CA and wrong name refused.
check_tls() {
 local got url
 got="$(as_role nchat_app "$APP_PW" -Atc 'SELECT version||'"' '"'||cipher FROM pg_stat_ssl WHERE pid=pg_backend_pid()')"
 [[ "$got" == TLSv1.3* ]] || { echo "unexpected TLS session: $got" >&2; return 1; }
 echo "TLS ok: nchat_app $got (verify-full, scram-sha-256)"
 url="postgresql://nchat_app:$APP_PW@$PG_HOST:5432/nchat"
 refuse 'plaintext' "$url?sslmode=disable"
 refuse 'TLS 1.2 maximum' "$url?sslmode=verify-full&sslrootcert=/ca/ca.crt&ssl_max_protocol_version=TLSv1.2"
 refuse 'unknown CA' "$url?sslmode=verify-full&sslrootcert=/work/other-ca/ca.crt"
 refuse 'name outside SAN' "postgresql://nchat_app:$APP_PW@$(docker inspect -f "{{(index .NetworkSettings.Networks \"$NETWORK\").IPAddress}}" "$PG"):5432/nchat?sslmode=verify-full&sslrootcert=/ca/ca.crt"
}
refuse() {
 if client "$CLIENT_IMAGE" psql -X "$2" -Atc 'SELECT 1' >/dev/null 2>&1; then echo "TLS: $1 was accepted" >&2; return 1; fi
 echo "TLS refused as expected: $1"
}

tree_of() {
 [[ "$1" == worktree ]] && { echo "$ROOT"; return; }
 local dir; dir="$WORK/tree-$(tr -c 'A-Za-z0-9.\n' _ <<<"$1")"
 if [[ ! -d "$dir" ]]; then
  mkdir -p "$dir"
  git -C "$ROOT" archive "$1" migrations scripts/db | tar -x -C "$dir"
 fi
 echo "$dir"
}

# The production Job: run-migrations.sh up (migrate.sh + grant hook) as uid 70.
# migrate.sh exits 0 and records a migration whose SQL failed (errexit is off
# under its advisory lock), so any psql ERROR in the output fails this step.
migrate() {
 local tree log rc=0; tree="$(tree_of "$1")"; shift
 log="$(mktemp "$EVIDENCE/$LABEL-migrate.XXXXXX")"
 client --mount "type=bind,source=$tree/migrations,target=/app/migrations,readonly" \
  --mount "type=bind,source=$tree/scripts/db,target=/app/scripts/db,readonly" -w /app \
  -e MIGRATIONS_DATABASE_URL="$(dsn nchat_migrator "$MIGRATOR_PW")" --entrypoint /app/scripts/db/run-migrations.sh \
  "$CLIENT_IMAGE" "$@" >"$log" 2>&1 || rc=$?
 grep -v 'already exists, skipping' "$log"
 if grep -q 'ERROR:' "$log"; then echo "migrator reported an SQL error ($log)" >&2; return 1; fi
 return "$rc"
}

up_count() { find "$(tree_of "$1")/migrations" -name '*.up.sql' | wc -l; }
applied() { super -c 'SELECT count(*) FILTER (WHERE NOT dirty AND NOT in_progress)||'"'/'"'||count(*) FROM public.schema_migrations'; }
snapshot() { docker exec "$PG" pg_dump -U postgres -d nchat --schema-only --no-comments | grep -v '^--' | grep -v '^\\\(un\)\?restrict' | sed '/^$/d' >"$EVIDENCE/$1.sql"; }
rows() { super -c "SELECT string_agg(status||'='||n,',' ORDER BY status) FROM (SELECT status,count(*) n FROM files.attachments GROUP BY status) s"; }

seed() {
 as_role nchat_app "$APP_PW" -q <<'SQL'
INSERT INTO files.attachments(workspace_id,uploader_id,destination_kind,channel_id,original_filename,declared_mime,
 storage_provider,storage_object_key,envelope_version,dek_wrap_version,wrapped_dek,kek_key_id,status)
SELECT gen_random_uuid(),gen_random_uuid(),'channel',gen_random_uuid(),'synthetic-'||s||'-'||g||'.txt','text/plain',
 'seaweedfs','release-rehearsal/'||s||'/'||g,1,2,'\x01','test-only',s
FROM unnest(ARRAY['pending_upload','pending_scan','clean','rejected','failed','deleted']) s, generate_series(1,5) g;
SQL
}

# Statements of release 2026.10.14 (attachment_store.go) as nchat_app, pre-activation.
old_release_writes() {
 as_role nchat_app "$APP_PW" -q <<'SQL'
UPDATE files.attachments SET status='pending_scan',size_bytes=1,ciphertext_size_bytes=29,uploaded_at=now(),
 scan_next_attempt_at=now(),updated_at=now() WHERE id=(SELECT id FROM files.attachments WHERE status='pending_upload' LIMIT 1) AND status='pending_upload';
UPDATE files.attachments SET status='clean',scan_next_attempt_at=NULL,updated_at=now()
 WHERE id=(SELECT id FROM files.attachments WHERE status='pending_scan' LIMIT 1) AND deleted_at IS NULL AND status IN ('pending_scan','clean');
UPDATE files.attachments SET status='rejected',scan_next_attempt_at=NULL,updated_at=now()
 WHERE id=(SELECT id FROM files.attachments WHERE status='pending_scan' LIMIT 1) AND deleted_at IS NULL AND status IN ('pending_scan','clean','rejected');
SQL
 echo 'old release upload/clean/reject statements accepted on the new schema'
}

authority() { super -f - <"$ROOT/scripts/testing/scan-receipt-authority.sql" 2>&1; }

# Production order: the dedicated roles appear after 000023, so only the re-applied
# grant hook can reach them. Before activation the shared role still holds the legacy
# approval path, so ingest/preview audits are expected to refuse; recorded, not asserted.
dedicated_roles() {
 AUDIT=""
 FIXTURE_PW="$(openssl rand -hex 24)"
 super -v pw="$FIXTURE_PW" <<'SQL'
CREATE ROLE nchat_file_ingest IN ROLE nchat_app; CREATE ROLE nchat_scan_worker; CREATE ROLE nchat_scan_verifier;
CREATE ROLE nchat_fixture_ingest LOGIN PASSWORD :'pw' IN ROLE nchat_file_ingest;
CREATE ROLE nchat_fixture_scanner LOGIN PASSWORD :'pw' IN ROLE nchat_scan_worker;
CREATE ROLE nchat_fixture_verifier LOGIN PASSWORD :'pw' IN ROLE nchat_scan_verifier;
CREATE ROLE nchat_fixture_preview LOGIN PASSWORD :'pw' IN ROLE nchat_app;
SQL
 migrate worktree up >/dev/null # the documented re-application of migrations + grant hook
 audit_logins 'before activation'
}

audit_logins() {
 local workload outcome
 for workload in ingest scanner verifier preview; do
  if outcome="$(as_role "nchat_fixture_$workload" "$FIXTURE_PW" -v "workload=$workload" -q \
   <"$ROOT/scripts/db/verify-file-receipt-runtime.sql" 2>&1)"; then outcome=accepted
  else outcome="refused: $(grep -m1 -o 'ERROR:.*' <<<"$outcome")"; fi
  echo "runtime identity over TLS ($1) $workload: $outcome"
  AUDIT="$AUDIT $workload=${outcome%%:*}"
 done
}

# Synthetic activation (scan-receipt-policy.sql), then every login must pass and 000023 stays.
activate() {
 # scan-receipt-policy.sql claims the oldest due row; defer the seeded backlog.
 super -c "UPDATE files.attachments SET scan_next_attempt_at=now()+interval '1 day' WHERE status='pending_scan'"
 if ! super -f - <"$ROOT/scripts/testing/scan-receipt-policy.sql" >"$EVIDENCE/$LABEL-policy.log" 2>&1; then
  grep -m3 'ERROR' "$EVIDENCE/$LABEL-policy.log" >&2; return 1
 fi
 echo "synthetic activation: $(grep -c NOTICE "$EVIDENCE/$LABEL-policy.log") policy checks (scan-receipt-policy.sql)"
 authority | grep -E 'NOTICE|ERROR'
 if as_role nchat_app "$APP_PW" -qc "UPDATE files.attachments SET status='clean',scan_next_attempt_at=NULL,updated_at=now()
  WHERE id=(SELECT id FROM files.attachments WHERE status='pending_scan' LIMIT 1) AND status IN ('pending_scan','clean')" \
  >"$EVIDENCE/$LABEL-old-clean-after-activation.log" 2>&1; then
  echo 'old release approved an attachment after activation' >&2; return 1
 fi
 echo "old release approval refused after activation: $(grep -m1 -o 'ERROR:.*' "$EVIDENCE/$LABEL-old-clean-after-activation.log")"
 AUDIT=""; audit_logins 'after activation'
 [[ "$AUDIT" == " ingest=accepted scanner=accepted verifier=accepted preview=accepted" ]] || { echo "audit: $AUDIT" >&2; return 1; }
}

# Last: a refused down leaves schema_migrations dirty, which blocks every later run.
# Later migrations (000025+) may roll back on their own; 000024/000023 must not.
# The refused rows are then missing from schema_migrations although their schema
# stays: the bookkeeping drift that migrate.sh's ignored errors produce.
down_refused() {
 local steps log="$EVIDENCE/$LABEL-down-refused.log"
 steps="$(find "$ROOT/migrations/files" -name '*.up.sql' -printf '%f\n' | awk '$0 >= "000023"' | wc -l)"
 if migrate worktree down --steps "$steps" >"$log" 2>&1 \
  || [[ "$(super -c 'SELECT files.scan_receipts_enabled()')" != t ]]; then
  echo 'activated authority accepted a down migration' >&2; return 1
 fi
 echo "down after activation refused: $(grep -o 'ERROR:  [a-z].*' "$log" | tr '\n' ';')"
 echo "receipts still enabled; schema_migrations clean/total now $(applied) (rows of the refused downs deleted)"
}

regrant_hazard() {
 migrate "${STOPS[0]}" up >/dev/null
 if authority >"$WORK/hazard.log"; then echo 'baseline grant hook left receipt authority closed'
 else echo "HAZARD confirmed: baseline grant hook reopens authority: $(grep -m1 -o 'ERROR:.*' "$WORK/hazard.log")"; fi
 migrate worktree up >/dev/null
 authority | grep -E 'NOTICE|ERROR'
}

down_and_up() {
 local steps=$(( $(up_count worktree) - $(up_count "${STOPS[0]}") ))
 migrate worktree down --steps "$steps" | tail -n 2
 migrate "${STOPS[0]}" up >/dev/null
 snapshot "$LABEL-after-down"
 if diff -u "$EVIDENCE/$LABEL-${STOPS[0]//\//_}.sql" "$EVIDENCE/$LABEL-after-down.sql" >"$EVIDENCE/$LABEL-down.diff"; then
  echo 'down: schema identical to the baseline'
 else
  echo "down: residual schema difference ($(grep -c '^[-+][^-+]' "$EVIDENCE/$LABEL-down.diff") lines, $LABEL-down.diff)"
 fi
 echo "rows after down: $(rows)"
 migrate worktree up | tail -n 1
 echo "re-up: schema_migrations clean/total $(applied); rows $(rows)"
}

facts() {
 super >"$EVIDENCE/$LABEL-facts.txt" 2>&1 <<'SQL'
SELECT 'server_version='||current_setting('server_version');
SELECT 'data_checksums='||current_setting('data_checksums');
SELECT 'pgcrypto='||extversion FROM pg_extension WHERE extname='pgcrypto';
SELECT 'citext='||extversion FROM pg_extension WHERE extname='citext';
SELECT 'public_acl='||coalesce(nspacl::text,'default') FROM pg_namespace WHERE nspname='public';
SELECT 'public_owner='||nspowner::regrole FROM pg_namespace WHERE nspname='public';
SELECT 'app_can_create_in_public='||has_schema_privilege('nchat_app','public','CREATE');
SELECT 'uuidv7='||EXISTS(SELECT FROM pg_proc WHERE proname='uuidv7');
SELECT 'pg_maintain_role='||EXISTS(SELECT FROM pg_roles WHERE rolname='pg_maintain');
SELECT 'migrator_attachments_acl='||coalesce(relacl::text,'owner-default') FROM pg_class WHERE oid='files.attachments'::regclass;
SELECT 'security_definer_functions='||count(*) FROM pg_proc WHERE prosecdef AND pronamespace IN ('files'::regnamespace,'chat'::regnamespace);
SELECT 'public_execute_files_functions='||count(*) FROM pg_proc WHERE pronamespace='files'::regnamespace AND has_function_privilege('public',oid,'EXECUTE');
SET client_min_messages=warning; SET password_encryption='md5';
CREATE ROLE nchat_op2_md5_probe PASSWORD 'synthetic-only'; DROP ROLE nchat_op2_md5_probe;
SQL
 if super -c "SELECT has_table_privilege('nchat_app','files.attachments','MAINTAIN')" >>"$EVIDENCE/$LABEL-facts.txt" 2>&1; then
  echo 'maintain_privilege=recognised' >>"$EVIDENCE/$LABEL-facts.txt"
 else echo 'maintain_privilege=unrecognised' >>"$EVIDENCE/$LABEL-facts.txt"; fi
}

go_integration() {
 local port valkey base db
 port="$(docker port "$PG" 5432/tcp | head -n1 | sed 's/.*://')"
 for db in nchat_test admin_test auth_test media_test search_test channel_creation_test message_sequence_test; do
  DB=postgres super -c "CREATE DATABASE $db OWNER nchat_it"
 done
 valkey="nchat-op2-valkey-$$"; CONTAINERS+=("$valkey")
 docker run -d --pull=never --name "$valkey" -p 127.0.0.1::6379 --memory 256m "$VALKEY_IMAGE" >/dev/null
 base="postgresql://nchat_it:$IT_PW@localhost:$port"
 local q="sslmode=verify-full&sslrootcert=$WORK/tls/ca.crt"
 CHAT_TEST_DATABASE_URL="$base/nchat_test?$q" ADMIN_TEST_DATABASE_URL="$base/admin_test?$q" \
  AUTH_TEST_DATABASE_URL="$base/auth_test?$q" MEDIA_TEST_DATABASE_URL="$base/media_test?$q" \
  SEARCH_TEST_DATABASE_URL="$base/search_test?$q" CHANNEL_CREATION_TEST_DATABASE_URL="$base/channel_creation_test?$q" \
  MESSAGE_SEQ_TEST_DATABASE_URL="$base/message_sequence_test?$q" \
  CHAT_TEST_VALKEY_URL="redis://127.0.0.1:$(docker port "$valkey" 6379/tcp | head -n1 | sed 's/.*://')" \
  bash "$ROOT/scripts/ci/go-integration-test.sh" || return 1
 echo 'go integration suites passed over verify-full (pg_hba admits only hostssl on TCP)'
}

rehearse() {
 local version="$1" stop
 LABEL="pg$version"
 NETWORK="nchat-op2-pgrel-net-$version-$$"; docker network create "$NETWORK" >/dev/null
 start_server "$version"; bootstrap
 echo "==> release rehearsal on PostgreSQL $(super -c 'SHOW server_version')"
 check_tls
 for stop in "${STOPS[@]}"; do
  migrate "$stop" up | tail -n 1
  [[ "$stop" == "${STOPS[0]}" ]] && seed
  snapshot "$LABEL-${stop//\//_}"
  echo "at $stop: schema_migrations clean/total $(applied) (tree has $(up_count "$stop")); rows $(rows)"
 done
 old_release_writes
 down_and_up
 dedicated_roles
 activate
 regrant_hazard
 down_refused
 facts
 # A Go suite failure is reported per version without hiding the other versions.
 if [[ "${NCHAT_PG_GO_INTEGRATION:-true}" == true ]] && ! go_integration; then GO_FAILED+=" $version"; fi
 docker rm -f -v "${CONTAINERS[@]}" >/dev/null; CONTAINERS=()
 docker network rm "$NETWORK" >/dev/null; NETWORK=""
}

GO_FAILED=""
make_tls
for version in $NCHAT_PG_VERSIONS; do rehearse "$version"; done
if [[ -n "$GO_FAILED" ]]; then echo "Go integration failed on PostgreSQL majors:$GO_FAILED" >&2; exit 1; fi
echo "Release rehearsal passed for PostgreSQL majors: $NCHAT_PG_VERSIONS"
