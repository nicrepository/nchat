#!/usr/bin/env bash
# Shared helpers for the production Blue/Green operations (issue #626).
# Sourced by the scripts beside it; the caller enables set -Eeuo pipefail.
#
# Two rules shape everything here:
#
#   1. The cluster is the source of truth. The active slot is read back from the
#      stable Services' selectors on every call. Nothing is cached in a file, a
#      variable or an operator's memory, so two people running these scripts
#      minutes apart cannot disagree about what is live.
#
#   2. A slot name is never a free string. It is checked against an allowlist
#      before it reaches a selector, a resource name or a kubectl argument.

NCHAT_PROD_NAMESPACE="${NCHAT_PROD_NAMESPACE:-nchat-prod}"
# Refusing an unexpected context by default is the difference between a typo and
# an outage. Overridable for a rehearsal cluster, never silently.
NCHAT_PROD_CONTEXT="${NCHAT_PROD_CONTEXT:-nchat-prod-deployer}"
NCHAT_PROD_SLOT_LABEL='nchat.io/release-slot'
# The two annotations that together identify what a slot is running: the commit
# it was built from, and the sealed release whose digests it actually pins.
NCHAT_PROD_RELEASE_SHA_ANNOTATION='nchat.io/release-sha'
NCHAT_PROD_RELEASE_ID_ANNOTATION='nchat.io/release-id'
# Written beside the digests by release-digests.sh, read by the deploy.
NCHAT_PROD_RELEASE_ID_FILE=release-id.txt
# How long the candidate smoke may wait, right after a deploy, for the finished
# rollout's old pods to leave: up to ATTEMPTS observations, INTERVAL seconds
# apart. `rollout status` returns once the new pods are Ready, while the
# replaced ones may stay Ready through their 60s terminationGracePeriodSeconds,
# so the default window (90s) outlasts that. Only observe_settled_slot_release
# reads these; every other gate takes one observation and answers at once.
# Bounded in release_settle_bounds_valid; the tests set 0s.
NCHAT_PROD_RELEASE_SETTLE_ATTEMPTS="${NCHAT_PROD_RELEASE_SETTLE_ATTEMPTS:-19}"
NCHAT_PROD_RELEASE_SETTLE_INTERVAL="${NCHAT_PROD_RELEASE_SETTLE_INTERVAL:-5}"
NCHAT_PROD_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
NCHAT_PROD_SLOTS=(blue green)
# The application settings every service reads through envFrom.
NCHAT_PROD_CONFIGMAP=nchat-config
# Manual presence (issue #798). A release that honours a stored manual state
# stamps this annotation on the pod template of every workload that reads one,
# from its own manifests; a release from before #798 cannot carry it, whatever
# the ConfigMap says. See require_presence_capable_cluster and
# require_presence_capable_target.
NCHAT_PROD_PRESENCE_CAPABILITY_ANNOTATION='nchat.io/capability-manual-presence'
NCHAT_PROD_PRESENCE_CAPABILITY_VALUE=v1
NCHAT_PROD_PRESENCE_READERS=(chat-service notification-service)
# Written on nchat-config the first time manual presence is enabled, and never
# removed by a script: from then on stored states may exist that a build
# without the capability would ignore, gate open or not.
NCHAT_PROD_PRESENCE_ACTIVATED_ANNOTATION='nchat.io/manual-presence-activated'

# Unread by message_seq (issue #1221): what a chat-service that writes the unread
# frontier carries, and when, and on whose approval, the capability was opened.
NCHAT_PROD_SEQ_UNREAD_CAPABILITY_ANNOTATION='nchat.io/capability-message-seq-unread'
NCHAT_PROD_SEQ_UNREAD_ACTIVATED_ANNOTATION='nchat.io/message-seq-unread-activated'

# Read exposures (issue #1364, E7): the key that lets chat-service collect them, and
# what a chat-service that asks the database's gate first carries.
NCHAT_PROD_EXPOSURE_KEY=CHAT_MESSAGE_EXPOSURE_ENABLED
NCHAT_PROD_EXPOSURE_CAPABILITY_ANNOTATION='nchat.io/capability-read-exposure-gate'
# The slot the first production release is established in. Blue is the baseline
# by definition; bootstrap.sh and the baseline smoke both read it from here so
# the two cannot disagree about which slot that is.
NCHAT_PROD_BASELINE_SLOT=blue
# The stable Services, in the order status reports them. These are the names
# Traefik routes to; the per-slot Services (<name>-blue / <name>-green) are
# derived from them and never appear in an Ingress backend.
NCHAT_PROD_STABLE_SERVICES=(
  nchat-web
  nchat-admin-web
  auth-service
  chat-service
  file-service
  document-converter
  notification-service
  admin-service
  search-service
  media-service
)

# Ends the operation. `exit`, not `return`: every caller writes
#
#     something || prod_fail "..."
#
# and a `return 1` there sets the status of that one compound statement without
# leaving the function, so execution carried on to the next line. That is not a
# style detail — it is how resolve_active_slot came to report the two-element
# list "blue\ngreen" as a valid active slot and let a mixed cluster look
# uniform. Inside a command substitution this exits only that subshell, which is
# exactly the failure the caller is testing for.
prod_fail() {
  echo "error: $*" >&2
  exit 1
}

is_valid_slot() {
  local candidate="$1" slot
  for slot in "${NCHAT_PROD_SLOTS[@]}"; do
    [[ "$candidate" == "$slot" ]] && return 0
  done
  return 1
}

opposite_slot() {
  case "$1" in
    blue) printf 'green' ;;
    green) printf 'blue' ;;
    *) return 1 ;;
  esac
}

require_context() {
  local actual
  actual="$(kubectl config current-context)" || return 1
  [[ "$actual" == "$NCHAT_PROD_CONTEXT" ]] ||
    prod_fail "kube context is '$actual', expected '$NCHAT_PROD_CONTEXT'"
}

# Confirms the configured namespace is usable by the current identity, using a
# namespaced read only.
#
# `kubectl get namespace` asked for the cluster-scoped `namespaces` resource,
# which the production deployer is deliberately not allowed to read: a namespace
# gate is not a reason to hand a deploy identity a cluster-wide permission. So
# the gate asks the question in the namespace instead -- listing Services, a
# permission the Role already grants and the one every later read depends on.
#
# Under that identity the authorization is the existence check. The RoleBinding
# lives in this namespace and nowhere else, so a namespace that does not exist,
# or any other namespace, answers Forbidden rather than an empty list. The two
# are not distinguishable here and are not guessed apart: only the exit status
# decides, kubectl's stderr is never parsed, and anything short of a successful
# read -- Forbidden, an absent namespace, an API error -- stops the operation.
require_namespace() {
  kubectl get services -n "$NCHAT_PROD_NAMESPACE" >/dev/null 2>&1 ||
    prod_fail "namespace '$NCHAT_PROD_NAMESPACE' does not exist or is not readable with the current context and credentials"
}

# The state of one stable Service, as a single token:
#
#   blue | green   the slot it selects
#   MISSING        the Service does not exist
#   UNSET          it exists but carries no release-slot key
#   <literal>      any other selector value, reported verbatim
#
# These are four different operational situations and the caller must be able to
# tell them apart. A Service deleted mid-cutover is not the same problem as one
# whose selector was never patched, and neither is "mixed"; collapsing them into
# an empty string is what made a partially cut-over namespace unreadable.
service_slot() {
  local service="$1" selector
  if ! selector="$(kubectl get service "$service" -n "$NCHAT_PROD_NAMESPACE" \
    -o "jsonpath={.spec.selector['nchat\\.io/release-slot']}" 2>/dev/null)"; then
    printf 'MISSING'
    return 0
  fi
  printf '%s' "${selector:-UNSET}"
}

# One "<service> <slot>" line per stable Service. Every other function reads the
# cluster through this one, so there is a single place where the mapping is
# obtained and a single shape for the tests to exercise.
collect_service_slots() {
  local service
  for service in "${NCHAT_PROD_STABLE_SERVICES[@]}"; do
    printf '%s %s\n' "$service" "$(service_slot "$service")"
  done
}

distinct_slots() {
  awk '{ print $2 }' <<<"$1" | LC_ALL=C sort -u
}

# The one slot every stable Service agrees on, or failure.
#
# A mixed state is a real operational condition — a cutover that stopped halfway
# — and read-only commands report it while mutating commands refuse to guess
# their way out of it. Mutating commands take their target from the operator
# instead; see require_target_slot.
resolve_active_slot() {
  local mapping="$1" slots count
  slots="$(distinct_slots "$mapping")"
  count="$(printf '%s\n' "$slots" | grep -c .)"
  [[ "$count" -eq 1 ]] || prod_fail "services do not agree on a slot (mixed state)"
  is_valid_slot "$slots" || prod_fail "services select an unknown slot: $slots"
  printf '%s' "$slots"
}

# Parses "--target <slot>" and nothing else.
#
# Every production mutation names its destination explicitly. Deriving it as
# opposite_slot(active) makes the operation depend on the state it is about to
# change, which turns a retry into a reversal: a rollback from Green to Blue,
# run twice, would read Blue as active and send production straight back to the
# release it had just abandoned. A named target is idempotent — running it again
# converges to the same place — and it is the only form that can express intent
# at all when the cluster is mixed and there is no "opposite" to speak of.
parse_target_slot() {
  local flag="${1:-}" value="${2:-}"
  [[ "$flag" == "--target" ]] || return 1
  is_valid_slot "$value" || return 1
  printf '%s' "$value"
}

# Fails before any mutation when the target is missing or not an allowlisted
# slot, so no operator-supplied string ever reaches a selector or a patch.
require_target_slot() {
  local target
  target="$(parse_target_slot "$@")" ||
    prod_fail "a target slot is required: --target <blue|green>"
  printf '%s' "$target"
}

# True when every stable Service already selects the target: the operation has
# nothing to move and must report a no-op rather than invert anything.
all_services_on_slot() {
  local mapping="$1" target="$2" slots
  slots="$(distinct_slots "$mapping")"
  [[ "$slots" == "$target" ]]
}

# The preflight of a promotion to an explicit, already-authorised target.
#
# `resolve_active_slot` is the wrong question here and answering it is a bug: it
# refuses every mixed reading, and a mixed reading of blue and green is the
# normal shape of a cutover to this same target that stopped part-way. Refusing
# it would make the documented retry -- `--target <the same slot>` -- impossible
# through the one path that is supposed to converge it, while a namespace
# holding `purple`, an unset selector or a Service that is not there would be
# just as "mixed" and needs to fail.
#
# So the mapping is classified against the target instead of being resolved into
# an active slot. Every stable Service must select the target or its opposite;
# anything else is a state this cannot describe, and it fails before any
# mutation. The target itself is never derived from what is found -- it is the
# caller's, it stays the caller's, and a retry converges rather than reversing.
require_promotable_selectors() {
  local mapping="$1" target="$2" other service slot
  is_valid_slot "$target" ||
    prod_fail "the promotion target must be one of ${NCHAT_PROD_SLOTS[*]}, got '$target'"
  other="$(opposite_slot "$target")"
  while read -r service slot; do
    if [[ "$slot" != "$target" && "$slot" != "$other" ]]; then
      printf '%s\n' "$mapping" >&2
      prod_fail "service/$service selects '$slot', which is neither $target nor $other; cutover blocked"
    fi
  done <<<"$mapping"
}

# Everything Kubernetes reports about a rollout, as one pipe-separated record:
#   generation|observedGeneration|replicas|updated|ready|available|unavailable
deployment_rollout_state() {
  local deployment="$1" template
  template='{.metadata.generation}|{.status.observedGeneration}|{.spec.replicas}'
  template+='|{.status.updatedReplicas}|{.status.readyReplicas}'
  template+='|{.status.availableReplicas}|{.status.unavailableReplicas}'
  kubectl get deployment "$deployment" -n "$NCHAT_PROD_NAMESPACE" \
    -o "jsonpath=$template" 2>/dev/null
}

# The controller has caught up with the object, and the object asks for pods.
#
# An absent field is never healthy: status is populated by the controller, so
# "not reported yet" means the rollout has not been observed, not that it
# succeeded.
rollout_reported_fully() {
  local generation="$1" observed="$2" desired="$3"
  [[ -n "$generation" && -n "$observed" && -n "$desired" ]] || return 1
  [[ "$desired" -gt 0 ]] || return 1
  [[ "$observed" -ge "$generation" ]] || return 1
}

# Every replica is the NEW one, and every one of them is serving.
#
# updatedReplicas is the field that distinguishes the two: readyReplicas counts
# pods of any generation, so a stuck rollout whose previous pods are still up
# satisfies "ready == desired" while none of the new pods exist.
rollout_replicas_settled() {
  local desired="$1" updated="$2" ready="$3" available="$4" unavailable="$5"
  [[ "${updated:-0}" -eq "$desired" ]] || return 1
  [[ "${ready:-0}" -eq "$desired" ]] || return 1
  [[ "${available:-0}" -eq "$desired" ]] || return 1
  [[ "${unavailable:-0}" -eq 0 ]] || return 1
}

# Pure, so the tests can drive every rollout shape without a cluster.
rollout_is_complete() {
  local generation observed desired updated ready available unavailable
  IFS='|' read -r generation observed desired updated ready available unavailable <<<"$1"
  rollout_reported_fully "$generation" "$observed" "$desired" || return 1
  rollout_replicas_settled "$desired" "$updated" "$ready" "$available" "$unavailable"
}

# A workload is ready only when its CURRENT generation has fully rolled out.
#
# The previous test was readyReplicas == spec.replicas, which is satisfied by
# the pods of the release being replaced: apply B, let its pods fail to
# schedule, and A's two Ready pods still answered the question "is this
# Deployment ready?" with yes — so a candidate that never started could be
# smoked and promoted.
deployment_ready() {
  local record
  record="$(deployment_rollout_state "$1")" || return 1
  rollout_is_complete "$record"
}

# Every workload of a slot, Ready. Reports each failure rather than the first,
# so one run tells an operator everything that is wrong.
slot_ready() {
  local slot="$1" service failures=0
  is_valid_slot "$slot" || return 1
  for service in "${NCHAT_PROD_STABLE_SERVICES[@]}"; do
    if ! deployment_ready "$service-$slot"; then
      echo "not ready: deployment/$service-$slot" >&2
      failures=$((failures + 1))
    fi
  done
  [[ "$failures" -eq 0 ]]
}

# The component label a Deployment selects on, read from the object rather than
# mapped from its name: it is the relation Kubernetes itself uses to find the
# workload's pods, so it cannot drift from what is actually deployed.
#
# Empty for a Deployment that does not exist, a failure when it cannot be read.
# `--ignore-not-found` is what separates the two by exit status alone: without
# it, NotFound and a refused or unreachable API both exit 1, and an unreadable
# slot read as an undeployed one.
deployment_component() {
  kubectl get deployment "$1" -n "$NCHAT_PROD_NAMESPACE" --ignore-not-found \
    -o "jsonpath={.spec.selector.matchLabels['app\\.kubernetes\\.io/component']}"
}

# The image a Deployment asks for: empty when it does not exist, a failure when
# it cannot be read, exactly as deployment_component.
deployment_image() {
  kubectl get deployment "$1" -n "$NCHAT_PROD_NAMESPACE" --ignore-not-found \
    -o jsonpath='{.spec.template.spec.containers[0].image}'
}

# One line per Ready pod of a workload in a slot, rendered by the jq expression
# in $3.
#
# Ready is decided in jq over `-o json`, not in a jsonpath filter. A filter on
# the Ready condition nested inside a filter on .items is refused by kubectl's
# parser ("unterminated filter"), and with its stderr discarded that read as a
# workload with no Ready pod: production smokes of a healthy, uniformly
# annotated slot failed as "carries more than one release".
#
# The listing and the filter run as two steps so a kubectl failure (RBAC, API,
# context) is a failure of this function, never an empty list that a caller
# would read as "no Ready pod". $3 is always a constant from this directory,
# never data.
ready_pods() {
  local component="$1" slot="$2" render="$3" pods
  command -v jq >/dev/null || prod_fail "jq is required"
  pods="$(kubectl get pods -n "$NCHAT_PROD_NAMESPACE"     -l "app.kubernetes.io/component=$component,$NCHAT_PROD_SLOT_LABEL=$slot"     -o json)" || {
    echo "error: could not list the pods of $component in slot $slot" >&2
    return 1
  }
  jq -r '.items[]
    | select(any(.status.conditions[]?; .type == "Ready" and .status == "True"))
    | '"$render" <<<"$pods"
}

# The release each READY pod of a workload is running, one per line.
#
# The pods, not the Deployment. The Deployment's annotation is the release we
# asked for; these are the releases actually serving. The two differ for the
# whole of a stuck rollout, which is precisely when it matters.
#
# The annotation reaches pods because the slot Kustomization sets it as a common
# annotation, which kustomize applies to spec.template.metadata as well.
#
# A Deployment that does not exist has no pods: nothing, successfully. A pod
# listing that fails is a failure, so the caller cannot mistake it for "none".
deployment_observed_releases() {
  local deployment="$1" slot="$2" component
  component="$(deployment_component "$deployment")" || return 1
  [[ -n "$component" ]] || return 0
  # Both halves of the identity, joined, so every gate downstream compares the
  # code AND the bytes. A pod missing either annotation yields a value that
  # matches no valid release and is refused rather than defaulted.
  ready_pods "$component" "$slot" \
    '"\(.metadata.annotations["nchat.io/release-sha"] // ""):\(.metadata.annotations["nchat.io/release-id"] // "")"'
}

# The single release every Ready pod of a workload carries, or a state token.
#
#   <sha>:<id>     every Ready pod runs this release
#   none           the workload has no Ready pod
#   mixed          Ready pods disagree — a rollout caught in the middle
#   unset          the pods carry no complete release identity
#
# Fails, rather than answering, when the pods could not be read.
observed_release_of() {
  local deployment="$1" slot="$2" releases distinct count
  releases="$(deployment_observed_releases "$deployment" "$slot")" || return 1
  distinct="$(grep -v '^[[:space:]]*$' <<<"$releases" | LC_ALL=C sort -u)"
  count="$(printf '%s\n' "$distinct" | grep -c .)"
  [[ "$count" -ne 0 ]] || { printf 'none'; return 0; }
  [[ "$count" -eq 1 ]] || { printf 'mixed'; return 0; }
  # An identity is the commit and the sealed release together. A pod carrying
  # only one of the two annotations produces a half-formed value here, and
  # naming it explicitly is what stops it being compared as though it were a
  # release: `unset` is refused by every caller, a truncated pair might not be.
  [[ "$distinct" =~ ^[a-f0-9]{40}:[a-f0-9]{64}$ ]] || { printf 'unset'; return 0; }
  printf '%s' "$distinct"
}

# "<workload> <observed-release> <image>" for every workload of a slot.
#
# Every workload, not one of them: reading the slot's version from
# chat-service alone would report a clean release while file-service and
# media-service were still on the previous one, which is exactly the state a
# half-applied deploy leaves behind and exactly the state an operator must not
# promote.
#
# Observed, not desired. A workload whose rollout has not completed reports the
# release its Ready pods are on, so a slot mid-rollout can never be mistaken for
# one that finished. A workload that does not exist is "none absent"; one that
# cannot be read fails the whole listing.
slot_workload_releases() {
  local slot="$1" service observed image
  is_valid_slot "$slot" || return 1
  for service in "${NCHAT_PROD_STABLE_SERVICES[@]}"; do
    image="$(deployment_image "$service-$slot")" || return 1
    observed="$(observed_release_of "$service-$slot" "$slot")" || return 1
    printf '%s %s %s\n' "$service" "${observed:-none}" "${image:-absent}"
  done
}

# How many workloads of a slot exist. A Deployment that cannot be read is a
# failure here, never an absent one: counted as absent, an unreadable slot
# became NOT_DEPLOYED, which the baseline smoke accepts as "no rival slot".
slot_deployed_workloads() {
  local slot="$1" service image count=0
  for service in "${NCHAT_PROD_STABLE_SERVICES[@]}"; do
    image="$(deployment_image "$service-$slot")" || return 1
    [[ -z "$image" ]] || count=$((count + 1))
  done
  printf '%s' "$count"
}

# Every workload of the slot has finished rolling out its current generation.
slot_rollout_complete() {
  local slot="$1" service
  for service in "${NCHAT_PROD_STABLE_SERVICES[@]}"; do
    deployment_ready "$service-$slot" || return 1
  done
}

# The state a set of workload lines describes, for a slot whose workloads all
# exist and have finished rolling out. Pure: it reads nothing, so the verdict and the lines printed to
# explain it cannot come from two different moments.
#
#   CONSISTENT <sha>:<id>   every workload carries the same complete release
#   MIXED                   anything else
classify_slot_releases() {
  local releases="$1" identities distinct
  # A workload that vanished between the count and this read.
  if awk '$3 == "absent" { found = 1 } END { exit !found }' <<<"$releases"; then
    printf 'MIXED'
    return 0
  fi
  identities="$(awk '{ print $2 }' <<<"$releases" | LC_ALL=C sort -u)"
  distinct="$(printf '%s\n' "$identities" | grep -c . || true)"
  if [[ "$distinct" -ne 1 ]]; then
    printf 'MIXED'
    return 0
  fi
  # "none" (no Ready pod carries a release), "mixed" (they disagree) and
  # "unset" (no complete identity) are answers about the observed state, never
  # a release to promote.
  case "$identities" in
    none | mixed | unset) printf 'MIXED'; return 0 ;;
  esac
  printf 'CONSISTENT %s' "$identities"
}

# What a slot's Deployments alone decide, before any pod is classified: MIXED
# when only some of them exist -- a deploy that landed half-way, whatever the
# rest are doing -- ROLLING_OUT when all exist but one has not finished, and
# nothing when the pods have to decide.
slot_deployment_state() {
  local slot="$1" deployed="$2"
  if ((deployed < ${#NCHAT_PROD_STABLE_SERVICES[@]})); then
    printf 'MIXED'
    return 0
  fi
  slot_rollout_complete "$slot" || printf 'ROLLING_OUT'
}

# One observation of a slot: its state on the first line, then the
# "<workload> <observed-release> <image>" lines that state was decided from.
#
#   CONSISTENT <sha>:<id>  every workload carries the same release
#   NOT_DEPLOYED           no workload of this slot exists
#   ROLLING_OUT            every workload exists, one has not finished rolling out
#   MIXED                  only some workloads exist, or they disagree,
#                          or one carries no complete release identity
#
# NOT_DEPLOYED is deliberately separate from MIXED. After bootstrap the second
# slot legitimately does not exist, and reporting that as a fault would train
# operators to ignore the one message that means a deploy landed half-way.
#
# Rollout first, pods second. A slot whose new pods are still Pending is
# serving the previous release from pods that remain Ready, and classifying
# those is what let a stuck deploy be smoked and promoted. Reading the pods
# before the rollout check also let a rollout finish between the two reads, so
# a snapshot from before completion was judged as the final one. For
# ROLLING_OUT the lines are only evidence: they are never classified.
#
# Exactly one observation: no wait and no retry. Every gate answers from the
# present state; only the candidate smoke opts into observe_settled_slot_release.
observe_slot_release() {
  local slot="$1" deployed state="" releases
  is_valid_slot "$slot" || return 1
  deployed="$(slot_deployed_workloads "$slot")" || return 1
  if [[ "$deployed" -eq 0 ]]; then
    printf 'NOT_DEPLOYED\n'
    return 0
  fi
  state="$(slot_deployment_state "$slot" "$deployed")"
  releases="$(slot_workload_releases "$slot")" || return 1
  [[ -n "$state" ]] || state="$(classify_slot_releases "$releases")"
  printf '%s\n%s\n' "$state" "$releases"
}

# The two halves of an observation.
release_observation_state() { printf '%s' "${1%%$'\n'*}"; }

release_observation_workloads() {
  [[ "$1" == *$'\n'* ]] || return 0
  printf '%s\n' "${1#*$'\n'}"
}

# Whether a MIXED observation can still settle on its own.
#
# Only one shape can. After a rollout has completed, a workload whose Ready pods
# disagree with each other is a replaced pod that has not left yet: `rollout
# status` does not wait for it, and it may stay Ready through its grace period.
# It leaves, or the observation stays MIXED.
#
# Nothing else is waited for, because nothing else goes away by waiting. A
# missing annotation ("unset") stays missing; a workload with no Ready pod after
# its rollout reported them Ready ("none") is not a lag, since the pods are
# written before the controller counts them; and workloads that each agree with
# themselves but not with each other are a deploy that landed half-way.
slot_release_settling() {
  local observation="$1"
  [[ "$(release_observation_state "$observation")" == MIXED ]] || return 1
  release_observation_workloads "$observation" | awk '
    $2 == "mixed" { mixed = 1 }
    $2 == "none" || $2 == "unset" { settled = 1 }
    END { exit !(mixed && !settled) }'
}

# The settle window is configuration an operator can set, so it is bounded
# rather than trusted: at least one observation, never more than 300s of wait.
release_settle_bounds_valid() {
  local attempts="$NCHAT_PROD_RELEASE_SETTLE_ATTEMPTS" interval="$NCHAT_PROD_RELEASE_SETTLE_INTERVAL"
  [[ "$attempts" =~ ^[0-9]{1,3}$ && "$interval" =~ ^[0-9]{1,3}$ ]] || return 1
  ((10#$attempts >= 1 && (10#$attempts - 1) * 10#$interval <= 300))
}

# An observation of the slot that is no longer settling, or the last one taken
# when the window runs out -- which then stays MIXED and blocks as it always
# did.
#
# For the candidate smoke that runs right after `rollout status`, and nothing
# else. status, cutover and rollback describe the slot as it is now: a MIXED
# there is either a real fault or a deploy still settling, and in both cases the
# answer is to refuse now, not to wait up to 90s for it to change.
#
# Each attempt is a whole new observation, rollout check included, so a rollout
# that restarts meanwhile ends the wait as ROLLING_OUT. A read that fails ends
# it at once: an API, RBAC or context failure is not a release settling, and
# retrying it would only turn a hard refusal into a slow one.
observe_settled_slot_release() {
  local slot="$1" observation attempt=1
  release_settle_bounds_valid || {
    echo "error: NCHAT_PROD_RELEASE_SETTLE_ATTEMPTS must be 1-999 and NCHAT_PROD_RELEASE_SETTLE_INTERVAL 0-999, waiting at most 300s" >&2
    return 1
  }
  observation="$(observe_slot_release "$slot")" || return 1
  while slot_release_settling "$observation" && ((attempt < 10#$NCHAT_PROD_RELEASE_SETTLE_ATTEMPTS)); do
    echo "slot $slot: replaced pods are still Ready beside the new ones; observing again in ${NCHAT_PROD_RELEASE_SETTLE_INTERVAL}s ($attempt/$NCHAT_PROD_RELEASE_SETTLE_ATTEMPTS)" >&2
    sleep "$NCHAT_PROD_RELEASE_SETTLE_INTERVAL"
    observation="$(observe_slot_release "$slot")" || return 1
    attempt=$((attempt + 1))
  done
  printf '%s\n' "$observation"
}

# The workload lines of an observation, for an operator. While rolling out, the
# releases are labelled as observed: the Deployment is still asking for another.
print_release_observation() {
  local observation="$1" indent="$2" label=""
  [[ "$(release_observation_state "$observation")" != ROLLING_OUT ]] || label="observed="
  release_observation_workloads "$observation" |
    awk -v indent="$indent" -v label="$label" \
      '{ printf "%s%-22s %s%s  %s\n", indent, $1, label, $2, $3 }'
}

# What state a slot's release is in now, as one token (see
# observe_slot_release). One observation, never a wait.
slot_release_state() {
  local observation
  observation="$(observe_slot_release "$1")" || return 1
  release_observation_state "$observation"
}

# The single release SHA a slot carries, or failure when it is not consistent.
slot_release() {
  local slot="$1" state
  state="$(slot_release_state "$slot")" || return 1
  [[ "$state" == CONSISTENT\ * ]] || return 1
  printf '%s' "${state#CONSISTENT }"
}

# The gate every promotion passes through.
#
# Readiness is not enough. A slot whose nine Deployments are all Ready can still
# be carrying two different releases -- chat-service on the new one, file-service
# on the old -- because a deploy can fail after updating some workloads and the
# survivors stay Ready throughout. Promoting that serves users a combination
# nobody built and nobody tested, so the release identity is checked as well and
# anything short of CONSISTENT blocks.
require_consistent_release() {
  local slot="$1" observation state
  observation="$(observe_slot_release "$slot")" ||
    prod_fail "cannot read the release identity of slot $slot"
  state="$(release_observation_state "$observation")"
  case "$state" in
    CONSISTENT\ *)
      printf '%s' "${state#CONSISTENT }"
      return 0
      ;;
    NOT_DEPLOYED)
      prod_fail "slot $slot is not deployed; there is no release to promote"
      ;;
    ROLLING_OUT)
      echo "slot $slot has not finished rolling out:" >&2
      print_release_observation "$observation" '  ' >&2
      prod_fail "slot $slot is still rolling out; its Ready pods are not all on the release it declares"
      ;;
  esac
  echo "slot $slot does not carry one release:" >&2
  print_release_observation "$observation" '  ' >&2
  prod_fail "slot $slot is $state; deploy the release again before promoting it"
}

# Binds what a slot is actually running to the release the caller asked for.
#
# slot_release_state answers what the slot carries. That is a statement about
# the slot alone: a concurrent redeploy of the same slot produces a state that
# is equally CONSISTENT and equally Ready, and nothing in "consistent" tells the
# two releases apart. Comparing the observed identity to a named one is what
# turns "this slot agrees with itself" into "this slot is running the release
# this run built".
#
# The identity is the commit and the sealed build together, so a rebuild of the
# same commit fails here as surely as a different commit does.
#
# Every state that is not exactly the expected release stops the caller, the
# non-CONSISTENT ones included: NOT_DEPLOYED, ROLLING_OUT and MIXED are answers
# about a slot that cannot be reported as carrying any release at all, and a
# cluster that cannot be read produces one of them rather than a match.
#
# Named for the slot it reads. cutover.sh carries its own, older
# require_release_identity, which answers a different question -- does the
# sealed manifest being promoted match the id the slot reports -- and takes one
# argument rather than two. That script sources this file and then defines its
# own, so a shared name would leave which of the two ran depending on the order
# of a `source` line, with two incompatible signatures under one global symbol.
require_slot_release_identity() {
  local slot="$1" expected="$2" state
  state="$(slot_release_state "$slot")" ||
    prod_fail "cannot read the release identity of slot $slot"
  [[ "$state" == "CONSISTENT $expected" ]] ||
    prod_fail "slot $slot carries '$state', expected 'CONSISTENT $expected'"
  printf '%s' "$expected"
}

# The evidence a smoke run produces and a cutover checks: the slot AND the exact
# release that was validated on it.
#
# The slot name alone is not evidence. Smoke green on release A, redeploy green
# as release B, and a confirmation naming only "green" still satisfies the gate
# -- promoting a release nobody smoked. Binding the two means a candidate that
# changed after validation no longer matches.
smoke_evidence_for() {
  local slot="$1" release
  release="$(slot_release "$slot")" || return 1
  printf '%s:%s' "$slot" "$release"
}

# The release identity recorded beside the digests, refused unless it is one.
read_release_id() {
  local artifacts_dir="$1" release_id
  local file="$artifacts_dir/$NCHAT_PROD_RELEASE_ID_FILE"
  # Checked before it is read: `$(<missing)` under `set -e` ends the caller with
  # a shell diagnostic instead of the refusal the caller wants to report.
  [[ -f "$file" && ! -L "$file" ]] || return 1
  release_id="$(<"$file")"
  [[ "$release_id" =~ ^[a-f0-9]{64}$ ]] || return 1
  printf '%s' "$release_id"
}

# ── manual presence capability (issue #798) ─────────────────────────────────

# A jsonpath to one annotation, its dots escaped as kubectl requires.
annotation_jsonpath() {
  local prefix="$1" annotation="$2"
  printf '{%s.annotations[%s]}' "$prefix" "'${annotation//./\\.}'"
}

# What a Deployment's pod template claims, and how many replicas it asks for:
# empty when the Deployment does not exist, a failure when it cannot be read.
deployment_template_annotation() {
  kubectl get deployment "$1" -n "$NCHAT_PROD_NAMESPACE" --ignore-not-found \
    -o "jsonpath=$(annotation_jsonpath .spec.template.metadata "$2")"
}

deployment_presence_capability() {
  deployment_template_annotation "$1" "$NCHAT_PROD_PRESENCE_CAPABILITY_ANNOTATION"
}

deployment_replicas() {
  kubectl get deployment "$1" -n "$NCHAT_PROD_NAMESPACE" --ignore-not-found -o 'jsonpath={.spec.replicas}'
}

# Every pod of a workload in a slot that can still serve — Ready or not: one
# starting or draining can hold a WebSocket or claim an outbox row — and does
# not carry the annotation value. A listing that fails is a failure, never "none".
pods_lacking_annotation() {
  local component="$1" slot="$2" key="$3" value="$4" pods
  command -v jq >/dev/null || prod_fail "jq is required"
  pods="$(kubectl get pods -n "$NCHAT_PROD_NAMESPACE" \
    -l "app.kubernetes.io/component=$component,$NCHAT_PROD_SLOT_LABEL=$slot" -o json)" || return 1
  jq -r --arg key "$key" --arg value "$value" '
    .items[]
    | select((.status.phase // "") != "Succeeded" and (.status.phase // "") != "Failed")
    | select((.metadata.annotations[$key] // "") != $value)
    | .metadata.name' <<<"$pods"
}

pods_lacking_presence_capability() {
  pods_lacking_annotation "$1" "$2" "$NCHAT_PROD_PRESENCE_CAPABILITY_ANNOTATION" "$NCHAT_PROD_PRESENCE_CAPABILITY_VALUE"
}

# One line per way a slot could serve a manual presence reader without the
# capability; nothing when there is none; a failure when it cannot be read.
#
# serving: what runs or is about to — the pods, and the template of a
# Deployment that asks for replicas. A slot drained to zero is not serving.
# promotable: everything a promotion would put in front of users — the
# template counts whatever its replica count.
slot_presence_gaps() {
  local slot="$1" mode="$2" service deployment component capability replicas pods
  for service in "${NCHAT_PROD_PRESENCE_READERS[@]}"; do
    deployment="$service-$slot"
    component="$(deployment_component "$deployment")" || return 1
    [[ -n "$component" ]] || continue
    capability="$(deployment_presence_capability "$deployment")" || return 1
    replicas="$(deployment_replicas "$deployment")" || return 1
    if [[ "$capability" != "$NCHAT_PROD_PRESENCE_CAPABILITY_VALUE" && ("$mode" == promotable || "${replicas:-0}" != 0) ]]; then
      echo "deployment $deployment: its pod template does not carry $NCHAT_PROD_PRESENCE_CAPABILITY_ANNOTATION=$NCHAT_PROD_PRESENCE_CAPABILITY_VALUE"
    fi
    pods="$(pods_lacking_presence_capability "$component" "$slot")" || return 1
    sed -n 's/^\(..*\)$/pod \1 ('"$deployment"'): no manual presence capability/p' <<<"$pods"
  done
}

report_presence_gaps() {
  local slot="$1" gaps="$2" line
  echo "slot $slot cannot honour manual presence:" >&2
  while IFS= read -r line; do
    printf '  %s\n' "$line" >&2
  done <<<"$gaps"
}

# The precondition for enabling manual presence, proved rather than printed:
# in neither slot does a reader without the capability run or ask to run.
# Anything that cannot be read fails closed.
require_presence_capable_cluster() {
  local slot gaps found=0
  for slot in "${NCHAT_PROD_SLOTS[@]}"; do
    gaps="$(slot_presence_gaps "$slot" serving)" ||
      prod_fail "could not read the manual presence readers of slot $slot; nothing was changed"
    [[ -n "$gaps" ]] || continue
    found=1
    report_presence_gaps "$slot" "$gaps"
  done
  [[ "$found" -eq 0 ]] ||
    prod_fail "a chat-service or notification-service from before issue #798 is still running; drain the previous slot (make prod-blue-green-drain-old) and let every rollout finish before enabling manual presence. Nothing was changed."
}

# When manual presence was first enabled, or nothing if it never was.
manual_presence_activated() {
  kubectl get configmap "$NCHAT_PROD_CONFIGMAP" -n "$NCHAT_PROD_NAMESPACE" \
    -o "jsonpath=$(annotation_jsonpath .metadata "$NCHAT_PROD_PRESENCE_ACTIVATED_ANNOTATION")"
}

# Records the first activation. Before the gate is opened, so a run that stops
# half-way still leaves the promotions guarded.
mark_manual_presence_activated() {
  local existing
  existing="$(manual_presence_activated)" ||
    prod_fail "could not read $NCHAT_PROD_CONFIGMAP; nothing was changed"
  [[ -z "$existing" ]] || return 0
  kubectl annotate configmap "$NCHAT_PROD_CONFIGMAP" -n "$NCHAT_PROD_NAMESPACE" \
    "$NCHAT_PROD_PRESENCE_ACTIVATED_ANNOTATION=$(date -u +%Y-%m-%dT%H:%M:%SZ)" ||
    prod_fail "could not record the activation on $NCHAT_PROD_CONFIGMAP; nothing was changed"
}

# The promotion guard, for cutover and rollback: once manual presence has been
# enabled, no slot whose readers cannot honour it is put in front of users.
require_presence_capable_target() {
  local target="$1" activated gaps
  activated="$(manual_presence_activated)" ||
    prod_fail "could not read whether manual presence was ever enabled ($NCHAT_PROD_CONFIGMAP); slot $target is not promoted without knowing"
  [[ -n "$activated" ]] || return 0
  gaps="$(slot_presence_gaps "$target" promotable)" ||
    prod_fail "could not read the manual presence readers of slot $target; it is not promoted without knowing"
  [[ -n "$gaps" ]] || return 0
  report_presence_gaps "$target" "$gaps"
  prod_fail "manual presence has been enabled in production (since $activated) and slot $target runs a build from before issue #798: people who chose Appear offline would be shown online and Do Not Disturb would stop silencing notifications. Promote a release from #798 on. Closing the gate (make prod-manual-presence ARGS=\"--set false\") does not make this safe: states already chosen stay stored until they expire. Runbook, section 16c."
}

# ── unread by message_seq (issue #1221) ─────────────────────────────────────

# chat_capability_gaps <slot> <mode> <annotation> <what a pod without it does>
# One line per way a slot's chat-service could run without the annotation. The
# modes are slot_presence_gaps'.
chat_capability_gaps() {
  local slot="$1" mode="$2" annotation="$3" without="$4" deployment="chat-service-$1" component capability replicas pods
  component="$(deployment_component "$deployment")" || return 1
  [[ -n "$component" ]] || return 0
  capability="$(deployment_template_annotation "$deployment" "$annotation")" || return 1
  replicas="$(deployment_replicas "$deployment")" || return 1
  if [[ "$capability" != v1 && ("$mode" == promotable || "${replicas:-0}" != 0) ]]; then
    echo "deployment $deployment: its pod template does not carry $annotation=v1"
  fi
  pods="$(pods_lacking_annotation "$component" "$slot" "$annotation" v1)" || return 1
  sed -n 's/^\(..*\)$/pod \1 ('"$deployment"'): '"$without"'/p' <<<"$pods"
}

slot_seq_unread_gaps() {
  chat_capability_gaps "$1" "$2" "$NCHAT_PROD_SEQ_UNREAD_CAPABILITY_ANNOTATION" 'does not write the unread frontier'
}

require_seq_unread_capable_cluster() {
  local slot gaps
  for slot in "${NCHAT_PROD_SLOTS[@]}"; do
    gaps="$(slot_seq_unread_gaps "$slot" serving)" ||
      prod_fail "could not read the chat-service of slot $slot; nothing proves which releases write read state"
    [[ -z "$gaps" ]] || {
      echo "$gaps" >&2
      prod_fail "a chat-service from before issue #1221 is still running in slot $slot; drain it (make prod-blue-green-drain-old), then seed and verify again"
    }
  done
}

# When, and with which approval, unread by message_seq was first opened.
seq_unread_activated() {
  kubectl get configmap "$NCHAT_PROD_CONFIGMAP" -n "$NCHAT_PROD_NAMESPACE" \
    -o "jsonpath=$(annotation_jsonpath .metadata "$NCHAT_PROD_SEQ_UNREAD_ACTIVATED_ANNOTATION")"
}

# Before the gate is opened, for the reason of mark_manual_presence_activated.
mark_seq_unread_activated() {
  local existing
  existing="$(seq_unread_activated)" ||
    prod_fail "could not read $NCHAT_PROD_CONFIGMAP; nothing was changed"
  [[ -z "$existing" ]] || return 0
  kubectl annotate configmap "$NCHAT_PROD_CONFIGMAP" -n "$NCHAT_PROD_NAMESPACE" \
    "$NCHAT_PROD_SEQ_UNREAD_ACTIVATED_ANNOTATION=$(date -u +%Y-%m-%dT%H:%M:%SZ) $1" ||
    prod_fail "could not record the activation on $NCHAT_PROD_CONFIGMAP; nothing was changed"
}

# The promotion guard, for cutover and rollback: the rollback floor after the
# first opening is the release that writes the frontier, open or closed.
require_seq_unread_capable_target() {
  local target="$1" activated gaps
  activated="$(seq_unread_activated)" ||
    prod_fail "could not read whether unread by message_seq was ever opened ($NCHAT_PROD_CONFIGMAP); slot $target is not promoted without knowing"
  [[ -n "$activated" ]] || return 0
  gaps="$(slot_seq_unread_gaps "$target" promotable)" ||
    prod_fail "could not read the chat-service of slot $target; it is not promoted without knowing"
  [[ -n "$gaps" ]] || return 0
  echo "$gaps" >&2
  prod_fail "unread by message_seq has been opened in production ($activated) and slot $target runs a build from before issue #1221: it does not write the unread frontier, so a message marked as unread there would stay hidden. Promote a release from #1221 on. Closing the capability does not make this safe. Runbook, section 16h."
}

# ── read exposures (issue #1364, E7) ────────────────────────────────────────

slot_exposure_gaps() {
  chat_capability_gaps "$1" "$2" "$NCHAT_PROD_EXPOSURE_CAPABILITY_ANNOTATION" 'does not know the collection gate'
}

# The promotion guard, for cutover and rollback, while exposures are collected.
# Closing the collection is what lifts it: the database keeps out what an older
# release would still write.
require_exposure_capable_target() {
  local target="$1" enabled gaps
  enabled="$(kubectl get configmap "$NCHAT_PROD_CONFIGMAP" -n "$NCHAT_PROD_NAMESPACE" -o "jsonpath={.data.$NCHAT_PROD_EXPOSURE_KEY}")" ||
    prod_fail "could not read whether read exposures are collected ($NCHAT_PROD_CONFIGMAP); slot $target is not promoted without knowing"
  [[ "$enabled" == true ]] || return 0
  gaps="$(slot_exposure_gaps "$target" promotable)" ||
    prod_fail "could not read the chat-service of slot $target; it is not promoted without knowing"
  [[ -n "$gaps" ]] || return 0
  echo "$gaps" >&2
  prod_fail "read exposures are being collected and slot $target runs a build from before the collection gate (issue #1364, E7). Close the collection first (make prod-message-exposure ARGS=\"--set false\"), which is immediate and erases nothing, and run this again. Runbook, section 16i."
}

# The manual presence readers a rendered release would start without the
# capability, one per line: those missing from it entirely and those whose pod
# template does not carry the annotation. Nothing when every reader carries
# it; a failure when the manifest cannot be read.
#
# kustomize's output is regular enough to read without a YAML library on the
# runner: one document per resource, two-space indentation, the pod template's
# annotations at a fixed depth.
rendered_presence_gaps() {
  local rendered="$1"
  [[ -s "$rendered" ]] || return 1
  python3 - "$rendered" "$NCHAT_PROD_PRESENCE_CAPABILITY_ANNOTATION" "$NCHAT_PROD_PRESENCE_CAPABILITY_VALUE" \
    "${NCHAT_PROD_PRESENCE_READERS[@]}" <<'PY'
import re, sys
path, annotation, value, readers = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
found = {}
for doc in re.split(r"(?m)^---$", open(path, encoding="utf-8").read()):
    if not re.search(r"(?m)^kind: Deployment$", doc):
        continue
    name = re.search(r"(?m)^  name: (\S+)$", doc)
    template = doc.split("\n  template:\n", 1)
    if not name or len(template) != 2:
        continue
    pod_annotations = re.search(r"(?ms)^    metadata:\n(?:^      .*\n)*?^      annotations:\n((?:^        .*\n)*)", template[1])
    carried = pod_annotations and re.search(
        r"(?m)^        " + re.escape(annotation) + r': "?' + re.escape(value) + r'"?$', pod_annotations.group(1))
    for reader in readers:
        if re.fullmatch(re.escape(reader) + r"(-(blue|green))?", name.group(1)):
            found[reader] = bool(carried)
for reader in readers:
    if reader not in found:
        print(f"{reader}: not in the release")
    elif not found[reader]:
        print(f"{reader}: its pod template does not carry {annotation}={value}")
PY
}

# A release checkout the cluster may start, once manual presence was enabled:
# every reader in its production manifests carries the capability. Renders the
# release's own manifests — never the scripts' — and fails closed on anything
# it cannot render or read.
require_release_presence_capability() {
  local release_root="$1" rendered status=0
  command -v kustomize >/dev/null || prod_fail "kustomize is required"
  rendered="$(mktemp "${TMPDIR:-/tmp}/nchat-release-capability.XXXXXX")"
  if ! kustomize build "$release_root/infra/k8s/overlays/k3s-prod/slots/blue" >"$rendered" 2>/dev/null; then
    rm -f "$rendered"
    prod_fail "the release's production manifests do not render; nothing proves what it would start"
  fi
  (require_rendered_presence_capability "$rendered") || status=$?
  rm -f "$rendered"
  return "$status"
}

# The same, for a manifest already rendered (deploy.sh's candidate), and only
# once manual presence was enabled.
require_candidate_presence_capability() {
  local rendered="$1" activated
  activated="$(manual_presence_activated)" ||
    prod_fail "could not read whether manual presence was ever enabled ($NCHAT_PROD_CONFIGMAP); nothing was deployed"
  [[ -n "$activated" ]] || return 0
  require_rendered_presence_capability "$rendered"
}

require_rendered_presence_capability() {
  local rendered="$1" gaps
  gaps="$(rendered_presence_gaps "$rendered")" ||
    prod_fail "the release's production manifests could not be read; nothing proves what it would start"
  [[ -n "$gaps" ]] || return 0
  report_presence_gaps release "$gaps"
  prod_fail "manual presence has been enabled in production and this release cannot honour it: its notification-service would ignore Do Not Disturb on the shared outbox and its chat-service would show people who chose Appear offline, the moment either starts — in any slot, promoted or not. Nothing was deployed. Runbook, section 16c."
}

confirm() {
  local prompt="$1" answer
  [[ "${NCHAT_PROD_ASSUME_YES:-}" != "1" ]] || return 0
  read -r -p "$prompt [type 'yes' to continue]: " answer
  [[ "$answer" == "yes" ]] || prod_fail "aborted by operator"
}

print_context_banner() {
  local mapping="$1"
  echo "kube context : $(kubectl config current-context)"
  echo "namespace    : $NCHAT_PROD_NAMESPACE"
  echo "environment  : production"
  printf '%s\n' "$mapping" | sed 's/^/service      : /'
}

# The image a stable Service's workload is built from. The two frontends are the
# only ones whose Deployment name and image name differ.
image_for_service() {
  case "$1" in
    nchat-web) printf 'web' ;;
    nchat-admin-web) printf 'admin-web' ;;
    auth-service|chat-service|file-service|document-converter|notification-service|admin-service|search-service|media-service)
      printf '%s' "$1" ;;
    *) return 1 ;;
  esac
}

read_digest() {
  local file="$1" digest
  [[ -f "$file" && ! -L "$file" ]] || prod_fail "missing digest artifact: $file"
  digest="$(<"$file")"
  [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || prod_fail "not an OCI digest: $file"
  printf '%s' "$digest"
}

# Rewrites a slot's Kustomization to the release digests. Production never
# accepts a tag: a tag can be moved after it has been reviewed, a digest cannot,
# so the identity of a release and the bytes that run are the same fact.
set_slot_release_images() {
  local overlay="$1" artifacts="$2" service image digest
  for service in "${NCHAT_PROD_STABLE_SERVICES[@]}"; do
    image="$(image_for_service "$service")" || return 1
    digest="$(read_digest "$artifacts/digest-$image.txt")" || return 1
    (cd "$overlay" && kustomize edit set image \
      "ghcr.io/nicrepository/nchat/$image=ghcr.io/nicrepository/nchat/$image@$digest") || return 1
  done
}

# Copies the manifests into a throwaway tree and installs the operator's
# topology, so the committed placeholders are never the thing that reaches a
# cluster and an edit made during a release cannot outlive it.
prepare_prod_deploy_tree() {
  local root_dir="$1" temporary_root="$2" topology="${3:-}"
  mkdir -p "$temporary_root"
  cp -a "$root_dir/infra/k8s" "$temporary_root/infra-k8s"
  [[ -n "$topology" ]] || return 0
  [[ -f "$topology" && ! -L "$topology" ]] || prod_fail "topology file not found: $topology"
  cp "$topology" "$temporary_root/infra-k8s/overlays/k3s-prod/shared/topology.env"
}

# One Service's selector, rewritten to a slot. The slot has already passed
# is_valid_slot before it gets here, so nothing operator-supplied is ever
# interpolated into a patch document.
patch_service_slot() {
  local service="$1" slot="$2"
  kubectl patch service "$service" -n "$NCHAT_PROD_NAMESPACE" --type=merge \
    -p "{\"spec\":{\"selector\":{\"$NCHAT_PROD_SLOT_LABEL\":\"$slot\"}}}" >/dev/null
}

# Moves every stable Service to one slot and reads each one back.
#
# Kubernetes has no transaction across nine Services, so this is nine sequential
# writes and this function does not pretend otherwise: it verifies after each
# one and stops at the first that does not take, leaving a described partial
# state instead of an assumed complete one. The window is a few hundred
# milliseconds of two slots serving at once, which the release contract already
# requires to be safe — Blue and Green run against one database, one Valkey and
# one object store, and both must speak the same event and API shapes.
# The Services that serve the browser its own code. Everything else in the
# stable list is something that code talks to.
#
# The distinction exists because a slot change is not instantaneous: the
# Services are patched one at a time, and between two patches production is
# genuinely split. Which half is ahead in that window decides whether the split
# is harmless or not — a browser is only ever compatible with a backend of its
# own release or newer, never with an older one. chat-service is the case that
# made this concrete: since issue #744 the realtime event carries the delivery
# decision the client consumes, and a new bundle talking to a chat-service that
# predates it would have to guess.
NCHAT_PROD_FRONTEND_SERVICES=(
  nchat-web
  nchat-admin-web
)

is_frontend_service() {
  local candidate="$1" service
  for service in "${NCHAT_PROD_FRONTEND_SERVICES[@]}"; do
    [[ "$candidate" == "$service" ]] && return 0
  done
  return 1
}

# Prints the stable Services of one half, in declaration order.
print_services_of_kind() {
  local want="$1" service kind
  for service in "${NCHAT_PROD_STABLE_SERVICES[@]}"; do
    if is_frontend_service "$service"; then kind=frontend; else kind=backend; fi
    if [[ "$kind" == "$want" ]]; then printf '%s\n' "$service"; fi
  done
  return 0
}

# The order a slot change moves the Services in.
#
#   backends-first   promoting a newer release: every backend takes the new slot
#                    before the browser is served the new bundle, so a new client
#                    can never reach an older backend
#   frontends-first  going back to an older release: the browser is served the
#                    older bundle first, for the same reason read the other way
#
# Neither is a default anyone should have to infer, so both call sites name the
# one they need.
service_switch_order() {
  case "$1" in
    backends-first)
      print_services_of_kind backend
      print_services_of_kind frontend
      ;;
    frontends-first)
      print_services_of_kind frontend
      print_services_of_kind backend
      ;;
    *) return 1 ;;
  esac
}

switch_services_to_slot() {
  local slot="$1" direction="$2" service moved=0 total="${#NCHAT_PROD_STABLE_SERVICES[@]}" order
  is_valid_slot "$slot" || return 1
  order="$(service_switch_order "$direction")" || {
    echo "unknown switch order: $direction" >&2
    return 1
  }
  while read -r service; do
    if ! patch_service_slot "$service" "$slot"; then
      echo "failed to patch service/$service after $moved of $total" >&2
      return 1
    fi
    if [[ "$(service_slot "$service")" != "$slot" ]]; then
      echo "service/$service did not take slot $slot" >&2
      return 1
    fi
    moved=$((moved + 1))
    echo "  service/$service -> $slot"
  done <<<"$order"
  # A Service missing from the order would leave production split with nothing
  # reporting it, so the count is checked rather than assumed.
  if [[ "$moved" -ne "$total" ]]; then
    echo "switch order covered $moved of $total stable services" >&2
    return 1
  fi
}

# --- capacity preflight -------------------------------------------------
#
# The shell gathers what the cluster reports; candidate-capacity.py does every
# unit conversion and every comparison, so all the arithmetic lives in one place
# that has fixtures behind it.

# One field of the namespace quota's status, or nothing.
#
# The dot in the key is escaped, and that is the whole of it. kubectl's jsonpath
# resolves a bracketed key by re-parsing it as a field path, so
# `status.hard['requests.cpu']` asked for `hard.requests.cpu` -- a nested object
# that does not exist -- and came back empty. Every dimension whose key carries a
# dot (cpu, memory, ephemeral-storage) was therefore reported as unread, and only
# `pods` ever arrived. `\.` is the escape the parser understands, and it is the
# same one kubectl's own documentation uses for keys such as
# `kubernetes\.io/hostname`.
#
# Empty output stays empty output: a quota that does not declare a dimension, a
# namespace with no quota at all and a read that failed are alike here, and
# candidate-capacity.py reports each of them INCONCLUSIVE rather than as zero.
# There is nothing to substitute a default for.
#
# .items[0] is unchanged and deliberate: this namespace is provisioned with one
# ResourceQuota (infra/k8s/nchat-prod), and summing or intersecting several would
# be a policy decision, not a bug fix. A second quota would be read past, which
# is why the manifest check keeps the single-quota shape honest.
quota_status_field() {
  local section="$1" field="${2//./\\.}"
  kubectl get resourcequota -n "$NCHAT_PROD_NAMESPACE" \
    -o "jsonpath={.items[0].status.$section['$field']}" 2>/dev/null
}

# One "<cpu> <memory> <ephemeral-storage> <pods>" line per node. Positional: a
# resource the node does not report leaves its position empty rather than
# shifting the ones after it.
node_allocatable_lines() {
  local template='{range .items[*]}{.status.allocatable.cpu}{" "}'
  template+='{.status.allocatable.memory}{" "}'
  template+="{.status.allocatable.ephemeral-storage}{' '}"
  template+="{.status.allocatable.pods}{'\n'}{end}"
  kubectl get nodes -o "jsonpath=$template" 2>/dev/null
}

# One "<phase>|<nodeName>" line per Pod in the cluster.
#
# Separate from the per-container request lines because pod slots are counted
# per Pod: charging a two-container Pod for two slots would understate the
# cluster's remaining capacity.
cluster_pod_lines() {
  kubectl get pods --all-namespaces \
    -o "jsonpath={range .items[*]}{.status.phase}|{.spec.nodeName}{'\n'}{end}" 2>/dev/null
}

# Expands one Pod record into the per-container lines the evaluator reads.
#
#   in:  "<phase>|<nodeName>|<requests>;<requests>;"
#   out: "<phase>|<nodeName>|<requests>", once per container.
#
# A record that is not three fields, and a record that lists no container at
# all, is passed through untouched: the first is for candidate-capacity.py to
# refuse, the second is a Pod that reserves nothing. Dropping either here would
# take commitment out of the sum, which is the direction that turns a full
# cluster into a pass.
expand_pod_container_requests() {
  awk -F'|' '{
    if (NF != 3 || $3 == "") { print; next }
    count = split($3, requests, ";")
    for (i = 1; i <= count; i++)
      if (requests[i] != "") print $1 "|" $2 "|" requests[i]
  }'
}

# One "<phase>|<nodeName>|<cpu> <memory> <ephemeral-storage>" line per container
# in the cluster.
#
# The Pod's phase and node are read once, at Pod level, and its containers are
# emitted after them. They used to be read from inside the container loop as
# `{$.status.phase}`, which is not a parent reference: kubectl's jsonpath treats
# `$` as the *current* object, so both resolved against the container, came back
# empty, and every line arrived as "||<requests>" -- refused by the parser as a
# line whose first field is not a Pod phase. jsonpath cannot reach the Pod from
# inside the loop at all, so the loop no longer needs it to.
#
# The containers of a Pod are ';'-terminated on that Pod's line and split back
# out by expand_pod_container_requests. The separator is one this collector
# emits, into a field that holds Kubernetes quantities and nothing else; no
# human-readable output is parsed to recover it.
#
# The shell only collects; candidate-capacity.py decides which of these hold
# capacity, so that policy is covered by fixtures instead of living inside a
# jsonpath nobody can test. Init containers are emitted too: the kubelet
# reserves the larger of (max init request, sum of app requests), so counting
# both can overstate a Pod but never understates it -- the conservative direction
# for a preflight.
#
# Empty output is a failed read, not an empty cluster: there is always at least
# one Pod. It is reported as a failure rather than passed on as a file that
# would read as a cluster with nothing committed on it.
cluster_container_request_lines() {
  local template pods
  template='{range .items[*]}{.status.phase}|{.spec.nodeName}|'
  template+='{range .spec.containers[*]}'
  template+="{.resources.requests.cpu}{' '}{.resources.requests.memory}{' '}"
  template+="{.resources.requests.ephemeral-storage}{';'}{end}"
  template+='{range .spec.initContainers[*]}'
  template+="{.resources.requests.cpu}{' '}{.resources.requests.memory}{' '}"
  template+="{.resources.requests.ephemeral-storage}{';'}{end}{'\n'}{end}"
  pods="$(kubectl get pods --all-namespaces -o "jsonpath=$template" 2>/dev/null)" || return 1
  [[ -n "$pods" ]] || return 1
  printf '%s\n' "$pods" | expand_pod_container_requests
}

# "<deployment>|<replicas>|<cpu>|<memory>|<ephemeral-storage>", one line per
# container of every workload the target slot already runs.
#
# Replicas alone are not enough. The preflight has to compare what a pod costs
# now against what it will cost, or a release that raises its requests reads as
# though only the surge were new: going from 2x100m to 2x1000m needs 1800m more
# in its final state alone, and counting one surge pod at the new price reported
# 1000m. Both container lists are emitted because the candidate side counts both.
#
# Empty output means the slot does not exist, which is the first deploy of it and
# genuinely costs a whole slot.
current_slot_workloads() {
  local slot="$1" template
  is_valid_slot "$slot" || return 1
  template='{range .items[*]}'
  template+="{range .spec.template.spec.containers[*]}{\$.metadata.name}|{\$.spec.replicas}|"
  template+="{.resources.requests.cpu}|{.resources.requests.memory}|"
  template+="{.resources.requests.ephemeral-storage}{'\n'}{end}"
  template+="{range .spec.template.spec.initContainers[*]}{\$.metadata.name}|{\$.spec.replicas}|"
  template+="{.resources.requests.cpu}|{.resources.requests.memory}|"
  template+="{.resources.requests.ephemeral-storage}{'\n'}{end}{end}"
  kubectl get deployments -n "$NCHAT_PROD_NAMESPACE" \
    -l "$NCHAT_PROD_SLOT_LABEL=$slot" -o "jsonpath=$template" 2>/dev/null
}

# --- time and duration, shared by the evidence and lifecycle contracts ------

# One RFC3339 UTC instant as seconds since the epoch, or failure.
#
# The format is pinned rather than handed to `date` as-is: `date -d` accepts
# "yesterday", "now" and a bare integer, and every one of those would make a
# record that carries no real instant look like one that does.
instant_to_epoch() {
  local stamp="$1"
  [[ "$stamp" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || return 1
  date -u -d "$stamp" +%s 2>/dev/null
}

# A duration setting, refused unless it is a plain non-negative decimal.
#
# It reaches an arithmetic context, and bash resolves a bare word there as a
# variable name: a value of `oops` ended the run with "oops: unbound variable",
# and "1+1" would have been evaluated as an expression. A misconfigured limit is
# an ordinary operator mistake and has to be reported as one.
#
# 10# forces base ten, so 000900 is nine hundred seconds rather than an octal
# reading of the same digits.
#
# The digit cap is the second half of the same problem. "Decimal" was not enough:
# bash arithmetic is signed 64-bit and wraps silently, so 9999999999999999999
# became -8446744073709551617 and 18446744073709551616 became 0 -- a limit of
# zero, which quietly refuses everything, and a negative one, which quietly
# accepts everything for the wrong reason. Eighteen digits keeps every accepted
# value comfortably inside the range, and is checked as text precisely because
# measuring it with arithmetic would be the bug itself.
bounded_seconds() {
  local name="$1" value="$2"
  [[ "$value" =~ ^[0-9]{1,18}$ ]] ||
    { echo "invalid $name: expected a non-negative decimal integer of at most 18 digits, got '$value'" >&2; return 1; }
  printf '%s' "$((10#$value))"
}

# --- cluster-wide capacity evidence -------------------------------------
#
# The three collectors above read Nodes and Pods across every namespace. The
# production deploy identity holds a namespaced Role and nothing cluster-scoped,
# so it cannot run them at all -- and a namespace-only capacity picture would be
# worse than none: the node these workloads share sits at 94% of its CPU
# requests, most of it belonging to other namespaces, so a view of nchat-prod
# alone reports room that does not exist.
#
# So collection and evaluation are separated. A trusted read-only context runs
# capacity-evidence.sh, which writes the same three files plus a metadata
# record; the deployer reads that evidence and consults the API only for what it
# is already allowed to see. Evaluation stays where it was, in
# candidate-capacity.py, against byte-identical input in both modes.
#
# Trust boundary. The checksums here detect a truncated or accidentally edited
# file. They are NOT authenticity: anything that can write the evidence
# directory can write a matching sha256sums.txt. Evidence is trusted because of
# where it came from -- an operator-run collection, or later a controlled CI
# artifact -- not because of anything in it. Freshness, schema and the namespace
# binding narrow the window in which stale or foreign evidence is accepted; they
# do not make an untrusted directory safe to point this at.
NCHAT_PROD_CAPACITY_EVIDENCE_SCHEMA='nchat-prod-capacity-evidence/v1'
NCHAT_PROD_CAPACITY_EVIDENCE_FILES=(node-allocatable.txt cluster-requests.txt cluster-pods.txt)
# Fifteen minutes. Long enough to collect, review and deploy by hand; short
# enough that a snapshot cannot outlive the cluster state it describes by a
# working day. The rollout remains the second barrier for anything that moved
# inside the window.
# "-900", not ":-900": the default applies when the variable is unset, and an
# explicitly empty setting stays empty so that capacity_evidence_max_age refuses
# it rather than quietly substituting the default for a misconfiguration.
NCHAT_PROD_CAPACITY_EVIDENCE_MAX_AGE_SECONDS="${NCHAT_PROD_CAPACITY_EVIDENCE_MAX_AGE_SECONDS-900}"

# Writes the three cluster-wide inputs into a directory, reporting whether every
# one of them was actually produced.
#
# The status matters to the collector and not to the live path: live mode hands
# whatever it got to candidate-capacity.py, which reports a dimension it could
# not read as INCONCLUSIVE and blocks. The collector must never turn a failed
# read into a file, so it checks this return value and refuses to publish.
collect_cluster_capacity_files() {
  local dir="$1" status=0
  node_allocatable_lines >"$dir/node-allocatable.txt" || status=1
  cluster_container_request_lines >"$dir/cluster-requests.txt" || status=1
  cluster_pod_lines >"$dir/cluster-pods.txt" || status=1
  return "$status"
}

# The value of one `key=value` line of an evidence metadata record.
capacity_evidence_field() {
  sed -n "s/^$2=//p" "$1" | head -1
}

# Every collected file must exist and carry something.
#
# An empty file is a failed collection, not an empty cluster: there is always at
# least one node and at least one Pod. Accepting one would hand the evaluator
# "no allocatable capacity" or "nothing committed" as though the cluster had
# said so.
capacity_evidence_files_present() {
  local dir="$1" name
  for name in "${NCHAT_PROD_CAPACITY_EVIDENCE_FILES[@]}"; do
    [[ -s "$dir/$name" ]] ||
      { echo "capacity evidence file is missing or empty: $name" >&2; return 1; }
  done
}

# The freshness limit, validated by the shared duration rule.
capacity_evidence_max_age() {
  bounded_seconds NCHAT_PROD_CAPACITY_EVIDENCE_MAX_AGE_SECONDS \
    "$NCHAT_PROD_CAPACITY_EVIDENCE_MAX_AGE_SECONDS"
}

capacity_evidence_is_fresh() {
  local stamp="$1" collected now age limit
  limit="$(capacity_evidence_max_age)" || return 1
  collected="$(instant_to_epoch "$stamp")" ||
    { echo "capacity evidence has no usable collected_at timestamp: '$stamp'" >&2; return 1; }
  now="$(date -u +%s)"
  age=$((now - collected))
  # A stamp in the future is refused too, with a minute of clock skew allowed:
  # without that, dating evidence forward would make it permanently fresh.
  ((age >= -60 && age <= limit)) ||
    { echo "capacity evidence is ${age}s old; the limit is ${limit}s" >&2; return 1; }
}

capacity_evidence_metadata_ok() {
  local file="$1" schema namespace
  schema="$(capacity_evidence_field "$file" schema)"
  [[ "$schema" == "$NCHAT_PROD_CAPACITY_EVIDENCE_SCHEMA" ]] ||
    { echo "capacity evidence schema is '$schema', expected $NCHAT_PROD_CAPACITY_EVIDENCE_SCHEMA" >&2; return 1; }
  namespace="$(capacity_evidence_field "$file" namespace)"
  [[ "$namespace" == "$NCHAT_PROD_NAMESPACE" ]] ||
    { echo "capacity evidence was collected for namespace '$namespace', not '$NCHAT_PROD_NAMESPACE'" >&2; return 1; }
  capacity_evidence_is_fresh "$(capacity_evidence_field "$file" collected_at)"
}

# Refuses a symlink rather than following one: the evidence path is an operator
# or CI setting, and a link inside it would let a directory that looks like a
# snapshot read something else entirely.
copy_capacity_evidence_file() {
  local from="$1" to="$2"
  [[ ! -L "$from" ]] ||
    { echo "capacity evidence file is a symlink: $from" >&2; return 1; }
  [[ -f "$from" ]] ||
    { echo "capacity evidence file is missing: $from" >&2; return 1; }
  cp -- "$from" "$to"
}

# Copies the evidence into the deploy's own temporary directory and validates
# the copies. Copy first, on purpose: validating in place and reading afterwards
# leaves a window in which the files can change between the two.
load_capacity_evidence() {
  local source_dir="$1" dest="$2" name
  mkdir -p "$dest"
  for name in "${NCHAT_PROD_CAPACITY_EVIDENCE_FILES[@]}" sha256sums.txt metadata; do
    copy_capacity_evidence_file "$source_dir/$name" "$dest/$name" || return 1
  done
  capacity_evidence_metadata_ok "$dest/metadata" || return 1
  (cd "$dest" && sha256sum --check --status sha256sums.txt) ||
    { echo "capacity evidence does not match its recorded checksums" >&2; return 1; }
  capacity_evidence_files_present "$dest"
}

# Runs the preflight for a rendered candidate manifest.
#
# Exit codes come straight from candidate-capacity.py: 0 sufficient,
# 1 provably insufficient, 2 inconclusive, 3 unusable input. The caller decides
# what to do with 2 — this function does not turn "unknown" into "fine".
#
# Cluster-wide inputs come from the evidence directory when one is named and
# from a live collection otherwise. Unusable evidence stops the operation here,
# rather than becoming an absent file the evaluator would report INCONCLUSIVE --
# which the operator override could then wave through.
#
# The slot's own workloads are read live in both modes. They are namespaced, the
# deployer can read them, and they are the one input that has to describe the
# cluster at this instant rather than as a snapshot found it.
run_capacity_preflight() {
  local manifest="$1" workdir="$2" slot="$3" inputs
  inputs="$workdir"
  if [[ -n "${NCHAT_PROD_CAPACITY_EVIDENCE_DIR:-}" ]]; then
    inputs="$workdir/evidence"
    load_capacity_evidence "$NCHAT_PROD_CAPACITY_EVIDENCE_DIR" "$inputs" ||
      prod_fail "capacity evidence in '$NCHAT_PROD_CAPACITY_EVIDENCE_DIR' is unusable; collect it again with capacity-evidence.sh"
  else
    collect_cluster_capacity_files "$workdir" || true
  fi
  current_slot_workloads "$slot" >"$workdir/current-slot.txt" || true
  python3 "$NCHAT_PROD_LIB_DIR/candidate-capacity.py" \
    --manifest "$manifest" \
    --quota-hard-cpu "$(quota_status_field hard requests.cpu)" \
    --quota-used-cpu "$(quota_status_field used requests.cpu)" \
    --quota-hard-memory "$(quota_status_field hard requests.memory)" \
    --quota-used-memory "$(quota_status_field used requests.memory)" \
    --quota-hard-pods "$(quota_status_field hard pods)" \
    --quota-used-pods "$(quota_status_field used pods)" \
    --quota-hard-storage "$(quota_status_field hard requests.ephemeral-storage)" \
    --quota-used-storage "$(quota_status_field used requests.ephemeral-storage)" \
    --node-allocatable-file "$inputs/node-allocatable.txt" \
    --cluster-requests-file "$inputs/cluster-requests.txt" \
    --cluster-pods-file "$inputs/cluster-pods.txt" \
    --current-slot-file "$workdir/current-slot.txt"
}

# --- migration coordination ---------------------------------------------
#
# Deploys used to run `kubectl delete job/nchat-migrations` before applying the
# next one. With two operators that deletes a migration that is still running:
# the pod dies, its PostgreSQL connection drops, the advisory lock it held is
# released by the server — but the schema_migrations row it had marked in
# progress stays behind, and the next run refuses to touch a dirty schema. The
# advisory lock protects against concurrent writers; it cannot protect against
# someone killing the writer.
#
# So a Job is never deleted here. It is named after its release, and its status
# decides what happens next.

# A DNS-safe, deterministic name. The full release stays in an annotation on the
# Job, so the truncation is only ever an identifier, never the record.
migration_job_name() {
  local release="$1"
  [[ "$release" =~ ^[a-f0-9]{40}$ ]] || return 1
  printf 'nchat-migrations-%s' "${release:0:12}"
}

# Complete | Failed | Active | Absent
migration_job_status() {
  local name="$1" record succeeded failed
  record="$(kubectl get job "$name" -n "$NCHAT_PROD_NAMESPACE" \
    -o 'jsonpath={.status.succeeded}|{.status.failed}' 2>/dev/null)" || {
    printf 'Absent'
    return 0
  }
  IFS='|' read -r succeeded failed <<<"$record"
  [[ "${succeeded:-0}" -eq 0 ]] || { printf 'Complete'; return 0; }
  [[ "${failed:-0}" -eq 0 ]] || { printf 'Failed'; return 0; }
  printf 'Active'
}

# The name of any migration Job still running for a different release, or "".
#
# One migration at a time across the whole namespace: Blue and Green share the
# schema, so two releases migrating at once is the situation the expand/contract
# rule assumes never happens.
other_active_migration_job() {
  local ours="$1" name
  while IFS= read -r name; do
    [[ -n "$name" && "$name" != "$ours" ]] || continue
    [[ "$(migration_job_status "$name")" == Active ]] || continue
    printf '%s' "$name"
    return 0
  done < <(kubectl get jobs -n "$NCHAT_PROD_NAMESPACE" \
    -l app.kubernetes.io/component=migrations \
    -o 'jsonpath={range .items[*]}{.metadata.name}{"\n"}{end}' 2>/dev/null)
  printf ''
}

wait_for_migration_job() {
  local name="$1"
  if kubectl wait "job/$name" -n "$NCHAT_PROD_NAMESPACE" \
    --for=condition=complete --timeout=600s; then
    return 0
  fi
  kubectl logs "job/$name" -n "$NCHAT_PROD_NAMESPACE" --all-containers --tail=200 || true
  prod_fail "migration $name did not complete; the release is blocked"
}

# Whether an existing Job already answers the question. Returns 0 when nothing
# further is needed, 1 when the caller must create the Job.
migration_already_settled() {
  local name="$1" release="$2" status
  status="$(migration_job_status "$name")"
  [[ "$status" != Complete ]] || {
    echo "migrations for release $release already completed ($name); not re-running."
    return 0
  }
  [[ "$status" != Failed ]] || report_failed_migration "$name" "$release"
  [[ "$status" != Active ]] || {
    echo "migration $name is already running for this release; waiting for it."
    wait_for_migration_job "$name"
    return 0
  }
  return 1
}

report_failed_migration() {
  local name="$1" release="$2"
  echo "The migration for release $release failed and has been kept for diagnosis." >&2
  echo "  kubectl logs job/$name -n $NCHAT_PROD_NAMESPACE --all-containers" >&2
  prod_fail "migration $name is in Failed state; investigate before deploying again"
}

# Applies the migration for a release exactly once, and never disturbs one that
# is already running.
ensure_migrations_applied() {
  local manifest="$1" release="$2" name other
  name="$(migration_job_name "$release")" ||
    prod_fail "release must be a 40-character commit SHA to name its migration Job"
  ! migration_already_settled "$name" "$release" || return 0
  other="$(other_active_migration_job "$name")"
  [[ -z "$other" ]] ||
    prod_fail "migration $other is in progress for another release; wait for it to finish"
  kubectl apply -f "$manifest"
  wait_for_migration_job "$name"
}

# Gives the rendered migration Job its per-release identity: a deterministic
# name, and the full release recorded as an annotation so the truncation in the
# name is never the only record of what ran.
name_migration_job_for_release() {
  local overlay="$1" release="$2" name
  name="$(migration_job_name "$release")" || return 1
  (
    cd "$overlay" || exit 1
    # "--" because the suffix begins with a hyphen and would otherwise be read
    # as a flag.
    kustomize edit set namesuffix -- "${name#nchat-migrations}"
    kustomize edit set annotation "nchat.io/release-sha:$release"
  )
}

# The capacity gate, shared by deploy and bootstrap.
#
# NCHAT_PROD_ALLOW_INCONCLUSIVE_CAPACITY exists because a preflight that cannot
# read the cluster must not silently pass, and must not become an unskippable
# wall either. The default is fail-safe: unknown blocks, and an operator who has
# checked capacity by hand says so explicitly.
check_capacity() {
  local manifest="$1" workdir="$2" slot="$3" status=0
  echo "capacity preflight:"
  run_capacity_preflight "$manifest" "$workdir" "$slot" || status=$?
  case "$status" in
    0) return 0 ;;
    2) allow_inconclusive_capacity ;;
    1) prod_fail "the cluster cannot hold slot $slot at production capacity" ;;
    # Unusable input, from the candidate manifest or from a cluster-wide file
    # that does not follow the collector's contract. It is a separate case from
    # inconclusive on purpose: NCHAT_PROD_ALLOW_INCONCLUSIVE_CAPACITY reaches 2
    # and never this, because "the input is broken" is not something anyone can
    # verify by hand and acknowledge.
    *) prod_fail "capacity preflight refused its input; see the error above" ;;
  esac
}

allow_inconclusive_capacity() {
  echo "preflight capacity inconclusive: the cluster did not report every dimension." >&2
  [[ "${NCHAT_PROD_ALLOW_INCONCLUSIVE_CAPACITY:-}" == "1" ]] ||
    prod_fail "refusing to proceed on an unverified capacity picture; verify with 'kubectl describe nodes' and set NCHAT_PROD_ALLOW_INCONCLUSIVE_CAPACITY=1 to proceed"
  echo "Proceeding on the operator's explicit acknowledgement." >&2
}
