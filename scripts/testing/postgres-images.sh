# shellcheck shell=bash
# Pinned PostgreSQL fixtures, sourced by the owned-PostgreSQL runners.
#   16 = nchat-dev (16.10 Alpine, same base as Dockerfile.migrations)
#   17 = forward-compatibility baseline (17.11 Debian)
#   18 = production vm-pg-prod-01 (18.6 Debian, 18.6-1.pgdg13+2)
# NCHAT_PG_VERSIONS selects a subset, e.g. NCHAT_PG_VERSIONS=18.
NCHAT_PG_VERSIONS="${NCHAT_PG_VERSIONS:-16 17 18}"

postgres_image() {
 case "$1" in
  16) echo 'postgres:16.10-alpine@sha256:029660641a0cfc575b14f336ba448fb8a75fd595d42e1fa316b9fb4378742297' ;;
  17) echo 'postgres@sha256:31ba9c94a03ada9988f2bb493a22a75eef3a185884533e5cdbcd498ea835b08f' ;;
  18) echo 'postgres:18.6@sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42' ;;
  *) echo "unsupported PostgreSQL major in NCHAT_PG_VERSIONS: $1" >&2; return 2 ;;
 esac
}

# Fail before any container starts when the selection is empty or unknown.
postgres_versions_valid() {
 local version
 [[ -n "${NCHAT_PG_VERSIONS// /}" ]] || { echo 'NCHAT_PG_VERSIONS is empty' >&2; return 2; }
 for version in $NCHAT_PG_VERSIONS; do postgres_image "$version" >/dev/null || return 2; done
}
