#!/usr/bin/env bash
# Sourced by release mutations. The GitHub concurrency group also covers the
# full preparation workflow when the candidate carries older deploy scripts.
# shellcheck source=scripts/deploy/nchat-prod/release-manifest.sh
source "${SCRIPT_DIR}/release-manifest.sh"

MESSAGE_SEQUENCE_STATE=nchat-message-sequence
MESSAGE_SEQUENCE_CAPABILITY=nchat.io/capability-message-sequence-writer
MESSAGE_SEQUENCE_QUALIFICATIONS="$ROOT_DIR/scripts/ci/message-sequence-writer-qualifications.txt"

sequence_state() {
  kubectl get configmap "$MESSAGE_SEQUENCE_STATE" -n "$NCHAT_PROD_NAMESPACE" -o json |
    jq -ce '.data | select(.schema == "nchat-message-sequence/v1"
      and (.holder | type == "string")
      and (.manifest_blue | type == "string")
      and (.manifest_green | type == "string")
      and (.approval | type == "string")
      and (.origin | type == "string")
      and (.phase == "open" or ((.phase == "intent" or .phase == "active")
        and (.approval | test("^[A-Za-z0-9#._:/-]{3,200}$"))
        and (.origin | test("^github:[0-9]+:[0-9]+:[0-9]+$")))))'
}

sequence_state_change() {
  local path="$1" holder="$2" value="$3" patch
  patch="$(jq -cn --arg path "/data/$path" --arg holder "$holder" --arg value "$value" '
    [{op:"test",path:"/data/holder",value:$holder}, {op:"replace",path:$path,value:$value}]')" || return 1
  kubectl patch configmap "$MESSAGE_SEQUENCE_STATE" -n "$NCHAT_PROD_NAMESPACE" --type=json -p "$patch" >/dev/null
}

sequence_lock() {
  local state
  state="$(sequence_state)" || prod_fail "message sequence release state cannot be proved"
  if [[ -n "${NCHAT_SEQUENCE_LOCK:-}" ]]; then
    [[ "$(jq -r .holder <<<"$state")" == "$NCHAT_SEQUENCE_LOCK" ]] ||
      prod_fail "parent release operation does not hold the message sequence lock"
    NCHAT_SEQUENCE_OWNS_LOCK=0
    return 0
  fi
  NCHAT_SEQUENCE_LOCK="$(cat /proc/sys/kernel/random/uuid)" ||
    prod_fail "cannot identify the release operation"
  sequence_state_change holder "" "$NCHAT_SEQUENCE_LOCK" ||
    prod_fail "another release operation holds the message sequence lock, or the state cannot be changed"
  NCHAT_SEQUENCE_OWNS_LOCK=1
  export NCHAT_SEQUENCE_LOCK
}

sequence_unlock() {
  if [[ "${NCHAT_SEQUENCE_OWNS_LOCK:-}" == 1 ]]; then
    sequence_state_change holder "$NCHAT_SEQUENCE_LOCK" "" ||
      echo "message sequence lock release failed; reconcile the holder before another mutation" >&2
  fi
}

sequence_phase() {
  local state
  state="$(sequence_state)" || return 1
  jq -e --arg holder "${NCHAT_SEQUENCE_LOCK:-}" '.holder == $holder' <<<"$state" >/dev/null || return 1
  jq -r .phase <<<"$state"
}

sequence_commit_capable() {
  local sha="$1" contract manifest
  contract="$(awk '$1 == "contract" && NF == 2 { print $2; n++ } END { if (n != 1) exit 1 }' "$MESSAGE_SEQUENCE_QUALIFICATIONS")" || return 1
  [[ "$sha" =~ ^[a-f0-9]{40}$ && "$contract" =~ ^[a-f0-9]{40}$ ]] || return 1
  git -C "$ROOT_DIR" merge-base --is-ancestor "$contract" "$sha" || return 1
  manifest="$(git -C "$ROOT_DIR" show "$sha:infra/k8s/base/services/chat-service/deployment.yaml")" || return 1
  grep -Eq '^[[:space:]]+nchat\.io/capability-message-sequence-writer:[[:space:]]*"?publish-first"?[[:space:]]*$' <<<"$manifest" ||
    awk -v sha="$sha" '$1 == sha && NF >= 2 { found = 1 } END { exit !found }' "$MESSAGE_SEQUENCE_QUALIFICATIONS"
}

sequence_prepared_manifest() {
  local phase manifest="$1" sha="$2" id
  phase="$(sequence_phase)" || prod_fail "message sequence release state cannot be proved"
  case "$phase" in
    open) return 0 ;;
    intent) prod_fail "message sequence activation is unresolved; release mutation refused" ;;
  esac
  [[ -n "$manifest" ]] || prod_fail "the sealed release manifest is required after message sequence activation"
  id="$(verified_release_manifest_id "$manifest")" || prod_fail "invalid message sequence release manifest"
  [[ -n "$id" && "$(jq -r .source_sha "$manifest/$RELEASE_MANIFEST_JSON")" == "$sha" ]] &&
    sequence_commit_capable "$sha" || prod_fail "release does not prove the publish-first writer"
}

sequence_deploy_manifest() {
  local manifest="$1" sha="$2" id="$3" artifacts="$4" image sealed_digest
  sequence_prepared_manifest "$manifest" "$sha"
  [[ -n "$manifest" ]] || return 0
  [[ "$(verified_release_manifest_id "$manifest")" == "$id" &&
     "$(jq -r .source_sha "$manifest/$RELEASE_MANIFEST_JSON")" == "$sha" ]] ||
    prod_fail "deployed release identity does not match its sealed manifest"
  for image in "${NCHAT_DEV_IMAGES[@]}"; do
    sealed_digest="$(jq -er --arg image "$image" '.images[$image]' "$manifest/$RELEASE_MANIFEST_JSON")" || return 1
    [[ "$sealed_digest" == "$(read_digest "$artifacts/digest-$image.txt")" ]] ||
      prod_fail "deployment digest differs from sealed manifest for $image"
  done
}

sequence_require_checkout() {
  local checkout="$1" sha="$2"
  [[ "$(git -C "$checkout" rev-parse HEAD)" == "$sha" ]] &&
    git -C "$checkout" diff --quiet HEAD -- infra/k8s scripts/deploy ||
    prod_fail "release checkout differs from the sealed source commit"
}

sequence_rendered_writer() {
  local rendered="$1" slot="$2" manifest="$3" digest
  digest="$(jq -er '.images["chat-service"]' "$manifest/$RELEASE_MANIFEST_JSON")" || return 1
  python3 - "$rendered" "$slot" "ghcr.io/nicrepository/nchat/chat-service@$digest" <<'PY'
import re
import sys

path, slot, image = sys.argv[1:]
with open(path, encoding="utf-8") as manifest:
    deployments = [
        doc for doc in re.split(r"(?m)^---$", manifest.read())
        if re.search(r"(?m)^kind: Deployment$", doc)
        and re.search(rf"(?m)^  name: chat-service-{slot}$", doc)
    ]
if len(deployments) != 1:
    sys.exit(1)
_, template = deployments[0].split("\n  template:\n", 1)
annotations = re.search(r"(?m)^      annotations:\n((?:^        .*\n)*)", template)
if not annotations or not re.search(r'(?m)^        nchat\.io/capability-message-sequence-writer: "?publish-first"?$', annotations[1]):
    sys.exit(1)
if not re.search(rf'(?m)^(?:        |      - )image: "?{re.escape(image)}"?$', template):
    sys.exit(1)
PY
}

sequence_slot_manifest() (
  local slot="$1" release="$2" state manifest directory digest component pods template
  local image="ghcr.io/nicrepository/nchat/chat-service"
  local wanted runtime_digest raw platform
  directory="$(mktemp -d)" || return 1
  trap 'rm -rf "$directory"' EXIT
  state="$(sequence_state)" || return 1
  manifest="$(jq -er --arg slot "$slot" '.["manifest_" + $slot] | select(type == "string" and length > 0)' <<<"$state")" ||
    prod_fail "no verified manifest retained for slot $slot"
  printf '%s' "$manifest" | base64 --decode >"$directory/$RELEASE_MANIFEST_JSON" || return 1
  printf '%s  %s\n' "${release#*:}" "$RELEASE_MANIFEST_JSON" >"$directory/$RELEASE_MANIFEST_SHA256"
  [[ "$(verified_release_manifest_id "$directory")" == "${release#*:}" &&
     "$(jq -r .source_sha "$directory/$RELEASE_MANIFEST_JSON")" == "${release%%:*}" ]] &&
    sequence_commit_capable "${release%%:*}" || prod_fail "slot $slot does not prove the publish-first release"
  digest="$(jq -r '.images["chat-service"]' "$directory/$RELEASE_MANIFEST_JSON")"
  wanted="$image@$digest"
  component="$(deployment_component "chat-service-$slot")" || return 1
  [[ -n "$component" && "$(deployment_image "chat-service-$slot")" == "$wanted" ]] ||
    prod_fail "chat-service-$slot template image differs from its manifest"
  template="$(deployment_template_annotation "chat-service-$slot" "$MESSAGE_SEQUENCE_CAPABILITY")" || return 1
  [[ "$template" == publish-first ]] || prod_fail "chat-service-$slot's pod template does not declare publish-first"
  pods="$(kubectl get pods -n "$NCHAT_PROD_NAMESPACE" -l "app.kubernetes.io/component=$component,$NCHAT_PROD_SLOT_LABEL=$slot" -o json)" ||
    prod_fail "cannot read chat-service-$slot pods"
  # Check all pods, including starting or terminating replicas that can still write.
  runtime_digest="$(jq -er --arg image "$wanted" --arg release "$release" --arg capability "$MESSAGE_SEQUENCE_CAPABILITY" '
    .items | select(length > 0) | map(
      if (.metadata.annotations[$capability] == "publish-first"
        and ((.metadata.annotations["nchat.io/release-sha"] // "") + ":" +
             (.metadata.annotations["nchat.io/release-id"] // "")) == $release
        and ([.spec.containers[] | select(.name == "chat-service") | .image] == [$image]))
      then ([.status.containerStatuses[] | select(.name == "chat-service") | .imageID] |
            if length == 1 and (.[0] | type == "string" and test("sha256:[0-9a-f]{64}$"))
            then .[0] | capture("(?<digest>sha256:[0-9a-f]{64})$").digest else error("missing imageID") end)
      else error("writer pod differs from verified release") end
    ) | unique | select(length == 1) | .[0]' <<<"$pods")" || prod_fail "cannot prove the running writer image in slot $slot"
  [[ "$runtime_digest" == "$digest" ]] && return 0
  # The build publishes an OCI index with attestations. Some runtimes report the
  # Linux amd64 child digest rather than the index digest they pulled.
  raw="$(docker buildx imagetools inspect --raw "$wanted")" ||
    prod_fail "cannot resolve the sealed chat-service OCI index"
  platform="$(jq -er '[.manifests[] | select(.platform.os == "linux" and .platform.architecture == "amd64") | .digest]
    | select(length == 1) | .[0]' <<<"$raw")" || return 1
  [[ "$runtime_digest" == "$platform" ]] || prod_fail "running chat-service image differs from its sealed release"
)

sequence_require_slot() {
  local phase
  phase="$(sequence_phase)" || prod_fail "message sequence release state cannot be proved"
  case "$phase" in
    open) return 0 ;;
    intent) prod_fail "message sequence activation is unresolved; release mutation refused" ;;
    active) sequence_slot_manifest "$@" ;;
  esac
}
