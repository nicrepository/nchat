#!/usr/bin/env bash
# Local packaging only; never pushes. Registry digest approval is a rollout prerequisite.
set -Eeuo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
build_dir="$(mktemp -d /tmp/nchat-signatures-build.XXXXXXXX)"
trap 'rm -rf -- "$build_dir"' EXIT
cd "$root_dir"
[[ "$#" -le 1 ]]
image="${1:-nchat-clamav-signatures:local-test}"
arch="$(go env GOHOSTARCH)"
labels=()
if [[ -n "${NCHAT_GUARDIAN_SOURCE_SHA:-}" ]]; then
  [[ "$NCHAT_GUARDIAN_SOURCE_SHA" =~ ^[a-f0-9]{40}$ && "$(git rev-parse HEAD)" == "$NCHAT_GUARDIAN_SOURCE_SHA" ]]
  [[ -z "$(git status --porcelain --untracked-files=all)" ]]
  labels=(--label "org.opencontainers.image.revision=$NCHAT_GUARDIAN_SOURCE_SHA" --label io.nchat.guardian.protocol=1)
fi
CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -ldflags='-s -w' -o "$build_dir/clamav-signatures" ./services/file-service/cmd/clamav-signatures
cp infra/docker/clamav-signatures/Dockerfile "$build_dir/Dockerfile"
docker build --network=none --pull=false --platform "linux/$arch" "${labels[@]}" -t "$image" "$build_dir"
bash scripts/testing/verify-clamav-helper-image.sh "$image" "linux/$arch"
