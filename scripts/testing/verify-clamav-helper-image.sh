#!/usr/bin/env bash
# Verify the locally available image: exercise the installer and the fail-closed probe.
set -Eeuo pipefail

image="${1:?image reference is required}"
platform="${2:?expected platform is required}"
actual="$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Config.User}} {{json .Config.Entrypoint}}' "$image")"
if [[ "$actual" != "$platform"' 100:101 ["/clamav-signatures"]' ]]; then
  echo 'ClamAV helper image platform, user or entrypoint mismatch' >&2
  exit 1
fi

sandbox=(--rm --pull=never --platform "$platform" --network none --read-only
  --cap-drop ALL --security-opt no-new-privileges --memory 128m --pids-limit 64)

# install copies the executable into the shared tools volume and says so.
output="$(docker run "${sandbox[@]}" --tmpfs /tools:rw,nosuid,noexec,size=32m,uid=100,gid=101,mode=700 \
  "$image" --mode=install 2>&1)"
if [[ "$output" != 'ClamAV signature lifecycle completed' ]]; then
  echo 'ClamAV helper install did not complete' >&2
  exit 1
fi

# probe with nothing listening must fail closed, never report healthy.
rc=0
output="$(docker run "${sandbox[@]}" "$image" --mode=probe 2>&1)" || rc="$?"
if [[ "$rc" != 1 || "$output" != 'ClamAV signature lifecycle failed; approvals remain closed' ]]; then
  echo "ClamAV helper probe did not fail closed without a guardian (exit $rc)" >&2
  exit 1
fi
printf '%s\n' 'ClamAV helper image installs and its probe fails closed without a guardian'
