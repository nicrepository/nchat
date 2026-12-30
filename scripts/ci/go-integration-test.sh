#!/usr/bin/env bash
# Owner of `Tests / Go Integration`: the Go suites that need real infrastructure
# — PostgreSQL, and for the WebSocket multi-replica family a real Valkey — and
# can be run as a whole package without colliding with each other.
#
# Pure unit tests must never wait for a database, so these live here rather than
# in `go-test.sh`, which exports no DSN and therefore skips every opt-in suite.
#
# Each suite gets a database of its own. That is not caution, it is a hard
# requirement: every one of them resets the schema it owns on setup, so two
# suites sharing a database make the result depend on execution order. Every
# database must be empty and its name must end in `_test` -- the suites refuse
# anything else -- and none of them needs `scripts/db/migrate.sh` first, because
# each applies the migration files it needs itself.
#
# Deliberately NOT here, each for a reason proved by running it:
#
#   * The Link Safety, notification outbox, push and reminder suites are owned by
#     `Tests / Go Coverage`, which must execute them to merge their profile into
#     the 90% threshold. Running them here too would be the duplication issue
#     #931 exists to remove.
#   * The remaining chat-service and file-service PostgreSQL suites have no owner
#     yet. They are not runnable as a package today: chat-service's collide on
#     shared fixtures even in isolation, file-service's `internal/storage` hangs
#     on a session advisory lock, and its `internal/service` suites additionally
#     need SeaweedFS. See docs/testing/taxonomy.md; fixing them is its own issue.
#
# CI runs this against PostgreSQL 16.10 (nchat-dev) and 18.6 (production), with
# the images pinned in scripts/testing/postgres-images.sh. Over production-like TLS
# (verify-full, TLS 1.3, scram-sha-256) it runs from
# scripts/testing/postgres-release-matrix.sh.
#
# Local run (Docker):
#   docker run -d --name nchat-int-valkey -p 56379:6379 valkey/valkey:8.1.3-alpine
#   docker run -d --name nchat-int-pg -e POSTGRES_USER=nchat \
#     -e POSTGRES_PASSWORD=REPLACE_ME -e POSTGRES_DB=nchat_test -p 55432:5432 \
#     postgres:18.6@sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42
#   for db in admin_test auth_test media_test search_test channel_creation_test message_sequence_test; do
#     docker exec nchat-int-pg createdb -U nchat "$db"
#   done
#   base="postgresql://nchat:REPLACE_ME@localhost:55432"
#   CHAT_TEST_DATABASE_URL="$base/nchat_test?sslmode=disable" \
#   ADMIN_TEST_DATABASE_URL="$base/admin_test?sslmode=disable" \
#   AUTH_TEST_DATABASE_URL="$base/auth_test?sslmode=disable" \
#   MEDIA_TEST_DATABASE_URL="$base/media_test?sslmode=disable" \
#   SEARCH_TEST_DATABASE_URL="$base/search_test?sslmode=disable" \
#   CHANNEL_CREATION_TEST_DATABASE_URL="$base/channel_creation_test?sslmode=disable" \
#   MESSAGE_SEQ_TEST_DATABASE_URL="$base/message_sequence_test?sslmode=disable" \
#   CHAT_TEST_VALKEY_URL="redis://127.0.0.1:56379" \
#     make test-integration-go
#   docker rm -f nchat-int-pg nchat-int-valkey
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"

# module | infrastructure variable | package | extra `go test` flags
#
# chat-service entries are restricted to named families: the rest of its
# PostgreSQL suites belong to Go Coverage or have no owner yet (see above).
# The first entry shares CHAT_TEST_DATABASE_URL between the channel membership
# contract, the presence store, the call/presence orderings (issue #798), the
# group identity family (issue #1026), the read cursor family (issue #1082) and
# the people search (issue #1431);
# they reset the chat schema per test and run sequentially, so they cannot
# collide. The #1025 private-channel creation family also resets the chat
# schema, so it gets a database of its own through
# CHANNEL_CREATION_TEST_DATABASE_URL; it is not in the Go Coverage profile
# (chat-service clears 90% without it).
# search-service has one entry per family on the same SEARCH_TEST_DATABASE_URL
# (both reset the schemas on setup and the entries run one after the other):
# an exact `^Name$` each, so the "matches no test" refusal below holds for each
# family on its own instead of passing while the other still matches.
# media-service carries a `//go:build integration` tag, so without `-tags` its
# suite is not even compiled.
# The chat-service WebSocket family (issue #947) runs two hubs — two replicas —
# over a real Valkey: cross-replica delivery, a failed re-check on the receiving
# replica, recovery without a new broadcast, unsubscribe and reconnect during
# recovery, goroutine cleanup. Each case uses its own workspace, so its own bus
# channel, and the hubs are shut down by the tests themselves.
SUITES=(
  "services/chat-service|CHAT_TEST_DATABASE_URL|./internal/storage|-run ^(TestChannelMembershipContractPostgreSQL_|TestPresenceStorePostgreSQL_|TestCallPresencePG_|TestGroupIdentityPostgreSQL_|TestConversationReadStatePostgreSQL_|TestScheduledStorePostgreSQL_|TestPeopleSearchPostgreSQL_)"
  "services/chat-service|CHANNEL_CREATION_TEST_DATABASE_URL|./internal/storage|-run ^TestChannelCreationPostgreSQL_"
  "services/chat-service|MESSAGE_SEQ_TEST_DATABASE_URL|./internal/storage|-run ^TestMessageSequencePostgreSQL_"
  "services/admin-service|ADMIN_TEST_DATABASE_URL|./internal/storage|"
  "services/auth-service|AUTH_TEST_DATABASE_URL|./internal/storage|"
  "services/media-service|MEDIA_TEST_DATABASE_URL|./internal/storage|-tags integration"
  "services/search-service|SEARCH_TEST_DATABASE_URL|./internal/storage|-run ^TestSearchAuthorizationPostgreSQL$"
  "services/search-service|SEARCH_TEST_DATABASE_URL|./internal/storage|-run ^TestSearchLinksPostgreSQL$"
  "services/search-service|SEARCH_TEST_DATABASE_URL|./internal/storage|-run ^TestSearchIgnoresAccentsAndCaseAndFindsRecentFirstPostgreSQL$"
  "services/chat-service|CHAT_TEST_VALKEY_URL|./internal/ws|-race -run ^TestSyncRecoveryValkey_"
)

failed=()
for suite in "${SUITES[@]}"; do
  IFS='|' read -r module dsn_variable package flags <<<"$suite"

  if [ -z "${!dsn_variable:-}" ]; then
    echo "$dsn_variable is required: $module has no infrastructure to run against." >&2
    exit 1
  fi

  read -r -a go_test_flags <<<"$flags"

  # `go test -run` passes when the pattern matches nothing, so a renamed family
  # would silently stop running. Refuse that before running it.
  run_pattern=""
  for index in "${!go_test_flags[@]}"; do
    if [ "${go_test_flags[$index]}" = "-run" ]; then
      run_pattern="${go_test_flags[$((index + 1))]}"
    fi
  done
  if [ -n "$run_pattern" ]; then
    matched="$(cd "$ROOT/$module" && go test -list "$run_pattern" "$package" | grep -c '^Test' || true)"
    if [ "$matched" -eq 0 ]; then
      echo "$module $package: -run $run_pattern matches no test." >&2
      exit 1
    fi
  fi

  echo "==> go test integration $module $package"
  # Every suite runs, so one failure does not hide the next one's result.
  if ! (cd "$ROOT/$module" && go test "${go_test_flags[@]}" -count=1 "$package"); then
    failed+=("$module $package ${flags}")
  fi
done

if [ "${#failed[@]}" -gt 0 ]; then
  printf 'Go integration suite failed: %s\n' "${failed[@]}" >&2
  exit 1
fi
echo "Go integration suites passed."
