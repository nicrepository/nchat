#!/usr/bin/env bash
# Verify the application image starts every boot mode and fails closed without its dependencies.
#
# No network, no config: each valid mode must get past the boot-mode check and stop at the
# same later validation (a deliberately invalid upload limit), while an unknown mode and a
# scan worker without its scanner are refused by name. That proves the binary tells the modes
# apart instead of ignoring FILE_BOOT_MODE.
set -Eeuo pipefail

image="${1:?image reference is required}"
platform="${2:?expected platform is required}"
actual="$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Config.User}} {{json .Config.Entrypoint}}' "$image")"
if [[ "$actual" != "$platform"' nonroot:nonroot ["/service"]' ]]; then
  echo 'File service image platform, user or entrypoint mismatch' >&2
  exit 1
fi

sandbox=(--rm --pull=never --platform "$platform" --network none --read-only
  --cap-drop ALL --security-opt no-new-privileges --memory 128m --pids-limit 64)

expect_closed() {
  local expected="$1"
  shift
  local output rc=0
  output="$(docker run "${sandbox[@]}" "$@" 2>&1)" || rc="$?"
  if [[ "$rc" != 1 || "$output" != *"$expected" ]]; then
    echo "Expected the image to fail closed with: $expected (exit $rc)" >&2
    return 1
  fi
}

configured=(--env FILE_UPLOADS_ENABLED=true --env FILE_MAX_UPLOAD_BYTES=invalid
  --env FILE_MALWARE_SCANNER_ADDRESS=127.0.0.1:1)
for mode in combined api scan-worker preview-worker; do
  expect_closed 'configuration invalid: FILE_MAX_UPLOAD_BYTES must be a valid integer' \
    --env "FILE_BOOT_MODE=$mode" "${configured[@]}" "$image"
done
expect_closed 'configuration invalid: FILE_BOOT_MODE must be combined, api, scan-worker or preview-worker' \
  --env FILE_BOOT_MODE=unknown "${configured[@]}" "$image"
expect_closed 'configuration invalid: scan-worker requires FILE_MALWARE_SCANNER_ADDRESS' \
  --env FILE_BOOT_MODE=scan-worker --env FILE_UPLOADS_ENABLED=true "$image"
expect_closed 'receipt verifier unavailable' --env FILE_BOOT_MODE=receipt-verifier "$image"
expect_closed 'receipt verifier probe failed' "$image" --receipt-probe=/readyz
printf '%s\n' 'File service image starts every boot mode, the verifier and its probe in fail-closed mode without their dependencies'
