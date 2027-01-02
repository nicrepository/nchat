#!/usr/bin/env bash
# Runs apps/web/e2e/messaging/message-exposure-backend.spec.ts (issues #1226, P3,
# and #1364, E7) against a disposable PostgreSQL, migrated by the real runner, and a
# local chat-service with the capability open; the spec opens the collection gate
# itself, with the operator's scripts. Both are created here, listen on the
# loopback alone and are gone at the end; no shared environment is touched.
#
#   scripts/testing/message-exposure-e2e.sh [playwright arguments]
#
# POSTGRES_IMAGE picks the server version (default postgres:18.6).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
IMAGE="${POSTGRES_IMAGE:-postgres:18.6}"
PORT="${E2E_EXPOSURE_PORT:-18082}"
NAME="nchat-exposure-e2e-$$"
WORK="$(mktemp -d)"
SERVICE_PID=""
# Git Bash would rewrite the paths inside the container.
export MSYS_NO_PATHCONV=1

cleanup() {
  if [ -n "$SERVICE_PID" ]; then
    kill "$SERVICE_PID" 2>/dev/null || true
    wait "$SERVICE_PID" 2>/dev/null || true
  fi
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

docker run -d --name "$NAME" -p 127.0.0.1::5432 -e POSTGRES_USER=nchat -e POSTGRES_PASSWORD=local -e POSTGRES_DB=nchat "$IMAGE" >/dev/null
ready=false
for _ in $(seq 60); do
  # Over TCP: the image's first, temporary server listens on the socket alone.
  if docker exec "$NAME" pg_isready -q -h 127.0.0.1 -U nchat -d nchat; then ready=true; break; fi
  sleep 1
done
[ "$ready" = true ] || { echo "[ERROR] PostgreSQL did not start" >&2; exit 1; }

tar -C "$ROOT_DIR" -cf - migrations scripts/db | docker exec -i "$NAME" sh -c 'mkdir -p /nchat && tar -C /nchat -xf -'
# The two roles every environment has: one migrates, the other serves.
docker exec "$NAME" psql -qX -U nchat -d nchat -v ON_ERROR_STOP=1 \
  -c "CREATE ROLE nchat_migrator LOGIN PASSWORD 'local'" -c "CREATE ROLE nchat_app LOGIN PASSWORD 'local'" \
  -c "ALTER DATABASE nchat OWNER TO nchat_migrator"
docker exec -e PGOPTIONS='-c client_min_messages=warning' -e MIGRATIONS_DATABASE_URL=postgresql://nchat_migrator:local@127.0.0.1:5432/nchat \
  "$NAME" bash /nchat/scripts/db/run-migrations.sh up | tail -n 3

# Exposures are kept by message sequence: a throwaway approval for a throwaway database.
RELEASE="$(printf 'a%.0s' $(seq 40)):$(printf 'c%.0s' $(seq 64))"
docker exec "$NAME" psql -qX -U nchat_migrator -d nchat -v approval_ref='#1226-e2e' -v writer_releases="blue=$RELEASE,green=$RELEASE" \
  -f /nchat/scripts/db/activate-message-seq.sql

SECRET="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
DB_PORT="$(docker port "$NAME" 5432/tcp | sed -n '1s/.*://p')"
(cd "$ROOT_DIR/services/chat-service" && env -u MSYS_NO_PATHCONV go build -o "$WORK/chat-service.exe" ./cmd/chat-service)
APP_ENV=development PORT="$PORT" AUTH_JWT_HMAC_SECRET="$SECRET" CHAT_MESSAGE_EXPOSURE_ENABLED=true \
  DATABASE_URL="postgresql://nchat_app:local@127.0.0.1:$DB_PORT/nchat?sslmode=disable" \
  "$WORK/chat-service.exe" >"$WORK/service.log" 2>&1 &
SERVICE_PID=$!
ready=false
for _ in $(seq 60); do
  # Not /readyz: it also wants Valkey, which nothing here uses.
  if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null; then ready=true; break; fi
  kill -0 "$SERVICE_PID" 2>/dev/null || break
  sleep 1
done 2>/dev/null
[ "$ready" = true ] || { echo "[ERROR] chat-service did not become ready" >&2; tail -n 30 "$WORK/service.log" >&2; exit 1; }

cd "$ROOT_DIR/apps/web"
E2E_EXPOSURE_BACKEND="http://127.0.0.1:$PORT" E2E_EXPOSURE_POSTGRES="$NAME" E2E_EXPOSURE_JWT_SECRET="$SECRET" \
  pnpm exec playwright test e2e/messaging/message-exposure-backend.spec.ts "$@"
