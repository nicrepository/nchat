#!/usr/bin/env bash
# CI validation for SQL migration files: no database connection required.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
# Overridable so the gate's own tests can point it at a synthetic tree; CI and
# every human run take the default.
MIGRATIONS_DIR="${MIGRATIONS_DIR_OVERRIDE:-$ROOT_DIR/migrations}"

ERRORS=0

fail() {
  echo "  [FAIL] $*" >&2
  ERRORS=$((ERRORS + 1))
}

ok() {
  echo "  [OK]   $*"
}

validate_domain_name() {
  local domain="$1"
  [[ "$domain" =~ ^[a-z][a-z0-9_]*$ ]]
}

trim_sql_token() {
  local value="$1"
  value="${value#${value%%[![:space:]]*}}"
  value="${value%${value##*[![:space:]]}}"
  value="${value%;}"
  value="${value%,}"
  printf '%s' "$value"
}

statement_stream_check() {
  local file="$1" callback="$2" statement="" line clean current
  while IFS= read -r line || [[ -n "$line" ]]; do
    clean="${line%%--*}"
    statement+=" $clean"
    while [[ "$statement" == *";"* ]]; do
      current="${statement%%;*};"
      "$callback" "$file" "$current"
      statement="${statement#*;}"
    done
  done < "$file"
  if [[ -n "${statement//[[:space:]]/}" ]]; then
    "$callback" "$file" "$statement"
  fi
}

echo "=== migrations check ==="
echo

# ---------------------------------------------------------------------------
# 1. Collect migration files
# ---------------------------------------------------------------------------
mapfile -t UP_FILES < <(if [[ -d "$MIGRATIONS_DIR" ]]; then find "$MIGRATIONS_DIR" -name "*.up.sql" | sort; fi)
mapfile -t DOWN_FILES < <(if [[ -d "$MIGRATIONS_DIR" ]]; then find "$MIGRATIONS_DIR" -name "*.down.sql" | sort; fi)

if [ ${#UP_FILES[@]} -eq 0 ]; then
  fail "No *.up.sql files found under $MIGRATIONS_DIR"
  echo
  echo "migrations check failed with $ERRORS error(s)."
  exit 1
fi

echo "Found ${#UP_FILES[@]} up migration(s)."
echo "Found ${#DOWN_FILES[@]} down migration(s)."
echo

# ---------------------------------------------------------------------------
# 2. Domains and filenames must be safe
# ---------------------------------------------------------------------------
echo "--- domain and filename convention ---"
for f in "${UP_FILES[@]}" "${DOWN_FILES[@]}"; do
  domain_dir="$(basename "$(dirname "$f")")"
  base="$(basename "$f")"

  if validate_domain_name "$domain_dir"; then
    ok "domain ok: $domain_dir"
  else
    fail "domain convention violation (expected ^[a-z][a-z0-9_]*$): $domain_dir"
  fi

  case "$base" in
    *.up.sql)
      if [[ "$base" =~ ^[0-9]{6}_[a-z0-9_]+\.up\.sql$ ]]; then
        ok "up filename ok: $base"
      else
        fail "up filename convention violation: $base"
      fi
      ;;
    *.down.sql)
      if [[ "$base" =~ ^[0-9]{6}_[a-z0-9_]+\.down\.sql$ ]]; then
        ok "down filename ok: $base"
      else
        fail "down filename convention violation: $base"
      fi
      ;;
  esac
done
echo

# ---------------------------------------------------------------------------
# 3. Each up migration must have a corresponding down migration
# ---------------------------------------------------------------------------
echo "--- down migration exists ---"
for up in "${UP_FILES[@]}"; do
  down="${up/.up.sql/.down.sql}"
  if [ ! -f "$down" ]; then
    fail "missing down migration for: $(basename "$up")"
  else
    ok "$(basename "$down") exists"
  fi
done
for down in "${DOWN_FILES[@]}"; do
  up="${down/.down.sql/.up.sql}"
  if [ ! -f "$up" ]; then
    fail "orphan down migration without matching up: $(basename "$down")"
  fi
done
echo

# ---------------------------------------------------------------------------
# 3b. One migration per ordinal, per domain
# ---------------------------------------------------------------------------
#
# The hole this closes, found integrating issue #928: two branches each add
# `migrations/chat/000055_*`, and every existing check passes. Git sees two
# different *filenames*, so the merge is clean and silent; the runner keys
# applied migrations on the whole basename, so both are applied; and nothing
# anywhere asserts that an ordinal identifies one migration.
#
# What that costs is ordering. The number is the order, and two migrations
# claiming one number have no defined order between them — only whatever
# `sort` happens to do with the words after the underscore. Two deployments
# can disagree about which ran first, and a third branch adding a third
# 000055 can interleave differently again. Expand/contract reasoning, the
# blue/green review and every runbook all assume an ordinal names one step.
#
# Scoped per domain, because each domain carries its own sequence.
echo "--- one migration per ordinal ---"
ORDINAL_EXCEPTIONS_FILE="${ORDINAL_EXCEPTIONS_FILE:-$ROOT_DIR/scripts/ci/migration-ordinal-exceptions.txt}"

# sorted_words prints its arguments one per line, sorted, so two sets can be
# compared as strings regardless of the order they were discovered in.
sorted_words() {
  printf '%s\n' "$@" | LC_ALL=C sort
}

# load_ordinal_exceptions fills ORDINAL_EXPECTED with the exact basenames each
# historical collision is allowed to contain.
#
# Keyed on domain/ordinal, valued with the whole expected set: an exception
# closes over *which* migrations may share the number, not merely over the fact
# that some do. A third file appearing at a grandfathered ordinal is a new
# collision and fails like any other, which is the whole point of the list being
# closed.
#
# Format: <domain>/<ordinal>|<basename>|<basename>...
load_ordinal_exceptions() {
  declare -gA ORDINAL_EXPECTED=()
  [[ -f "$ORDINAL_EXCEPTIONS_FILE" ]] || return 0
  local line key members
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%%#*}"
    line="${line//[[:space:]]/}"
    [[ -n "$line" ]] || continue
    key="${line%%|*}"
    members="${line#*|}"
    if [[ "$key" == "$line" || -z "$members" ]]; then
      fail "malformed ordinal exception (want <domain>/<ordinal>|<basename>|...): $line"
      continue
    fi
    ORDINAL_EXPECTED[$key]="${members//|/ }"
  done < "$ORDINAL_EXCEPTIONS_FILE"
}

# check_ordinal_group decides one domain/ordinal that holds more than one
# migration.
#
# Accepted only when the set found is exactly the set recorded. Not a superset,
# not a subset, not a prefix, no wildcard: a migration removed, renamed or added
# at a grandfathered ordinal all read as a change to something the exception was
# written about, and a change to that is a review decision rather than
# something a gate should wave through.
check_ordinal_group() {
  local key="$1"
  shift
  local found expected
  found="$(sorted_words "$@")"
  if [[ -z "${ORDINAL_EXPECTED[$key]+set}" ]]; then
    fail "duplicate migration number $key: $(printf '%s ' "$@")"
    return 1
  fi
  # shellcheck disable=SC2086 # the recorded members are a deliberate word list.
  expected="$(sorted_words ${ORDINAL_EXPECTED[$key]})"
  if [[ "$found" != "$expected" ]]; then
    fail "ordinal exception $key no longer matches the migrations it was written for"
    echo "         expected: $(tr '\n' ' ' <<<"$expected")" >&2
    echo "         found:    $(tr '\n' ' ' <<<"$found")" >&2
    return 1
  fi
  ok "$key is a recorded pre-existing duplicate, unchanged"
  return 0
}

load_ordinal_exceptions
declare -A ORDINAL_MEMBERS=()
for up in "${UP_FILES[@]}"; do
  up_domain="$(basename "$(dirname "$up")")"
  up_base="$(basename "$up" .up.sql)"
  key="$up_domain/${up_base%%_*}"
  ORDINAL_MEMBERS[$key]="${ORDINAL_MEMBERS[$key]:-} $up_base"
done

ordinal_collisions=0
for key in "${!ORDINAL_MEMBERS[@]}"; do
  # shellcheck disable=SC2086 # the collected basenames are a deliberate word list.
  set -- ${ORDINAL_MEMBERS[$key]}
  [ "$#" -gt 1 ] || continue
  check_ordinal_group "$key" "$@" || ordinal_collisions=$((ordinal_collisions + 1))
done

# An exception that no longer describes a collision at all is stale: the
# migrations were renumbered, or the list outlived them. Left in place it would
# silently pre-authorise the next collision at that ordinal.
for key in "${!ORDINAL_EXPECTED[@]}"; do
  # shellcheck disable=SC2086
  set -- ${ORDINAL_MEMBERS[$key]:-}
  if [ "$#" -le 1 ]; then
    fail "ordinal exception $key no longer describes a duplicate; remove it"
    ordinal_collisions=$((ordinal_collisions + 1))
  fi
done

if [ "$ordinal_collisions" -eq 0 ]; then
  ok "every migration number is used once per domain (${#ORDINAL_MEMBERS[@]} checked)"
fi
echo

# ---------------------------------------------------------------------------
# 4. Migration files must be non-empty and transactional
# ---------------------------------------------------------------------------
echo "--- files are non-empty and transactional ---"
for check in "${UP_FILES[@]}" "${DOWN_FILES[@]}"; do
  [ -f "$check" ] || continue
  base="$(basename "$check")"
  if [ ! -s "$check" ]; then
    fail "empty file: $base"
    continue
  fi
  ok "non-empty: $base"
  if grep -Eq '^[[:space:]]*BEGIN[[:space:]]*;' "$check" && grep -Eq '^[[:space:]]*COMMIT[[:space:]]*;' "$check"; then
    ok "transaction wrapper: $base"
  else
    fail "missing BEGIN; / COMMIT; transaction wrapper: $base"
  fi
done
echo

# ---------------------------------------------------------------------------
# 5. No plaintext token or password columns
#    Rejects suspicious credential column names such as raw_token,
#    password_raw, api_key, secret, or token columns without _hash.
# ---------------------------------------------------------------------------
echo "--- no plaintext token/password columns ---"
is_plaintext_credential_column() {
  local column="$1"

  case "$column" in
    *_hash|token_id|*_token_id)
      return 1
      ;;
    token|*_token|token_*|*_token_*|raw_token|*_raw_token*)
      return 0
      ;;
    secret|*_secret|secret_*|*_secret_*|api_key|*_api_key|api_key_*|*_api_key_*)
      return 0
      ;;
    password|raw_password|password_raw|plain_password|password_plain|plaintext_password|password_plaintext|cleartext_password|password_cleartext|*_raw_password|*_password_raw|*_plain_password|*_password_plain|*_plaintext_password|*_password_plaintext|*_cleartext_password|*_password_cleartext)
      return 0
      ;;
  esac

  return 1
}

for f in "${UP_FILES[@]}"; do
  bad_columns=0

  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%%--*}"
    if [[ "$line" =~ ^[[:space:]]*([a-zA-Z_][a-zA-Z0-9_]*)[[:space:]]+ ]]; then
      column="${BASH_REMATCH[1],,}"
      if is_plaintext_credential_column "$column"; then
        fail "possible plaintext credential column in $(basename "$f"): $column"
        bad_columns=$((bad_columns + 1))
      fi
    fi
  done <"$f"

  if [ "$bad_columns" -eq 0 ]; then
    ok "no plaintext credentials: $(basename "$f")"
  fi
done
echo

# ---------------------------------------------------------------------------
# 6. Down migrations must contain at least one DROP statement
# ---------------------------------------------------------------------------
echo "--- down migrations contain DROP statements ---"
for down in "${DOWN_FILES[@]}"; do
  [ -f "$down" ] || continue
  if ! grep -qi "DROP" "$down"; then
    fail "down migration has no DROP statement: $(basename "$down")"
  else
    ok "has DROP: $(basename "$down")"
  fi
done
echo

# ---------------------------------------------------------------------------
# 7. Down migrations must avoid broad/destructive SQL and stay domain scoped.
# ---------------------------------------------------------------------------
echo "--- down migrations are domain-scoped and safe ---"
check_down_statement() {
  local file="$1" statement="$2" domain_dir targets target table schema sequence_exception=false
  domain_dir="$(basename "$(dirname "$file")")"
  # #1216: the chat migration owns a private schema for its trigger state; its own
  # down may drop exactly its private tables and the then-empty schema.
  [[ "$domain_dir/$(basename "$file")" != chat/000078_message_sequence.down.sql ]] || sequence_exception=true
  shopt -s nocasematch

  if [[ "$statement" =~ DROP[[:space:]]+DATABASE ]]; then
    fail "down migration must not DROP DATABASE: $(basename "$file")"
  fi
  if [[ "$statement" =~ DROP[[:space:]]+SCHEMA ]]; then
    # Only this empty, dedicated schema may be removed (RESTRICT is the default).
    if [[ "$sequence_exception" != true || ! "$statement" =~ ^[[:space:]]*DROP[[:space:]]+SCHEMA[[:space:]]+message_sequence_private[[:space:]]*\;[[:space:]]*$ ]]; then
      fail "down migration must not DROP SCHEMA: $(basename "$file")"
    fi
  fi
  if [[ "$statement" =~ DROP[[:space:]]+OWNED ]]; then
    fail "down migration must not DROP OWNED: $(basename "$file")"
  fi
  if [[ "$statement" =~ TRUNCATE([[:space:]]|$) ]]; then
    fail "down migration must not TRUNCATE: $(basename "$file")"
  fi
  if [[ "$statement" =~ DROP[[:space:]]+EXTENSION ]]; then
    fail "down migration must not DROP EXTENSION (database-wide side effect): $(basename "$file")"
  fi

  if [[ "$statement" =~ DROP[[:space:]]+TABLE[[:space:]]+(IF[[:space:]]+EXISTS[[:space:]]+)?(.+) ]]; then
    targets="${BASH_REMATCH[2]}"
    targets="${targets//;/}"
    IFS=',' read -r -a drop_targets <<< "$targets"
    for target in "${drop_targets[@]}"; do
      target="$(trim_sql_token "$target")"
      [ -z "$target" ] && continue
      set -- $target
      table="${1:-}"
      table="${table%;}"
      table="${table%,}"
      if [[ "$table" != *.* ]]; then
        fail "unqualified DROP TABLE '$table' in $(basename "$file") - use $domain_dir.<table>"
        continue
      fi
      schema="${table%%.*}"
      if [[ "$schema" == "public" ]]; then
        fail "down migration must not DROP TABLE public.* in $(basename "$file")"
      elif [[ "$schema" != "$domain_dir" ]] && ! [[ "$sequence_exception" == true && "$table" =~ ^message_sequence_private\.(counters|activation|installation|recovery_audit)$ ]]; then
        fail "DROP TABLE '$table' is outside domain '$domain_dir' in $(basename "$file")"
      fi
    done
  fi

  shopt -u nocasematch
}

# CQ-16: the #1216 exception admits exactly its own statements. Each case runs the
# real check above, so widening the exception fails here rather than in review.
down_exception_case() {
  local want="$1" file="$2" statement="$3" got
  got="$(ERRORS=0; fail() { ERRORS=$((ERRORS + 1)); }
         check_down_statement "$file" "$statement"; [ "$ERRORS" -eq 0 ] && echo allowed || echo rejected)"
  [ "$got" = "$want" ] || fail "down exception case: expected $want, got $got: '$statement' in $file"
}
sequence_down=migrations/chat/000078_message_sequence.down.sql
index_down=migrations/chat/000079_message_sequence_indexes.down.sql
foreign_down=migrations/files/000078_message_sequence.down.sql
# The chat migration before this one is unrelated (webhook mentions, #1343).
neighbour_down=migrations/chat/000077_webhook_mentions.down.sql
errors_before_cases="$ERRORS"
down_exception_case allowed  "$sequence_down" "DROP SCHEMA message_sequence_private;"
down_exception_case allowed  "$sequence_down" "drop schema MESSAGE_SEQUENCE_PRIVATE ;"
down_exception_case rejected "$sequence_down" "DROP SCHEMA message_sequence_private CASCADE;"
down_exception_case rejected "$sequence_down" "DROP SCHEMA IF EXISTS message_sequence_private;"
down_exception_case rejected "$sequence_down" "DROP SCHEMA chat;"
down_exception_case rejected "$sequence_down" "DROP SCHEMA message_sequence_private, chat;"
down_exception_case rejected "$index_down"    "DROP SCHEMA message_sequence_private;"
down_exception_case rejected "$foreign_down"  "DROP SCHEMA message_sequence_private;"
down_exception_case rejected "$neighbour_down" "DROP SCHEMA message_sequence_private;"
down_exception_case allowed  "$sequence_down" "DROP TABLE message_sequence_private.counters;"
down_exception_case allowed  "$sequence_down" "DROP TABLE message_sequence_private.activation;"
down_exception_case allowed  "$sequence_down" "DROP TABLE message_sequence_private.installation;"
down_exception_case allowed  "$sequence_down" "DROP TABLE message_sequence_private.recovery_audit;"
down_exception_case rejected "$sequence_down" "DROP TABLE message_sequence_private.other;"
down_exception_case rejected "$sequence_down" "DROP TABLE auth.users;"
down_exception_case rejected "$index_down"    "DROP TABLE message_sequence_private.counters;"
down_exception_case rejected "$sequence_down" "DROP TABLE message_sequence_private.counters, auth.users;"
down_exception_case rejected "$sequence_down" "DROP OWNED BY nchat_app;"
down_exception_case rejected "$sequence_down" "DROP DATABASE nchat;"
[ "$ERRORS" -ne "$errors_before_cases" ] ||
  ok "the #1216 down-migration exception admits only its own statements (19 cases)"

for down in "${DOWN_FILES[@]}"; do
  [ -f "$down" ] || continue
  statement_stream_check "$down" check_down_statement
done
ok "down migration destructive SQL guard executed"
echo

# ---------------------------------------------------------------------------
# 8. CREATE TABLE must be schema-qualified, including multiline statements.
#    Allowlisted: schema_migrations (lives in public by design).
# ---------------------------------------------------------------------------
echo "--- CREATE TABLE schema qualification ---"
schema_qual_ok=true
check_create_table_statement() {
  local file="$1" statement="$2" tname
  shopt -s nocasematch
  if [[ "$statement" =~ CREATE[[:space:]]+TABLE[[:space:]]+(IF[[:space:]]+NOT[[:space:]]+EXISTS[[:space:]]+)?([a-zA-Z_][a-zA-Z0-9_.]*) ]]; then
    tname="${BASH_REMATCH[2]}"
    if [[ "$tname" == "schema_migrations" || "$tname" == "public.schema_migrations" ]]; then
      shopt -u nocasematch
      return
    fi
    if [[ "$tname" != *.* ]]; then
      fail "unqualified CREATE TABLE '$tname' in $(basename "$file") - use schema.tablename"
      schema_qual_ok=false
    fi
  fi
  shopt -u nocasematch
}

for f in "${UP_FILES[@]}"; do
  statement_stream_check "$f" check_create_table_statement
done
$schema_qual_ok && ok "all CREATE TABLE statements are schema-qualified"
echo

# ---------------------------------------------------------------------------
# 9. Auth domain migrations must reference auth. schema
# ---------------------------------------------------------------------------
echo "--- auth domain schema consistency ---"
for f in "${UP_FILES[@]}"; do
  domain_dir="$(basename "$(dirname "$f")")"
  [ "$domain_dir" = "auth" ] || continue
  if grep -qi "auth\." "$f"; then
    ok "references auth. schema: $(basename "$f")"
  else
    fail "auth domain migration does not reference auth. schema: $(basename "$f")"
  fi
done
echo

# ---------------------------------------------------------------------------
# 10. Blue/Green expand-contract compatibility (issue #626)
#
#     Delegated to scripts/ci/blue-green-migration-gate.sh, which is sourceable
#     so that scripts/ci/test_blue_green_migration_gate.sh can exercise every
#     pattern against fixtures rather than against the repository's own history.
# ---------------------------------------------------------------------------
echo "--- blue/green expand-contract compatibility ---"
if "$ROOT_DIR/scripts/ci/blue-green-migration-gate.sh" "$MIGRATIONS_DIR"; then
  ok "no up migration breaks the previous release slot"
else
  fail "see the findings above; declare a contract phase in the file or split the change across releases"
fi
echo

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
if [ "$ERRORS" -gt 0 ]; then
  echo "migrations check failed with $ERRORS error(s)." >&2
  exit 1
fi

"$ROOT_DIR/scripts/db/migration-runtime-tests.sh"

echo "migrations check passed."
