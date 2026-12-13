#!/usr/bin/env bash
# Exercise the unmodified migration gate against an intentionally invalid schema.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
work="$(mktemp -d /tmp/nchat-receipt-custody.XXXXXXXX)"
trap 'rm -rf -- "$work"' EXIT
cp -R "$root/migrations" "$work/migrations"
cat >"$work/migrations/files/000099_invalid_custody.up.sql" <<'SQL'
BEGIN;
CREATE TABLE files.invalid_custody (
 secret bytea NOT NULL
);
COMMIT;
SQL
cat >"$work/migrations/files/000099_invalid_custody.down.sql" <<'SQL'
BEGIN;
DROP TABLE files.invalid_custody;
COMMIT;
SQL
if MIGRATIONS_DIR_OVERRIDE="$work/migrations" bash "$root/scripts/ci/migrations-check.sh" >"$work/gate.log" 2>&1; then
 echo 'migration gate accepted prohibited secret custody' >&2
 exit 1
fi
grep -F 'possible plaintext credential column in 000099_invalid_custody.up.sql: secret' "$work/gate.log"
