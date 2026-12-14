#!/usr/bin/env bash
# Behaviour tests for the nchat-dev GitOps publish (scripts/deploy/nchat-dev/gitops-publish.sh).
#
# The publish is the step that moves a release into the infrastructure repository, so the
# properties that matter are that it moves exactly the release's digests, that
# it writes the migrations Job Flux runs first, that publishing the same release
# twice changes nothing, and that it refuses rather than guesses when the
# repository is not what it expects.
#
# The repository is a local bare clone; the overlay rendered is the real
# migrations overlay. No cluster and no network beyond the verified kustomize.
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
PUBLISH="$ROOT_DIR/scripts/deploy/nchat-dev/gitops-publish.sh"
# shellcheck source=scripts/deploy/nchat-dev/kustomize.env
source "$ROOT_DIR/scripts/deploy/nchat-dev/kustomize.env"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/nchat-dev-gitops.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

if [[ "$(kustomize version 2>/dev/null)" != "$KUSTOMIZE_VERSION" ]]; then
  PATH="$(GITHUB_PATH='' "$ROOT_DIR/scripts/deploy/nchat-dev/install-kustomize.sh"):$PATH"
  export PATH
fi

IMAGES=(admin-service auth-service chat-service document-converter file-service
  media-service notification-service search-service admin-web web)
SHA=0123456789abcdef0123456789abcdef01234567
FAILURES=0

fail() {
  echo "FAIL: $*" >&2
  FAILURES=$((FAILURES + 1))
}

digest() {
  printf 'sha256:%064x' "$1"
}

# A k3s-dev with one Deployment per runtime image, each pinned by digest, and
# the empty migrations folder the infrastructure creates.
make_repository() {
  local seed="$WORK/seed" image
  rm -rf "$seed" "$WORK/k3s-dev.git"
  mkdir -p "$seed/nchat-dev" "$seed/nchat-dev-migracoes"
  for image in "${IMAGES[@]}"; do
    cat >"$seed/nchat-dev/deployment-$image.yaml" <<DEPLOYMENT
apiVersion: apps/v1
kind: Deployment
metadata:
  name: $image
  namespace: nchat-dev
spec:
  template:
    spec:
      containers:
        - name: $image
          image: ghcr.io/nicrepository/nchat/$image@$(digest 1)
DEPLOYMENT
  done
  printf 'apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources: []\n' \
    >"$seed/nchat-dev-migracoes/kustomization.yaml"
  git -C "$seed" init --quiet --initial-branch main
  git -C "$seed" add .
  git -C "$seed" -c user.name=test -c user.email=test@example.com commit --quiet -m seed
  git clone --quiet --bare "$seed" "$WORK/k3s-dev.git"
}

# Eleven digests, every one different from the seeded ones.
make_artifacts() {
  local image n=100
  rm -rf "$WORK/artifacts"
  mkdir -p "$WORK/artifacts"
  for image in "${IMAGES[@]}" migrations; do
    n=$((n + 1))
    digest "$n" >"$WORK/artifacts/digest-$image.txt"
  done
}

# Nothing pinned unless a case says so (PINNED_FILE), whatever the versioned
# release-pinned.txt currently lists.
publish() {
  K3S_DEV_REPOSITORY="file://$WORK/k3s-dev.git" ARTIFACTS_DIR="$WORK/artifacts" \
    NCHAT_DEV_RELEASE_PINNED_FILE="${PINNED_FILE:-/dev/null}" \
    DEPLOY_SHA="$1" K3S_DEV_TOKEN=test "$PUBLISH" >"$WORK/stdout" 2>"$WORK/out"
}

head_commit() {
  git -C "$WORK/k3s-dev.git" rev-parse main
}

commits() {
  git -C "$WORK/k3s-dev.git" rev-list --count main
}

show() {
  git -C "$WORK/k3s-dev.git" show "main:$1"
}

# A release is published: every image moves, the Job is named after it.
make_repository
make_artifacts
if publish "$SHA"; then
  [[ "$(commits)" -eq 2 ]] || fail "publishing a release must add exactly one commit"
  [[ "$(cat "$WORK/stdout")" == "commit=$(head_commit)" ]] ||
    fail "stdout must be exactly the published commit, got: $(cat "$WORK/stdout")"
  for image in "${IMAGES[@]}"; do
    show "nchat-dev/deployment-$image.yaml" | grep -q "nchat/$image@$(<"$WORK/artifacts/digest-$image.txt")" ||
      fail "$image was not pinned to the release digest"
  done
  show nchat-dev-migracoes/job.yaml | grep -q "name: nchat-migrations-${SHA:0:12}" ||
    fail "the migrations Job is not named after the release"
  show nchat-dev-migracoes/job.yaml | grep -q "nchat/migrations@$(<"$WORK/artifacts/digest-migrations.txt")" ||
    fail "the migrations Job does not run the release's migrations image"
  ! show nchat-dev-migracoes/job.yaml | grep -q 'ttlSecondsAfterFinished' ||
    fail "the migrations Job expires, and Flux would run it again every hour"
  show nchat-dev-migracoes/kustomization.yaml | grep -q 'job.yaml' ||
    fail "the migrations folder does not include the Job"
else
  fail "a well-formed release was refused: $(cat "$WORK/out")"
fi

# The same release again is a no-op, not a second commit.
if publish "$SHA"; then
  [[ "$(commits)" -eq 2 ]] || fail "republishing the same release added a commit"
  [[ "$(cat "$WORK/stdout")" == "commit=$(head_commit)" ]] ||
    fail "a republish must still name the commit that carries the release, got: $(cat "$WORK/stdout")"
else
  fail "republishing the same release failed: $(cat "$WORK/out")"
fi

write_platform_worker() {
  local name="$1" file="$2"
  cat >>"$file" <<DEPLOYMENT
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: $name
  namespace: nchat-dev
spec:
  template:
    spec:
      containers:
        - name: file-service
          image: ghcr.io/nicrepository/nchat/file-service@$(digest 2)
DEPLOYMENT
}

publish_fixture_change() {
  git -C "$WORK/mutant" add nchat-dev
  git -C "$WORK/mutant" -c user.name=test -c user.email=test@example.com commit --quiet -m fixture
  git -C "$WORK/mutant" push --quiet origin main
}

# Split and colocated platform workloads keep their own digest. The edit
# must preserve inline comments, YAML quotes, and other image fields.
for layout in split colocated; do
  make_repository
  make_artifacts
  rm -rf "$WORK/mutant"
  git clone --quiet "$WORK/k3s-dev.git" "$WORK/mutant"
  api="$WORK/mutant/nchat-dev/deployment-file-service.yaml"
  worker="$WORK/mutant/nchat-dev/platform-workers.yaml"
  if [[ "$layout" == colocated ]]; then worker="$api"; fi
  sed -i -E 's|( +image: )(.*)|\1"\2" # release API|' "$api"
  # The fixture is an API with an init container on the platform digest.
  cat >>"$api" <<DEPLOYMENT
      initContainers:
        - name: init
          image: ghcr.io/nicrepository/nchat/file-service@$(digest 2)
DEPLOYMENT
  write_platform_worker file-scan-worker "$worker"
  write_platform_worker receipt-verifier "$worker"
  publish_fixture_change
  if publish "$SHA"; then
    old_api_pin="ghcr.io/nicrepository/nchat/file-service@$(digest 1)"
    new_api_pin="ghcr.io/nicrepository/nchat/file-service@$(<"$WORK/artifacts/digest-file-service.txt")"
    sed "s#$old_api_pin#$new_api_pin#" "$api" >"$WORK/expected-api.yaml"
    show nchat-dev/deployment-file-service.yaml >"$WORK/actual-api.yaml"
    cmp -s "$WORK/expected-api.yaml" "$WORK/actual-api.yaml" ||
      fail "$layout: publishing must edit only the API digest"
    if [[ "$layout" == split ]]; then
      show nchat-dev/platform-workers.yaml >"$WORK/actual-workers.yaml"
      cmp -s "$worker" "$WORK/actual-workers.yaml" ||
        fail "publishing moved a platform worker in a separate manifest"
    fi
  else
    fail "$layout: API release was refused: $(cat "$WORK/out")"
  fi
done

for drift in missing_api duplicate_api duplicate_api_container wrong_namespace duplicate_image_key aliased_image; do
  make_repository
  make_artifacts
  rm -rf "$WORK/mutant"
  git clone --quiet "$WORK/k3s-dev.git" "$WORK/mutant"
  api="$WORK/mutant/nchat-dev/deployment-file-service.yaml"
  worker="$WORK/mutant/nchat-dev/platform-workers.yaml"
  case "$drift" in
    missing_api)
      rm "$api"
      write_platform_worker receipt-verifier "$worker"
      ;;
    duplicate_api)
      write_platform_worker file-service "$api"
      ;;
    duplicate_api_container)
      sed -n '/        - name: file-service/,$p' "$api" >"$WORK/duplicate-container.yaml"
      cat "$WORK/duplicate-container.yaml" >>"$api"
      ;;
    wrong_namespace)
      sed -i 's/namespace: nchat-dev/namespace: nchat-prod/' "$api"
      ;;
    duplicate_image_key)
      sed -n '/          image: /p' "$api" >"$WORK/duplicate-image.yaml"
      cat "$WORK/duplicate-image.yaml" >>"$api"
      ;;
    aliased_image)
      sed -i 's/image: ghcr/image: \&api-pin ghcr/' "$api"
      cat >>"$api" <<'DEPLOYMENT'
      initContainers:
        - name: init
          image: *api-pin
DEPLOYMENT
      ;;
  esac
  publish_fixture_change
  if publish "$SHA"; then
    fail "$drift: repository drift was not refused"
  fi
  [[ "$(commits)" -eq 2 ]] || fail "$drift: a refused release reached the repository"
done

# A manifest the script does not know how to move is refused, not skipped.
make_repository
make_artifacts
git clone --quiet "$WORK/k3s-dev.git" "$WORK/drift"
git -C "$WORK/drift" rm --quiet nchat-dev/deployment-web.yaml
git -C "$WORK/drift" -c user.name=test -c user.email=test@example.com commit --quiet -m drift
git -C "$WORK/drift" push --quiet origin main
if publish "$SHA"; then
  fail "a repository without the web Deployment was published anyway"
fi
[[ "$(commits)" -eq 2 ]] || fail "a refused release still reached the repository"

# A SHA that is not a full commit is refused before anything is touched.
if publish "${SHA:0:12}"; then
  fail "a short SHA was accepted"
fi

# A release-pinned image keeps every manifest the infrastructure pinned it in
# (file-service runs as four workloads in nchat-dev), and pinned migrations
# keep the infrastructure's Job; every other image still moves.
make_repository
make_artifacts
git clone --quiet "$WORK/k3s-dev.git" "$WORK/pinned"
for worker in file-scan-worker file-preview-worker receipt-verifier; do
  printf 'kind: Deployment\nmetadata:\n  name: %s\nspec:\n  template:\n    spec:\n      containers:\n      - image: ghcr.io/nicrepository/nchat/file-service@%s\n' \
    "$worker" "$(digest 1)" >"$WORK/pinned/nchat-dev/deployment-$worker.yaml"
done
printf 'kind: Job\nmetadata:\n  name: nchat-migrations-release\n' >"$WORK/pinned/nchat-dev-migracoes/job.yaml"
git -C "$WORK/pinned" add .
git -C "$WORK/pinned" -c user.name=test -c user.email=test@example.com commit --quiet -m pinned
git -C "$WORK/pinned" push --quiet origin main
printf '# a release outside develop\nfile-service\nmigrations  # schema ahead of develop\n' >"$WORK/release-pinned.txt"
if PINNED_FILE="$WORK/release-pinned.txt" publish "$SHA"; then
  for workload in file-service file-scan-worker file-preview-worker receipt-verifier; do
    show "nchat-dev/deployment-$workload.yaml" | grep -q "nchat/file-service@$(digest 1)" ||
      fail "the release-pinned $workload manifest was moved"
  done
  show nchat-dev/deployment-web.yaml | grep -q "nchat/web@$(<"$WORK/artifacts/digest-web.txt")" ||
    fail "an image that is not pinned did not move with the release"
  show nchat-dev-migracoes/job.yaml | grep -q "name: nchat-migrations-release" ||
    fail "pinned migrations had their Job rewritten"
else
  fail "a release with pinned images was refused: $(cat "$WORK/out")"
fi

# A pinned name the release does not publish is refused rather than ignored.
make_repository
make_artifacts
printf 'file-servce\n' >"$WORK/release-pinned.txt"
if PINNED_FILE="$WORK/release-pinned.txt" publish "$SHA"; then
  fail "a misspelt release-pinned name was accepted"
fi

if [[ "$FAILURES" -gt 0 ]]; then
  echo "nchat-dev gitops publish tests: $FAILURES failure(s)"
  exit 1
fi
echo "nchat-dev gitops publish tests passed."
