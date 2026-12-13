#!/usr/bin/env bash
# Wait for Flux to report a commit of an infrastructure repository healthy.
#
#   flux-wait.sh <repository-url> <commit> <status-name>...
#
# Flux writes one commit status per Kustomization on the commit it reconciled,
# named "<namespace>/<kustomization>" (for example nchat-dev/producao), once
# the reconciliation ends: success when the objects were applied and passed
# their health checks, failed when they did not. This asks the Git server for
# those statuses -- the only view of the cluster a runner outside it has --
# and returns once every named one is success. A failed one fails at once;
# none arriving within the timeout fails too. A read the server refuses fails
# at once; one that cannot connect is retried until the timeout.
#
# Required environment:
#   FLUX_STATUS_TOKEN  read_api on that repository only
# Optional:
#   FLUX_GIT_SERVER_ADDRESS    an IPv4 address to reach the Git server at,
#                              bypassing DNS. The name still goes in SNI and
#                              the certificate is still verified against it.
#                              For a CDN in front of the server that refuses
#                              API reads from cloud-hosted runners.
#   FLUX_WAIT_TIMEOUT_SECONDS  default 1200
#   FLUX_WAIT_POLL_SECONDS     default 15
set -Eeuo pipefail

fail() {
  echo "$*" >&2
  exit 1
}

[[ $# -ge 3 ]] || fail "usage: flux-wait.sh <repository-url> <commit> <status-name>..."
repository="$1" commit="$2"
shift 2
[[ "$repository" =~ ^https://[^/]+/.+ ]] || fail "the repository must be an https URL"
[[ "$commit" =~ ^[a-f0-9]{40}$ ]] || fail "the commit must be a full lowercase SHA"
[[ -n "${FLUX_STATUS_TOKEN:-}" ]] || fail "FLUX_STATUS_TOKEN is required"
address="${FLUX_GIT_SERVER_ADDRESS:-}"
[[ -z "$address" || "$address" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || fail "FLUX_GIT_SERVER_ADDRESS must be an IPv4 address"
timeout="${FLUX_WAIT_TIMEOUT_SECONDS:-1200}"
poll="${FLUX_WAIT_POLL_SECONDS:-15}"

base="${repository%.git}"
path="${base#https://*/}"
host="${base%/"$path"}"
url="$host/api/v4/projects/${path//\//%2F}/repository/commits/$commit/statuses"
resolve=()
[[ -z "$address" ]] || resolve=(--resolve "${host#https://}:443:$address")

statuses="$(mktemp)"
trap 'rm -f "$statuses"' EXIT
deadline=$((SECONDS + timeout))
echo "waiting for Flux to report $* on ${commit:0:12}"
while :; do
  # The token reaches curl through a header file, never through argv.
  rc=0
  curl --silent --show-error --fail --max-time 20 "${resolve[@]}" \
    --header @<(printf 'PRIVATE-TOKEN: %s\n' "$FLUX_STATUS_TOKEN") "$url" >"$statuses" || rc=$?
  # An HTTP error (a revoked token, a refusal) will not heal: fail at once. A
  # connection that does not complete is retried until the deadline: the
  # server's reply to a cloud runner is now and then lost on the way back.
  ((rc != 22)) || fail "the Git server refused the commit status read of ${commit:0:12}"
  if ((rc != 0)); then
    ((SECONDS < deadline)) || fail "could not read the commit status of ${commit:0:12} within ${timeout}s"
    echo "could not reach the Git server (curl exit $rc), trying again" >&2
    sleep "$poll"
    continue
  fi
  done_all=1
  for name in "$@"; do
    state="$(jq -r --arg name "$name" '[.[] | select(.name == $name)][0].status // "pending"' "$statuses")"
    case "$state" in
      success) ;;
      failed | canceled)
        fail "Flux reported $name $state on ${commit:0:12}: $(jq -r --arg name "$name" '[.[] | select(.name == $name)][0].description' "$statuses")"
        ;;
      *) done_all=0 ;;
    esac
  done
  if [[ "$done_all" -eq 1 ]]; then
    echo "Flux applied ${commit:0:12}: $* healthy"
    exit 0
  fi
  ((SECONDS < deadline)) || fail "Flux did not report $* on ${commit:0:12} within ${timeout}s"
  sleep "$poll"
done
