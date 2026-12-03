#!/usr/bin/env bash
# Owned, network-none PostgreSQL matrix (16.10, 17, 18.6; NCHAT_PG_VERSIONS selects);
# no workstation DSN or user attachments.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
# shellcheck source=scripts/testing/postgres-images.sh
source "$ROOT/scripts/testing/postgres-images.sh"
postgres_versions_valid
case "${1:-}" in
 "") receipts=false ;;
 --receipts) receipts=true ;;
 *) exit 2 ;;
esac
TASK_DIR="$(mktemp -d)"
CONTAINERS=()
cleanup() { for name in "${CONTAINERS[@]}"; do docker rm -f -v "$name" >/dev/null; done; rm -rf "$TASK_DIR"; }
trap cleanup EXIT
if [[ "$receipts" == false ]]; then
 (cd "$ROOT/services/file-service" && CGO_ENABLED=0 go test -c -covermode=atomic ./internal/storage -o "$TASK_DIR/storage.test")
fi

test_runtime_logins() {
 local container="$1" workload output
 local audit="$ROOT/scripts/db/verify-file-receipt-runtime.sql"
 for workload in ingest scanner verifier preview; do
  docker exec -i "$container" psql -X -U "nchat_fixture_$workload" -d nchat_scan_test \
   -v "workload=$workload" < "$audit"
 done
 if output="$(docker exec -i "$container" psql -X -U nchat_app -d nchat_scan_test \
  -v workload=preview < "$audit" 2>&1)" || [[ "$output" != *"file receipt runtime identity rejected"* ]]; then
  echo 'preview check did not reject the shared database login' >&2
  return 1
 fi
 if output="$(docker exec -i "$container" psql -X -U nchat_fixture_scanner -d nchat_scan_test \
  -v workload=verifier < "$audit" 2>&1)" || [[ "$output" != *"file receipt runtime identity rejected"* ]]; then
  echo 'verifier check did not reject the scanner login' >&2
  return 1
 fi
 docker exec "$container" psql -Xq -U postgres -d nchat_scan_test -v ON_ERROR_STOP=1 -c \
  'GRANT nchat_app TO nchat_fixture_scanner WITH INHERIT FALSE'
 if output="$(docker exec -i "$container" psql -X -U nchat_fixture_scanner -d nchat_scan_test \
  -v workload=scanner < "$audit" 2>&1)" || [[ "$output" != *"file receipt runtime identity rejected"* ]]; then
  echo 'scanner check did not reject latent shared-role membership' >&2
  return 1
 fi
 echo 'shared preview, scanner-for-verifier and latent scanner membership rejected'
}

# Preparatory rollback: every files migration from 000023 on (000024, 000025, ...)
# goes down newest-first and comes back in order, before any activation.
receipt_steps() {
 local ups=() index
 mapfile -t ups < <(find "$ROOT/migrations/files" -name '*.up.sql' -printf '%f\n' | sort | awk '$0 >= "000023"')
 for ((index = ${#ups[@]} - 1; index >= 0; index--)); do echo "${ups[index]%.up.sql}.down"; done
 for index in "${!ups[@]}"; do echo "${ups[index]%.up.sql}.up"; done
}

test_receipt_policy() {
 local container="$1"
 local migration=000023_scan_receipt_authority
 local step
 for step in $(receipt_steps); do
  docker exec "$container" psql -Xq -v ON_ERROR_STOP=1 -U nchat_migrator -d nchat_scan_test -f "/repo/migrations/files/$step.sql"
 done
 docker exec -i "$container" psql -X -U postgres -d nchat_scan_test < "$ROOT/scripts/testing/scan-receipt-policy.sql"
 docker exec "$container" psql -Xq -U nchat_migrator -d nchat_scan_test -f /repo/scripts/db/grant-runtime.sql
 docker exec -i "$container" psql -X -U postgres -d nchat_scan_test < "$ROOT/scripts/testing/scan-receipt-authority.sql"
 if docker exec "$container" psql -Xq -v ON_ERROR_STOP=1 -U nchat_migrator -d nchat_scan_test -f "/repo/migrations/files/$migration.down.sql"; then
  echo 'activated receipt authority was downgraded' >&2
  return 1
 fi
 docker exec -i "$container" psql -X -U postgres -d nchat_scan_test < "$ROOT/scripts/testing/scan-receipt-authority.sql"
 test_runtime_logins "$container"
}
for version in $NCHAT_PG_VERSIONS; do
 image="$(postgres_image "$version")"
 name="nchat-scan-queue-test-$version-$$"
 CONTAINERS+=("$name")
 docker run -d --pull=never --name "$name" --network none --label nchat.test=scan-queue \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=nchat_scan_test \
  --mount "type=bind,src=$ROOT/migrations,dst=/repo/migrations,readonly" \
  --mount "type=bind,src=$ROOT/migrations,dst=$ROOT/migrations,readonly" \
  --mount "type=bind,src=$ROOT/scripts/db/grant-runtime.sql,dst=/repo/scripts/db/grant-runtime.sql,readonly" \
  --mount "type=bind,src=$ROOT/scripts/testing/scan-queue-plan.sql,dst=/repo/scripts/testing/scan-queue-plan.sql,readonly" "$image" >/dev/null
 for _ in {1..60}; do
  if docker exec "$name" pg_isready -h 127.0.0.1 -U postgres -d nchat_scan_test >/dev/null 2>&1; then break; fi
  sleep 1

 done
 docker exec "$name" psql -q -U postgres -d nchat_scan_test -v ON_ERROR_STOP=1 -c \
  'CREATE ROLE nchat_migrator LOGIN; CREATE ROLE nchat_app LOGIN; ALTER DATABASE nchat_scan_test OWNER TO nchat_migrator;'
 if [[ "$receipts" == true ]]; then
  docker exec "$name" psql -Xq -U postgres -d nchat_scan_test -v ON_ERROR_STOP=1 -c \
   'CREATE ROLE nchat_file_ingest IN ROLE nchat_app; CREATE ROLE nchat_scan_worker; CREATE ROLE nchat_scan_verifier; CREATE ROLE nchat_fixture_ingest LOGIN IN ROLE nchat_file_ingest; CREATE ROLE nchat_fixture_scanner LOGIN IN ROLE nchat_scan_worker; CREATE ROLE nchat_fixture_verifier LOGIN IN ROLE nchat_scan_verifier; CREATE ROLE nchat_fixture_preview LOGIN IN ROLE nchat_app;'
 fi
 docker exec "$name" bash -c 'set -e; shopt -s nullglob; for schema in auth chat files notifications; do
  for f in /repo/migrations/$schema/*.up.sql; do psql -q -U nchat_migrator -d nchat_scan_test -v ON_ERROR_STOP=1 -f "$f"; done; done' >/dev/null
 docker exec "$name" psql -q -U postgres -d nchat_scan_test -v ON_ERROR_STOP=1 -f /repo/scripts/db/grant-runtime.sql
 server="$(docker exec "$name" psql -XAtq -U postgres -d nchat_scan_test -c 'SHOW server_version')"
 if [[ "$receipts" == true ]]; then
  echo "==> receipt authority on PostgreSQL $server"
  test_receipt_policy "$name"
  continue
 fi
 docker cp "$TASK_DIR/storage.test" "$name:/tmp/storage.test" >/dev/null
 echo "==> owned PostgreSQL $server"
 docker exec "$name" psql -U nchat_migrator -d nchat_scan_test -v ON_ERROR_STOP=1 -c 'SELECT version();'
 docker exec "$name" psql -U nchat_migrator -d nchat_scan_test -v ON_ERROR_STOP=1 -f /repo/scripts/testing/scan-queue-plan.sql
 docker exec -w /tmp -e NCHAT_SCAN_QUEUE_TEST=owned-network-none \
  "$name" /tmp/storage.test -test.run '^TestScanQueueFencingPostgreSQL$' -test.v -test.timeout 120s -test.coverprofile /tmp/scan-queue.out
 docker cp "$name:/tmp/scan-queue.out" "$TASK_DIR/postgres-$version.out" >/dev/null
 awk 'NR>1 && $3>0 {found=1} END {exit found ? 0 : 1}' "$TASK_DIR/postgres-$version.out"
 if [[ -n "${SCAN_QUEUE_COVERAGE_DIR:-}" ]]; then
  mkdir -p "$SCAN_QUEUE_COVERAGE_DIR"
  cp "$TASK_DIR/postgres-$version.out" "$SCAN_QUEUE_COVERAGE_DIR/postgres-$version.out"
 fi
 done
