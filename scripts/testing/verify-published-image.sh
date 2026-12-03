#!/usr/bin/env bash
# Prove a pushed image is the reviewed build before anyone may promote its digest.
#
# Usage: verify-published-image.sh <ghcr.io/owner/repo/image@sha256:...> <source-sha> <protocol|-> <smoke|-> [tested-image]
#
# Everything is read back from the registry by digest, never by tag:
#   - the index is that digest and holds exactly one runnable build, linux/amd64,
#     plus its attestation manifest;
#   - the provenance is mode=max, from <owner>/<repo>, for linux/amd64, and an SPDX SBOM exists;
#   - the image labels name the source revision, the repository, an RFC 3339 UTC
#     creation time and, when <protocol> is not "-", io.nchat.guardian.protocol=<protocol>
#     (and no protocol label at all when it is "-").
# That is a superset of what verify_registry_image in scripts/ci/guardian_rollout.py demands.
# The image is then pulled by digest for linux/amd64, the smoke script runs against
# that digest and, when a locally tested candidate is named, the pushed filesystem
# must be exactly the tested one (same uncompressed layer digests).
set -Eeuo pipefail

fail() {
  echo "Published image refused: $*" >&2
  exit 1
}

[[ "$#" -ge 4 && "$#" -le 5 ]] || fail "usage: <ghcr reference@digest> <source-sha> <protocol|-> <smoke|-> [tested-image]"
reference="$1" source_sha="$2" protocol="$3" smoke="$4" tested="${5:-}"
digest_pattern='^ghcr\.io/([a-z0-9-]+/[a-z0-9._-]+)/[a-z0-9._/-]+@(sha256:[a-f0-9]{64})$'
[[ "$reference" =~ $digest_pattern ]] || fail "the reference must be ghcr.io/<owner>/<repo>/<image>@sha256:<digest>"
repository="${BASH_REMATCH[1]}" digest="${BASH_REMATCH[2]}"
[[ "$source_sha" =~ ^[a-f0-9]{40}$ ]] || fail "the source SHA must be 40 lowercase hex characters"
[[ "$protocol" == - || "$protocol" == 1 ]] || fail "the protocol must be 1 or -"

inspect() {
  docker buildx imagetools inspect --format "{{json .$2}}" "$1"
}

manifest="$(inspect "$reference" Manifest)"
image="$(jq -er --arg digest "$digest" '
  select(.digest == $digest)
  | [.manifests[]? | select(.annotations["vnd.docker.reference.type"] != "attestation-manifest")]
  | select(length == 1 and .[0].platform.os == "linux" and .[0].platform.architecture == "amd64"
           and (.[0].platform.variant // "") == "")
  | .[0].digest' <<<"$manifest")" || fail "the index must be $digest and hold exactly one linux/amd64 build"
jq -e --arg image "$image" '[.manifests[] | select(.annotations["vnd.docker.reference.type"] == "attestation-manifest"
  and .annotations["vnd.docker.reference.digest"] == $image)] | length == 1' <<<"$manifest" >/dev/null ||
  fail "the linux/amd64 build has no attestation manifest"

inspect "$reference" Provenance | jq -e --arg repository "$repository" '.SLSA.buildDefinition.internalParameters
  | .github_repository == $repository and .targetPlatform == "linux/amd64" and .buildConfig != null' >/dev/null ||
  fail "the provenance must be mode=max, built by $repository, for linux/amd64"
inspect "$reference" SBOM | jq -e '.SPDX.packages | length > 0' >/dev/null || fail "the image has no SPDX SBOM"

inspect "${reference%@*}@$image" Image | jq -e --arg sha "$source_sha" --arg protocol "$protocol" \
  --arg source "https://github.com/$repository" '.config.Labels as $labels
  | .os == "linux" and .architecture == "amd64"
  and $labels["org.opencontainers.image.revision"] == $sha
  and $labels["org.opencontainers.image.source"] == $source
  and ($labels["org.opencontainers.image.created"] // "" | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$"))
  and ($labels["io.nchat.guardian.protocol"] // "-") == $protocol' >/dev/null ||
  fail "the linux/amd64 image config does not carry the labels of revision $source_sha"

docker pull --quiet --platform linux/amd64 "$reference" >/dev/null
layers() {
  docker image inspect --format '{{json .RootFS.Layers}}' "$1"
}
if [[ -n "$tested" && "$(layers "$reference")" != "$(layers "$tested")" ]]; then
  fail "the pushed filesystem is not the candidate that was tested"
fi
if [[ "$smoke" != - ]]; then
  bash "$smoke" "$reference" linux/amd64 || fail "the smoke failed on the pulled digest"
fi
printf 'Published image verified: %s (revision %s, linux/amd64, provenance mode=max, SBOM)\n' "$reference" "$source_sha"
