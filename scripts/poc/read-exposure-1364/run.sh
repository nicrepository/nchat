#!/usr/bin/env bash
# Issue #1364: reproduces the experiments of docs/architecture/chat-read-exposure-1364.md.
#
#   bash scripts/poc/read-exposure-1364/run.sh [cases|bench]     (default: both)
#
# Needs docker and go. Uses throwaway containers of the two PostgreSQL images CI
# runs, synthetic data only, and removes them at the end. Nothing here is a
# migration, a fixture of the test suite or a CI step.
set -euo pipefail
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
root="$(cd "$here/../../.." && pwd -P)"
what="${1:-all}"
images=(
  "postgres:16.10-alpine@sha256:029660641a0cfc575b14f336ba448fb8a75fd595d42e1fa316b9fb4378742297"
  "postgres:18.6@sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42"
)
out="$(mktemp -d)"
name="nchat-1364-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf "$out"' EXIT
native() { if command -v cygpath >/dev/null; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

# The real statements, printed by a test file that only exists in a go overlay.
cat >"$out/dump_test.go" <<'GO'
package storage

import (
	"os"
	"testing"
)

func TestDumpReadQueries1364(t *testing.T) {
	for kind, target := range readTargets {
		for name, query := range map[string]string{
			"read": markReadQuery(target), "unread": markUnreadQuery(target), "authorized": target.authorized,
		} {
			if err := os.WriteFile(os.Getenv("OUT_1364")+"/"+name+"_"+kind+".sql", []byte(query), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
}
GO
printf '{"Replace":{"%s/services/chat-service/internal/storage/zz_1364_test.go":"%s/dump_test.go"}}' \
  "$(native "$root")" "$(native "$out")" >"$out/overlay.json"
(cd "$root/services/chat-service" && OUT_1364="$(native "$out")" \
  go test -overlay "$(native "$out")/overlay.json" ./internal/storage -run '^TestDumpReadQueries1364$' -count=1 >/dev/null)
chmod -R a+rX "$out"

sql() { docker exec -e PGOPTIONS='--client-min-messages=warning' "$name" psql -qX -U "${role:-postgres}" -d nchat -v ON_ERROR_STOP=1 "$@"; }

for image in "${images[@]}"; do
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" --shm-size=512m -e POSTGRES_PASSWORD=x -e POSTGRES_DB=nchat \
    -v "$(native "$root")/migrations:/m:ro" -v "$(native "$root")/scripts/db:/db:ro" \
    -v "$(native "$here"):/poc:ro" -v "$(native "$out"):/out:ro" "$image" \
    -c shared_buffers=512MB -c max_wal_size=8GB -c checkpoint_timeout=1h -c autovacuum=off >/dev/null
  # Over TCP: the init server of the image listens on the socket alone.
  until docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres; do sleep 1; done
  sql -Atc 'SELECT version()'
  # The roles activation insists on: the migrator owns, the runtime cannot number.
  sql -c 'CREATE EXTENSION pgcrypto; CREATE EXTENSION citext; CREATE EXTENSION unaccent; CREATE EXTENSION btree_gist' \
    -c 'CREATE ROLE nchat_app LOGIN; CREATE ROLE nchat_migrator LOGIN' \
    -c 'GRANT CREATE ON DATABASE nchat TO nchat_migrator; GRANT EXECUTE ON FUNCTION pg_control_system() TO nchat_migrator'
  for f in "$root"/migrations/auth/*.up.sql "$root"/migrations/chat/*.up.sql; do
    role=nchat_migrator sql -f "/m/${f#"$root"/migrations/}" >/dev/null
  done
  role=nchat_migrator sql -c 'GRANT SELECT, INSERT, UPDATE ON chat.messages TO nchat_app' \
    -c 'SELECT message_sequence_private.restrict_runtime()' >/dev/null
  role=nchat_migrator sql -At -v approval_ref=poc-1364 -f /db/activate-message-seq.sql \
    -v "writer_releases=blue=$(printf 'a%.0s' {1..40}):$(printf 'b%.0s' {1..64})"
  sql -f /poc/schema.sql

  if [[ "$what" != bench ]]; then
    sql -f /poc/cases.sql
    pids=()
    for tab in 0 1 2 3 4 5 6 7; do sql -v tab=$tab -f /poc/race.sql >/dev/null & pids+=($!); done
    for pid in "${pids[@]}"; do wait "$pid"; done
    # 600 messages less the removed one; every tab's ids survive in both forms.
    sql -Atc "SELECT poc.ok('eight concurrent tabs: the union keeps all 599 exposures, no deadlock',
      cardinality(poc.r1(ch, reader)) = 599 AND poc.r1(ch, reader) = poc.r2(ch, reader)) FROM poc.race"
  fi
  if [[ "$what" != cases ]]; then docker exec "$name" sh /poc/bench.sh; fi
done