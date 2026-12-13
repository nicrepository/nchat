#!/usr/bin/env bash
# Behaviour tests for the single image builder (CICD-05).
#
# Two things have to hold for a production build to mean anything: the workflow
# must be wired so that the commit it is given is the commit it builds, and the
# gate that decides whether that commit may be built must actually refuse the
# commits it claims to refuse. The first half is driven by feeding the contract
# checker copies of the real workflows with one invariant broken; the second by
# running the gate against a throwaway git repository whose history is known.
#
# No network, no Docker, no cluster.
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
BUILDER="$ROOT_DIR/.github/workflows/build-nchat-images.yml"
CALLER="$ROOT_DIR/.github/workflows/images.yml"
PUBLISH="$ROOT_DIR/.github/workflows/publish-clamav-signatures.yml"
VERIFIER="$ROOT_DIR/scripts/testing/verify-published-image.sh"
CHECKER="$ROOT_DIR/scripts/ci/check_build_images_workflow.py"
MAIN_GATE="$ROOT_DIR/scripts/deploy/nchat-prod/require-main-sha.sh"

FAILURES=0
MUTATOR=""

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/nchat-build-images-test.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT

fail() {
  echo "  [FAIL] $*" >&2
  FAILURES=$((FAILURES + 1))
}

pass() {
  echo "  [ok] $*"
}

assert_equals() {
  local name="$1" expected="$2" actual="$3"
  if [[ "$expected" != "$actual" ]]; then
    fail "$name: expected [$expected], got [$actual]"
    return
  fi
  pass "$name"
}

# --- The workflow contract --------------------------------------------------

# Only builds fixtures. The contract itself lives in the checker and is never
# restated here, so a test cannot pass by agreeing with a broken checker.
write_mutator() {
  cat >"$MUTATOR" <<'PYTHON'
"""Break one invariant of the image workflows, on a copy."""

import sys

import yaml

CHECKOUT = "actions/checkout"
UPLOAD = "actions/upload-artifact"
BUILD = "docker/build-push-action"
GATE = "require-main-sha.sh"
GENERATOR = "release-manifest.sh"
MATRIX = "scripts/deploy/nchat-dev/image-matrix.sh"

INPUT_OPS = {
    "optional-sha",
    "numeric-sha",
    "drop-require-main",
    "require-main-by-default",
    "extra-input",
}
OUTPUT_OPS = {"drop-sha-output", "stale-sha-output"}
SHA_OPS = {"unvalidated-sha", "loose-sha", "late-sha-validation"}
# Gates that keep the step, its env and its position, and stop validating.
# Each one contains every token of the contract without applying any of it.
NOOP_SHA_GATES = {
    "echoed-sha-gate": 'echo "^[a-f0-9]{40}$"',
    "echoed-sha-with-variable": 'echo "$RELEASE_SHA ^[a-f0-9]{40}$"',
    "commented-sha-gate": '# [[ "$RELEASE_SHA" =~ ^[a-f0-9]{40}$ ]]\ntrue\n',
    "wrong-variable-sha-gate": '[[ "$OTHER_VAR" =~ ^[a-f0-9]{40}$ ]]',
    # SR-001: a gate whose exit code nothing reads. Each of these contains the
    # real expression, and in each one an invalid SHA still leaves the step
    # green -- unreachable, suppressed, or overtaken by a later command.
    "dead-code-sha-gate": (
        'if false; then\n  [[ "$RELEASE_SHA" =~ ^[a-f0-9]{40}$ ]]\nfi\ntrue\n'
    ),
    "suppressed-sha-gate": '(\n  [[ "$RELEASE_SHA" =~ ^[a-f0-9]{40}$ ]]\n) || true\n',
    "extra-command-sha-gate": '[[ "$RELEASE_SHA" =~ ^[a-f0-9]{40}$ ]]\ntrue\n',
    "inline-suppressed-sha-gate": '[[ "$RELEASE_SHA" =~ ^[a-f0-9]{40}$ ]] || true',
    "conditional-sha-gate": 'false && [[ "$RELEASE_SHA" =~ ^[a-f0-9]{40}$ ]]',
}
WIRING_OPS = {"drop-images-output", "detached-build"}
DISPATCH_OPS = {"caller-builds-elsewhere", "optional-call-sha"}
GATE_OPS = {"gate-other-sha", "shallow-gate-history", "echoed-inventory"}
JOB_OPS = {
    "checkout-head",
    "unpinned-checkout",
    "inventory-may-push",
    "second-matrix",
    "drop-main-gate",
    "always-main-gate",
    "gate-before-checkout",
}
BUILD_OPS = {
    "drop-build-checkout",
    "duplicate-build-checkout",
    "checkout-after-push",
    "drop-checkout-ref",
    "persist-credentials",
    "drop-sbom",
    "drop-provenance",
    "mutable-tag",
    "tag-is-identity",
    "synthesised-digest",
    "ungated-digest",
    "drop-digest-artifact",
    "duplicate-digest-artifact",
}
DAG_OPS = {
    "detached-manifest",
    "drop-manifest",
    "manifest-other-sha",
}
# P0-H (#1244): what the preparer needs from a published image -- one proven
# linux/amd64 build, the revision and protocol labels, a verified digest and a
# Trivy gate -- each removed or weakened on its own.
SUPPLY_OPS = {
    "drop-platform",
    "arm-platform",
    "multi-platform",
    "drop-revision-label",
    "revision-from-ref",
    "drop-protocol-label",
    "unverified-head",
    "drop-published-verification",
    "verify-before-push",
    "verify-other-digest",
    "drop-file-trivy",
    "trivy-every-image-but-file",
    "trivy-ignorefile",
    "trivy-soft",
    "trivy-ignore-unfixed",
    "trivy-after-upload",
}
TRIVY = "aquasecurity/trivy-action"
VERIFY = "scripts/testing/verify-published-image.sh"
PUBLISH_OPS = {
    "publish-any-branch",
    "publish-push-trigger",
    "publish-optional-sha",
    "publish-wide-permissions",
    "publish-id-token",
    "publish-ungated-sha",
    "publish-loose-gate",
    "publish-checkout-branch",
    "publish-persist-credentials",
    "publish-unverified-head",
    "publish-no-provenance",
    "publish-no-sbom",
    "publish-no-platform",
    "publish-arm",
    "publish-mutable-tag",
    "publish-no-protocol",
    "publish-label-drift",
    "publish-login-before-gates",
    "publish-no-smoke",
    "publish-no-candidate-trivy",
    "publish-trivy-ignorefile",
    "publish-soft-trivy",
    "publish-no-file-trivy",
    "publish-no-verification",
    "publish-no-pins",
    "publish-unpinned-action",
    "publish-extra-job",
    "publish-no-candidate",
    "publish-other-context",
}
CALLER_OPS = DAG_OPS | DISPATCH_OPS | {
    "dispatch-without-proof",
    "caller-builds-head",
    "restore-deploy-job",
    "push-trigger",
    "require-main-not-boolean",
    "caller-output-drift",
}


def triggers(workflow):
    """`on:` is YAML 1.1 for True, which is how PyYAML keys it."""
    return workflow[True] if True in workflow else workflow["on"]


def steps_using(steps, action):
    return [s for s in steps if str(s.get("uses", "")).split("@")[0] == action]


def index_gating(steps):
    return next(i for i, s in enumerate(steps) if GATE in str(s.get("run", "")))


def push_step(steps):
    return steps_using(steps, BUILD)[0]


def digest_step(steps):
    return next(s for s in steps if "DIGEST" in (s.get("env") or {}))


def mutate_inputs(workflow, operation):
    if operation not in INPUT_OPS:
        return False
    inputs = triggers(workflow)["workflow_call"]["inputs"]
    if operation == "optional-sha":
        inputs["sha"]["required"] = False
    elif operation == "numeric-sha":
        inputs["sha"]["type"] = "number"
    elif operation == "drop-require-main":
        del inputs["require_main"]
    elif operation == "require-main-by-default":
        inputs["require_main"]["default"] = True
    else:
        inputs["branch"] = {"required": False, "type": "string"}
    return True


def retarget_checkouts(jobs):
    for job in jobs.values():
        for step in steps_using(job["steps"], CHECKOUT):
            step["with"]["ref"] = "${{ github.sha }}"


def mutate_outputs(workflow, operation):
    if operation not in OUTPUT_OPS:
        return False
    if operation == "drop-sha-output":
        del triggers(workflow)["workflow_call"]["outputs"]
    else:
        workflow["jobs"]["inventory"]["outputs"]["sha"] = "${{ github.sha }}"
    return True


def mutate_inventory(workflow, operation):
    if operation not in GATE_OPS:
        return False
    steps = workflow["jobs"]["inventory"]["steps"]
    if operation == "gate-other-sha":
        steps[index_gating(steps)]["env"]["RELEASE_SHA"] = "${{ github.sha }}"
    elif operation == "shallow-gate-history":
        steps_using(steps, CHECKOUT)[0]["with"]["fetch-depth"] = 1
    else:
        next(s for s in steps if MATRIX in str(s.get("run", "")))["run"] = f"echo {MATRIX}"
    return True


def index_validating(steps):
    return next(i for i, s in enumerate(steps) if "a-f0-9" in str(s.get("run", "")))


def mutate_sha_validation(workflow, operation):
    if operation not in SHA_OPS:
        return False
    steps = workflow["jobs"]["inventory"]["steps"]
    index = index_validating(steps)
    if operation == "unvalidated-sha":
        steps.pop(index)
    elif operation == "loose-sha":
        steps[index]["run"] = '[[ "$RELEASE_SHA" =~ ^[a-f0-9]{7,40}$ ]]'
    else:
        steps.insert(index + 2, steps.pop(index))
    return True


def mutate_noop_sha_gate(workflow, operation):
    """Replace only the command of the real gate, proving it was the target."""
    if operation not in NOOP_SHA_GATES:
        return False
    steps = workflow["jobs"]["inventory"]["steps"]
    steps[index_validating(steps)]["run"] = NOOP_SHA_GATES[operation]
    return True


def mutate_wiring(workflow, operation):
    if operation not in WIRING_OPS:
        return False
    jobs = workflow["jobs"]
    if operation == "drop-images-output":
        del jobs["inventory"]["outputs"]["images"]
    else:
        del jobs["build"]["needs"]
    return True


def mutate_dispatch(workflow, operation):
    if operation not in DISPATCH_OPS:
        return False
    if operation == "caller-builds-elsewhere":
        workflow["jobs"]["build"]["uses"] = "./.github/workflows/deploy-nchat-dev.yml"
    else:
        triggers(workflow)["workflow_call"]["inputs"]["sha"]["required"] = False
    return True


def mutate_jobs(workflow, operation):
    if operation not in JOB_OPS:
        return False
    jobs = workflow["jobs"]
    inventory = jobs["inventory"]["steps"]
    if operation == "checkout-head":
        retarget_checkouts(jobs)
    elif operation == "unpinned-checkout":
        steps_using(jobs["build"]["steps"], CHECKOUT)[0]["uses"] = "actions/checkout@v4"
    elif operation == "inventory-may-push":
        jobs["inventory"]["permissions"]["packages"] = "write"
    elif operation == "second-matrix":
        jobs["build"]["strategy"]["matrix"]["image"] = ["web", "admin-web", "migrations"]
    elif operation == "drop-main-gate":
        inventory.pop(index_gating(inventory))
    elif operation == "always-main-gate":
        inventory[index_gating(inventory)]["if"] = "true"
    else:
        inventory.insert(0, inventory.pop(index_gating(inventory)))
    return True


CHECKOUT_OPS = {
    "drop-build-checkout",
    "duplicate-build-checkout",
    "checkout-after-push",
    "drop-checkout-ref",
    "persist-credentials",
}


def mutate_checkout(steps, operation):
    checkout = steps_using(steps, CHECKOUT)[0]
    if operation == "drop-build-checkout":
        steps.remove(checkout)
    elif operation == "duplicate-build-checkout":
        steps.insert(0, dict(checkout))
    elif operation == "checkout-after-push":
        steps.remove(checkout)
        steps.insert(steps.index(push_step(steps)) + 1, checkout)
    elif operation == "drop-checkout-ref":
        del checkout["with"]["ref"]
    else:
        checkout["with"]["persist-credentials"] = True
    return True


def mutate_build(workflow, operation):
    if operation not in BUILD_OPS:
        return False
    steps = workflow["jobs"]["build"]["steps"]
    tag = "ghcr.io/nicrepository/nchat/${{ matrix.image }}"
    if operation in CHECKOUT_OPS:
        return mutate_checkout(steps, operation)
    if operation == "drop-sbom":
        push_step(steps)["with"]["sbom"] = False
    elif operation == "drop-provenance":
        del push_step(steps)["with"]["provenance"]
    elif operation == "mutable-tag":
        push_step(steps)["with"]["tags"] = f"{tag}:latest"
    elif operation == "tag-is-identity":
        push_step(steps)["with"]["tags"] = tag + ":${{ github.ref_name }}"
    elif operation == "synthesised-digest":
        digest_step(steps)["env"]["DIGEST"] = "sha256:${{ inputs.sha }}"
    elif operation == "ungated-digest":
        digest_step(steps)["run"] = 'printf "%s" "$DIGEST" >"digest-$IMAGE.txt"'
    elif operation == "drop-digest-artifact":
        steps.remove(steps_using(steps, UPLOAD)[0])
    else:
        steps.append(dict(steps_using(steps, UPLOAD)[0]))
    return True


def mutate_release_dag(jobs, operation):
    if operation == "detached-manifest":
        del jobs["release-manifest"]["needs"]
    elif operation == "drop-manifest":
        del jobs["release-manifest"]
    else:
        manifest_generation(jobs)["env"]["NCHAT_RELEASE_SOURCE_SHA"] = "${{ github.sha }}"
    return True


def manifest_generation(jobs):
    steps = jobs["release-manifest"]["steps"]
    return next(s for s in steps if GENERATOR in str(s.get("run", "")))


def mutate_caller(workflow, operation):
    if operation not in CALLER_OPS:
        return False
    jobs = workflow["jobs"]
    if operation in DAG_OPS:
        return mutate_release_dag(jobs, operation)
    if operation == "dispatch-without-proof":
        jobs["build"]["with"]["require_main"] = False
    elif operation == "caller-builds-head":
        jobs["build"]["with"]["sha"] = "${{ github.sha }}"
    elif operation == "restore-deploy-job":
        jobs["deploy"] = {
            "needs": "build",
            "uses": "./.github/workflows/deploy-nchat-dev.yml",
            "with": {"sha": "${{ inputs.sha }}"},
        }
    elif operation == "push-trigger":
        triggers(workflow)["push"] = {"branches": ["develop"]}
    elif operation == "require-main-not-boolean":
        triggers(workflow)["workflow_call"]["inputs"]["require_main"]["type"] = "string"
    else:
        call_outputs(workflow)["sha"]["value"] = "${{ inputs.sha }}"
    return True


def call_outputs(workflow):
    return triggers(workflow)["workflow_call"]["outputs"]


def step_running(steps, needle):
    return next(s for s in steps if needle in str(s.get("run", "")))


def step_with_id(steps, step_id):
    return next(s for s in steps if s.get("id") == step_id)


def drop_line(text, needle):
    return "".join(line for line in str(text).splitlines(True) if needle not in line)


def move_after(steps, step, anchor):
    steps.remove(step)
    steps.insert(steps.index(anchor) + 1, step)


def edit_labels(step, transform):
    step["with"]["labels"] = transform(step["with"]["labels"])


SUPPLY_EDITS = {
    "drop-platform": lambda s: push_step(s)["with"].pop("platforms"),
    "arm-platform": lambda s: push_step(s)["with"].update(platforms="linux/arm64"),
    "multi-platform": lambda s: push_step(s)["with"].update(platforms="linux/amd64,linux/arm64"),
    "drop-revision-label": lambda s: edit_labels(push_step(s), lambda t: drop_line(t, "image.revision")),
    "revision-from-ref": lambda s: edit_labels(
        push_step(s), lambda t: t.replace("${{ inputs.sha }}", "${{ github.sha }}")),
    "drop-protocol-label": lambda s: edit_labels(push_step(s), lambda t: drop_line(t, "guardian.protocol")),
    "unverified-head": lambda s: step_with_id(s, "build").update(
        run=drop_line(step_with_id(s, "build")["run"], "rev-parse HEAD")),
    "drop-published-verification": lambda s: s.remove(step_running(s, VERIFY)),
    "verify-before-push": lambda s: s.insert(s.index(push_step(s)), s.pop(s.index(step_running(s, VERIFY)))),
    "verify-other-digest": lambda s: step_running(s, VERIFY)["env"].update(PUSHED_DIGEST="${{ inputs.sha }}"),
    "drop-file-trivy": lambda s: s.remove(steps_using(s, TRIVY)[0]),
    "trivy-every-image-but-file": lambda s: steps_using(s, TRIVY)[0].update(
        {"if": "${{ matrix.image != 'file-service' }}"}),
    "trivy-ignorefile": lambda s: steps_using(s, TRIVY)[0]["with"].update(trivyignores=".trivyignore.yaml"),
    "trivy-soft": lambda s: steps_using(s, TRIVY)[0]["with"].update({"exit-code": 0}),
    "trivy-ignore-unfixed": lambda s: steps_using(s, TRIVY)[0]["with"].update({"ignore-unfixed": True}),
    "trivy-after-upload": lambda s: move_after(s, steps_using(s, TRIVY)[0], steps_using(s, UPLOAD)[0]),
}


def mutate_supply(workflow, operation):
    if operation not in SUPPLY_OPS:
        return False
    SUPPLY_EDITS[operation](workflow["jobs"]["build"]["steps"])
    return True


def publish_push(steps):
    return step_with_id(steps, "push")


def publish_candidate(steps):
    return next(s for s in steps_using(steps, BUILD) if s.get("id") != "push")


def publish_gate(steps):
    return step_running(steps, "EXPECTED_SHA")


def publish_trivy(steps, ref_fragment):
    return next(s for s in steps_using(steps, TRIVY) if ref_fragment in s["with"]["scan-ref"])


def remove_running(steps, needle):
    for step in [s for s in steps if needle in str(s.get("run", ""))]:
        steps.remove(step)


LOGIN = "docker/login-action"
PUBLISH_EDITS = {
    "publish-ungated-sha": lambda s: s.remove(publish_gate(s)),
    "publish-loose-gate": lambda s: publish_gate(s).update(run='[[ "$EXPECTED_SHA" =~ ^[a-f0-9]{40}$ ]]'),
    "publish-checkout-branch": lambda s: steps_using(s, CHECKOUT)[0]["with"].update(ref="develop"),
    "publish-persist-credentials": lambda s: steps_using(s, CHECKOUT)[0]["with"].update(
        {"persist-credentials": True}),
    "publish-unverified-head": lambda s: step_with_id(s, "context").update(
        run=drop_line(step_with_id(s, "context")["run"], "rev-parse HEAD")),
    "publish-no-provenance": lambda s: publish_push(s)["with"].pop("provenance"),
    "publish-no-sbom": lambda s: publish_push(s)["with"].update(sbom=False),
    "publish-no-platform": lambda s: publish_push(s)["with"].pop("platforms"),
    "publish-arm": lambda s: [step["with"].update(platforms="linux/arm64") for step in steps_using(s, BUILD)],
    "publish-mutable-tag": lambda s: publish_push(s)["with"].update(
        tags="ghcr.io/nicrepository/nchat/clamav-signatures:latest"),
    "publish-no-protocol": lambda s: [edit_labels(step, lambda t: drop_line(t, "protocol"))
                                      for step in steps_using(s, BUILD)],
    "publish-label-drift": lambda s: edit_labels(publish_push(s), lambda t: drop_line(t, "image.created")),
    "publish-login-before-gates": lambda s: s.insert(
        s.index(publish_candidate(s)), s.pop(s.index(steps_using(s, LOGIN)[0]))),
    "publish-no-smoke": lambda s: s.remove(step_running(s, "verify-clamav-helper-image.sh")),
    "publish-no-candidate-trivy": lambda s: s.remove(publish_trivy(s, "candidate")),
    "publish-trivy-ignorefile": lambda s: publish_trivy(s, "candidate")["with"].update(
        trivyignores=".trivyignore.yaml"),
    "publish-soft-trivy": lambda s: publish_trivy(s, "steps.file")["with"].update({"exit-code": 0}),
    "publish-no-file-trivy": lambda s: s.remove(publish_trivy(s, "steps.file")),
    "publish-no-verification": lambda s: remove_running(s, VERIFY),
    "publish-no-pins": lambda s: s.remove(steps_using(s, UPLOAD)[0]),
    "publish-no-candidate": lambda s: s.remove(publish_candidate(s)),
    "publish-other-context": lambda s: publish_push(s)["with"].update(context="."),
    "publish-unpinned-action": lambda s: publish_trivy(s, "candidate").update(
        uses="aquasecurity/trivy-action@0.35.0"),
}


def mutate_publish_shape(workflow, operation):
    job = workflow["jobs"]["publish"]
    if operation == "publish-any-branch":
        job["if"] = "github.repository == 'nicrepository/nchat'"
    elif operation == "publish-push-trigger":
        triggers(workflow)["push"] = {"branches": ["develop"]}
    elif operation == "publish-optional-sha":
        triggers(workflow)["workflow_call"]["inputs"]["expected_sha"]["required"] = False
    elif operation == "publish-wide-permissions":
        workflow["permissions"] = {"contents": "read", "packages": "write"}
    elif operation == "publish-id-token":
        job["permissions"]["id-token"] = "write"
    else:
        workflow["jobs"]["scan"] = {"runs-on": "ubuntu-latest", "steps": [{"run": "true"}]}
    return True


def mutate_publish(workflow, operation):
    if operation not in PUBLISH_OPS:
        return False
    if operation in PUBLISH_EDITS:
        PUBLISH_EDITS[operation](workflow["jobs"]["publish"]["steps"])
        return True
    return mutate_publish_shape(workflow, operation)


def main(source, destination, operation):
    workflow = yaml.safe_load(open(source, encoding="utf-8"))
    for mutation in (mutate_inputs, mutate_outputs, mutate_sha_validation,
                     mutate_noop_sha_gate, mutate_wiring, mutate_supply, mutate_publish,
                     mutate_dispatch, mutate_inventory, mutate_jobs, mutate_build, mutate_caller):
        if mutation(workflow, operation):
            break
    else:
        raise SystemExit(f"unknown mutation: {operation}")
    with open(destination, "w", encoding="utf-8") as handle:
        yaml.safe_dump(workflow, handle, sort_keys=False)
    return 0


sys.exit(main(sys.argv[1], sys.argv[2], sys.argv[3]))
PYTHON
}

# A copy of one real workflow with one invariant broken. A mutation that fails
# to apply is a failure of its own: it would otherwise leave no copy behind, and
# a checker refusing a missing file looks exactly like one refusing the mutant.
MUTANT=""

mutate() {
  local workflow="$1" operation="$2"
  MUTANT="$WORK_DIR/$operation.yml"
  rm -f "$MUTANT"
  python3 "$MUTATOR" "$workflow" "$MUTANT" "$operation" && [[ -s "$MUTANT" ]]
}

expect_refused() {
  local name="$1" builder="$2" caller="$3" publish="${4:-$PUBLISH}"
  if python3 "$CHECKER" "$builder" "$caller" "$publish" >/dev/null 2>&1; then
    fail "$name: the contract checker accepted it"
    return
  fi
  pass "$name"
}

expect_builder_refused() {
  local name="$1" operation="$2"
  if ! mutate "$BUILDER" "$operation"; then
    fail "$name: the mutation could not be applied"
    return
  fi
  expect_refused "$name" "$MUTANT" "$CALLER"
}

expect_caller_refused() {
  local name="$1" operation="$2"
  if ! mutate "$CALLER" "$operation"; then
    fail "$name: the mutation could not be applied"
    return
  fi
  expect_refused "$name" "$BUILDER" "$MUTANT"
}

expect_publish_refused() {
  local name="$1" operation="$2"
  if ! mutate "$PUBLISH" "$operation"; then
    fail "$name: the mutation could not be applied"
    return
  fi
  expect_refused "$name" "$BUILDER" "$CALLER" "$MUTANT"
}

test_workflows_satisfy_the_contract() {
  echo "the image workflows as committed"
  if python3 "$CHECKER" "$BUILDER" "$CALLER" "$PUBLISH" >/dev/null; then
    pass "the builder and its caller satisfy the contract"
  else
    fail "the builder and its caller do not satisfy the contract"
  fi
}

test_sha_contract() {
  echo "explicit SHA contract"
  expect_builder_refused "a SHA the caller may omit" optional-sha
  expect_builder_refused "a SHA that is not a string" numeric-sha
  expect_builder_refused "no way to ask for the main proof" drop-require-main
  expect_builder_refused "the main proof demanded of development builds" require-main-by-default
  expect_builder_refused "an extra branch input beside the SHA" extra-input
  expect_builder_refused "checkouts of the caller's HEAD instead of the SHA" checkout-head
}

test_inventory_and_gate() {
  echo "inventory and the main gate"
  expect_builder_refused "an inventory job that may push to the registry" inventory-may-push
  expect_builder_refused "a second, hand-written image matrix" second-matrix
  expect_builder_refused "no reachable-from-main proof at all" drop-main-gate
  expect_builder_refused "the proof demanded of every build" always-main-gate
  expect_builder_refused "the proof taken before the repository exists" gate-before-checkout
  expect_builder_refused "an action pinned by tag" unpinned-checkout
  expect_builder_refused "a proof taken on a commit other than the one built" \
    gate-other-sha
  expect_builder_refused "a proof taken on a history too shallow to walk main" \
    shallow-gate-history
  expect_builder_refused "an inventory step that only echoes the script path" \
    echoed-inventory
  expect_builder_refused "an inventory job that stops publishing the image list" \
    drop-images-output
  expect_builder_refused "a build that no longer waits for the inventory gate" detached-build
}

# The requested commit is the identity of a production release, so it is proved
# to be a commit before the workflow does anything at all with it.
test_sha_is_validated_first() {
  echo "the requested SHA is proved well-formed before it is used"
  expect_builder_refused "a SHA nothing ever validates" unvalidated-sha
  expect_builder_refused "a SHA an abbreviation would satisfy" loose-sha
  expect_builder_refused "a SHA validated only after it has been checked out" \
    late-sha-validation
}

# The code quality review's finding: the checker proved the pattern was present
# in the step, never that the step applied it. Every case below keeps the step,
# its env and its position intact, and changes only whether it validates.
test_sha_gate_must_execute() {
  echo "the SHA gate has to run, not merely mention the pattern"
  expect_builder_refused "a gate that only echoes the pattern" echoed-sha-gate
  expect_builder_refused "a gate that echoes the SHA beside the pattern" \
    echoed-sha-with-variable
  expect_builder_refused "a gate commented out above a bare true" commented-sha-gate
  expect_builder_refused "a gate that validates the wrong variable" \
    wrong-variable-sha-gate
  expect_builder_refused "a gate parked behind an if false" dead-code-sha-gate
  expect_builder_refused "a gate in a subshell whose failure is swallowed" \
    suppressed-sha-gate
  expect_builder_refused "a gate whose verdict a later command replaces" \
    extra-command-sha-gate
  expect_builder_refused "a gate whose failure is swallowed on its own line" \
    inline-suppressed-sha-gate
  expect_builder_refused "a gate reached only if an earlier command succeeds" \
    conditional-sha-gate
}

# The regression a code review found: the checker validated the ref of every
# checkout it found, which said nothing at all when the build job had none.
test_build_checkout_is_mandatory() {
  echo "the build context is a checkout of the requested SHA"
  expect_builder_refused "a build job with no checkout at all" drop-build-checkout
  expect_builder_refused "a second checkout in the build job" duplicate-build-checkout
  expect_builder_refused "a checkout taken after the image is built" checkout-after-push
  expect_builder_refused "a checkout with no ref of its own" drop-checkout-ref
  expect_builder_refused "a checkout that keeps the token in the build context" \
    persist-credentials
}

test_build_and_digest() {
  echo "build identity, attestations and digests"
  expect_builder_refused "SBOM turned off" drop-sbom
  expect_builder_refused "provenance removed" drop-provenance
  expect_builder_refused "a mutable tag as the pushed identity" mutable-tag
  expect_builder_refused "a branch name as the pushed identity" tag-is-identity
  expect_builder_refused "a digest synthesised from the tag" synthesised-digest
  expect_builder_refused "a digest written without being validated" ungated-digest
  expect_builder_refused "no digest artifact" drop-digest-artifact
  expect_builder_refused "a duplicated digest artifact" duplicate-digest-artifact
}

# The manifest is sealed from the build and names the SHA the builder reported
# building, so the identity of a release cannot come from the caller's own ref.
test_release_dag() {
  echo "the release DAG: the manifest is sealed from the build"
  expect_builder_refused "a builder that does not report the SHA it built" drop-sha-output
  expect_builder_refused "a reported SHA that is not the one requested" stale-sha-output
  expect_caller_refused "a manifest that does not wait for the build" detached-manifest
  expect_caller_refused "a release with no manifest at all" drop-manifest
  expect_caller_refused "a manifest sealing a different SHA than the build" \
    manifest-other-sha
}

# Issue #933 made the release build a reusable unit with no trigger of its own.
# Two regressions would undo that, and both are refused by name: a trigger here
# builds in parallel with the CI of the same commit, and a deploy job here
# delivers a commit whose CI / Required verdict nobody read.
test_caller_contract() {
  echo "the release build: reusable, triggerless, and not a delivery decision"
  expect_caller_refused "a build that skips the main proof" dispatch-without-proof
  expect_caller_refused "a build of HEAD instead of the requested SHA" caller-builds-head
  expect_caller_refused "a deploy job back inside the release build" restore-deploy-job
  expect_caller_refused "a push trigger racing the CI of the same commit" push-trigger
  expect_caller_refused "a require_main input that is not a boolean" require-main-not-boolean
  expect_caller_refused "an output naming the requested SHA rather than the built one" \
    caller-output-drift
  expect_caller_refused "a caller that builds outside the single builder" \
    caller-builds-elsewhere
  expect_caller_refused "a call that need not name a SHA" optional-call-sha
}

# P0-H: the preparer refuses an image without the revision and protocol labels,
# without exactly one linux/amd64 build, or under a digest it cannot resolve.
# The builder has to produce exactly that and prove it after the push.
test_published_image_contract() {
  echo "the builder publishes what the Guardian preparer accepts"
  expect_builder_refused "no explicit platform" drop-platform
  expect_builder_refused "an arm64 build" arm-platform
  expect_builder_refused "a second platform beside amd64" multi-platform
  expect_builder_refused "no revision label" drop-revision-label
  expect_builder_refused "a revision label naming the caller's ref" revision-from-ref
  expect_builder_refused "no Guardian protocol label on the file service" drop-protocol-label
  expect_builder_refused "a build context never compared with the SHA" unverified-head
  expect_builder_refused "no verification of the pushed digest" drop-published-verification
  expect_builder_refused "a verification run before anything was pushed" verify-before-push
  expect_builder_refused "a verification of a value other than the pushed digest" \
    verify-other-digest
  expect_builder_refused "no Trivy gate on the file service" drop-file-trivy
  expect_builder_refused "a Trivy gate that skips the file service" trivy-every-image-but-file
  expect_builder_refused "a Trivy gate reading an ignore file" trivy-ignorefile
  expect_builder_refused "a Trivy gate that never fails" trivy-soft
  expect_builder_refused "a Trivy gate that ignores unfixed findings" trivy-ignore-unfixed
  expect_builder_refused "a Trivy gate after the digest was handed on" trivy-after-upload
}

test_guardian_publish_contract() {
  echo "the Guardian helper publication"
  local isolated_status=0
  python3 - "$ROOT_DIR" <<'PYTHON' || isolated_status=$?
import pathlib
import subprocess
import sys
import yaml

root = pathlib.Path(sys.argv[1])
def workflow(name):
    return yaml.safe_load((root / ".github/workflows" / f"{name}.yml").read_text())

ci_job = workflow("ci")["jobs"].get("publish-guardian-images", {})
assert ci_job.get("uses") == "./.github/workflows/publish-clamav-signatures.yml"
assert ci_job.get("if") == ("github.event_name == 'workflow_dispatch' && github.repository == 'nicrepository/nchat' && "
                           "github.ref == 'refs/heads/fix/files-1244-clamav-guardian-rollout' && "
                           "inputs.guardian_publish_sha == github.sha")
assert ci_job.get("with") == {"expected_sha": "${{ inputs.guardian_publish_sha }}"}
release = workflow("publish-clamav-signatures")["jobs"]
assert set(release) == {"build-application-images", "publish"}
assert release["publish"]["needs"] == "build-application-images"
assert release["publish"]["if"] == ci_job["if"].replace("guardian_publish_sha", "expected_sha")
assert release["build-application-images"]["if"] == release["publish"]["if"]
assert release["build-application-images"]["with"] == {
    "sha": "${{ inputs.expected_sha }}", "guardian_only": True,
}
assert release["build-application-images"]["uses"] == "./.github/workflows/build-nchat-images.yml"
matrix = subprocess.check_output(["bash", str(root / "scripts/deploy/nchat-dev/image-matrix.sh")],
                                 env={"GUARDIAN_IMAGES_ONLY": "true", "PATH": "/usr/bin:/bin"}, text=True)
assert matrix == 'images=["file-service","migrations"]\n', matrix
PYTHON
  assert_equals "publish only the reviewed branch and only the required images" 0 "$isolated_status"
  expect_publish_refused "a dispatch from any branch" publish-any-branch
  expect_publish_refused "a push trigger" publish-push-trigger
  expect_publish_refused "an optional expected SHA" publish-optional-sha
  expect_publish_refused "a registry write granted to the whole workflow" publish-wide-permissions
  expect_publish_refused "an OIDC token nothing needs" publish-id-token
  expect_publish_refused "an expected SHA nobody checks" publish-ungated-sha
  expect_publish_refused "a gate that never compares with the dispatched commit" publish-loose-gate
  expect_publish_refused "a checkout of a branch" publish-checkout-branch
  expect_publish_refused "a checkout that keeps the token" publish-persist-credentials
  expect_publish_refused "a build context never compared with the SHA" publish-unverified-head
  expect_publish_refused "no provenance" publish-no-provenance
  expect_publish_refused "no SBOM" publish-no-sbom
  expect_publish_refused "no explicit platform" publish-no-platform
  expect_publish_refused "an arm64 helper" publish-arm
  expect_publish_refused "a mutable tag" publish-mutable-tag
  expect_publish_refused "no Guardian protocol label" publish-no-protocol
  expect_publish_refused "a pushed image labelled unlike the tested one" publish-label-drift
  expect_publish_refused "registry credentials before the gates" publish-login-before-gates
  expect_publish_refused "no smoke of the installer" publish-no-smoke
  expect_publish_refused "no Trivy gate on the candidate" publish-no-candidate-trivy
  expect_publish_refused "a Trivy gate reading an ignore file" publish-trivy-ignorefile
  expect_publish_refused "a Trivy gate that never fails" publish-soft-trivy
  expect_publish_refused "no Trivy gate on the file service pinned beside it" publish-no-file-trivy
  expect_publish_refused "no verification of the pushed digests" publish-no-verification
  expect_publish_refused "no pins artifact for the preparer" publish-no-pins
  expect_publish_refused "an action pinned by tag" publish-unpinned-action
  expect_publish_refused "a second job" publish-extra-job
  expect_publish_refused "a push with no tested candidate before it" publish-no-candidate
  expect_publish_refused "a push of another context than the tested one" publish-other-context
}

# --- The published-image verifier, against a fake registry ------------------

STUB_DIR=""
CHILD="sha256:$(printf '1%.0s' {1..64})"
INDEX="sha256:$(printf '2%.0s' {1..64})"
GOOD_SHA="0123456789abcdef0123456789abcdef01234567"
REFERENCE="ghcr.io/nicrepository/nchat/file-service@$INDEX"

write_fake_docker() {
  mkdir -p "$WORK_DIR/bin"
  cat >"$WORK_DIR/bin/docker" <<'FAKE'
#!/usr/bin/env bash
# Answers the verifier from $STUB_DIR instead of a registry and a daemon.
set -euo pipefail
printf '%s\n' "$*" >>"$STUB_DIR/calls"
if [[ "$1 $2 $3" == "buildx imagetools inspect" ]]; then
  field="${5#'{{json .'}"
  field="${field%'}}'}"
  if [[ "$field" == Image && "$6" != *"@$(cat "$STUB_DIR/child")" ]]; then
    exit 1
  fi
  cat "$STUB_DIR/$field.json"
elif [[ "$1" == pull ]]; then
  [[ "${!#}" == *@sha256:* ]]
elif [[ "$1 $2" == "image inspect" ]]; then
  if [[ "${!#}" == *@sha256:* ]]; then cat "$STUB_DIR/pushed-layers.json"; else cat "$STUB_DIR/tested-layers.json"; fi
else
  exit 99
fi
FAKE
  chmod +x "$WORK_DIR/bin/docker"
  cat >"$WORK_DIR/smoke.sh" <<'SMOKE'
#!/usr/bin/env bash
echo "$*" >>"$STUB_DIR/smoke"
exit "${SMOKE_RC:-0}"
SMOKE
}

# A published image the preparer would accept, in the shape buildx reports.
reset_stub() {
  STUB_DIR="$WORK_DIR/stub"
  rm -rf "$STUB_DIR"
  mkdir -p "$STUB_DIR"
  printf '%s' "$CHILD" >"$STUB_DIR/child"
  jq -n --arg index "$INDEX" --arg child "$CHILD" '{digest: $index, manifests: [
    {digest: $child, platform: {os: "linux", architecture: "amd64"}},
    {digest: "sha256:3333", platform: {os: "unknown", architecture: "unknown"},
     annotations: {"vnd.docker.reference.type": "attestation-manifest", "vnd.docker.reference.digest": $child}}]}' \
    >"$STUB_DIR/Manifest.json"
  jq -n --arg sha "$GOOD_SHA" '{os: "linux", architecture: "amd64", config: {Labels: {
    "org.opencontainers.image.revision": $sha,
    "org.opencontainers.image.source": "https://github.com/nicrepository/nchat",
    "org.opencontainers.image.created": "2026-11-24T18:40:00Z",
    "io.nchat.guardian.protocol": "1"}}}' >"$STUB_DIR/Image.json"
  jq -n '{SLSA: {buildDefinition: {internalParameters: {github_repository: "nicrepository/nchat",
    targetPlatform: "linux/amd64", buildConfig: {}}}}}' >"$STUB_DIR/Provenance.json"
  jq -n '{SPDX: {packages: [{name: "service"}]}}' >"$STUB_DIR/SBOM.json"
  echo '["sha256:aa"]' >"$STUB_DIR/pushed-layers.json"
  echo '["sha256:aa"]' >"$STUB_DIR/tested-layers.json"
}

stub_edit() {
  local file="$STUB_DIR/$1.json"
  jq "$2" "$file" >"$file.new" && mv "$file.new" "$file"
}

run_verifier() {
  PATH="$WORK_DIR/bin:$PATH" STUB_DIR="$STUB_DIR" bash "$VERIFIER" "$@" >/dev/null 2>&1
}

expect_verifier_refuses() {
  local name="$1"
  shift
  if run_verifier "$@"; then
    fail "$name: the verifier accepted it"
    return
  fi
  pass "$name"
}

# One broken property per case, applied to an otherwise acceptable image.
expect_stub_refused() {
  local name="$1" file="$2" filter="$3"
  reset_stub
  stub_edit "$file" "$filter"
  expect_verifier_refuses "$name" "$REFERENCE" "$GOOD_SHA" 1 "$WORK_DIR/smoke.sh" tested:local
}

test_published_image_verifier_accepts() {
  echo "the published-image verifier accepts the image the preparer needs"
  reset_stub
  if run_verifier "$REFERENCE" "$GOOD_SHA" 1 "$WORK_DIR/smoke.sh" tested:local; then
    pass "a labelled linux/amd64 image with provenance and SBOM"
  else
    fail "a labelled linux/amd64 image with provenance and SBOM was refused"
  fi
  assert_equals "the smoke ran against the pulled digest" "$REFERENCE linux/amd64" \
    "$(cat "$STUB_DIR/smoke" 2>/dev/null)"
  assert_equals "the image was pulled by digest for linux/amd64" "1" \
    "$(grep -c "^pull .*--platform linux/amd64 $REFERENCE$" "$STUB_DIR/calls")"
  reset_stub
  stub_edit Image 'del(.config.Labels["io.nchat.guardian.protocol"])'
  if run_verifier "$REFERENCE" "$GOOD_SHA" - - ; then
    pass "an image outside the Guardian protocol with no smoke"
  else
    fail "an image outside the Guardian protocol with no smoke was refused"
  fi
}

test_published_image_verifier_refuses() {
  echo "the published-image verifier refuses what the preparer would"
  expect_stub_refused "an index under another digest" Manifest '.digest = "sha256:4444"'
  expect_stub_refused "a second runnable platform" Manifest \
    '.manifests += [{digest: "sha256:5555", platform: {os: "linux", architecture: "arm64"}}]'
  expect_stub_refused "an arm64 build" Manifest '.manifests[0].platform.architecture = "arm64"'
  expect_stub_refused "no attestation manifest" Manifest 'del(.manifests[1])'
  expect_stub_refused "an image config for another platform" Image '.architecture = "arm64"'
  expect_stub_refused "provenance from another repository" Provenance \
    '.SLSA.buildDefinition.internalParameters.github_repository = "someone/else"'
  expect_stub_refused "provenance in mode=min" Provenance \
    'del(.SLSA.buildDefinition.internalParameters.buildConfig)'
  expect_stub_refused "provenance for another platform" Provenance \
    '.SLSA.buildDefinition.internalParameters.targetPlatform = "linux/arm64"'
  expect_stub_refused "no provenance at all" Provenance 'null'
  expect_stub_refused "no SBOM" SBOM 'null'
  expect_stub_refused "an empty SBOM" SBOM '.SPDX.packages = []'
  expect_stub_refused "no labels at all (every image in GHCR today)" Image '.config.Labels = null'
  expect_stub_refused "another revision" Image \
    '.config.Labels["org.opencontainers.image.revision"] = "ffffffffffffffffffffffffffffffffffffffff"'
  expect_stub_refused "no source label" Image 'del(.config.Labels["org.opencontainers.image.source"])'
  expect_stub_refused "a source label for another repository" Image \
    '.config.Labels["org.opencontainers.image.source"] = "https://github.com/someone/else"'
  expect_stub_refused "a created label that is not UTC RFC 3339" Image \
    '.config.Labels["org.opencontainers.image.created"] = "yesterday"'
  expect_stub_refused "no protocol label where one is required" Image \
    'del(.config.Labels["io.nchat.guardian.protocol"])'
  expect_stub_refused "a pushed filesystem other than the tested one" pushed-layers '. + ["sha256:bb"]'
  reset_stub
  expect_verifier_refuses "a protocol label where none is expected" "$REFERENCE" "$GOOD_SHA" - -
  reset_stub
  SMOKE_RC=1 expect_verifier_refuses "a failing smoke" "$REFERENCE" "$GOOD_SHA" 1 "$WORK_DIR/smoke.sh"
  reset_stub
  expect_verifier_refuses "a tag instead of a digest" \
    "ghcr.io/nicrepository/nchat/file-service:$GOOD_SHA" "$GOOD_SHA" 1 -
  expect_verifier_refuses "an image outside GHCR" "docker.io/library/busybox@$INDEX" "$GOOD_SHA" - -
  expect_verifier_refuses "an abbreviated SHA" "$REFERENCE" "${GOOD_SHA:0:12}" 1 -
  expect_verifier_refuses "a protocol other than 1 or -" "$REFERENCE" "$GOOD_SHA" 2 -
}

# --- The reachable-from-main gate -------------------------------------------

git_quiet() {
  git -C "$REPO_DIR" -c user.email=ci@example.invalid -c user.name=CI "$@" >/dev/null 2>&1
}

commit_on() {
  local branch="$1" message="$2"
  git_quiet checkout -B "$branch"
  echo "$message" >"$REPO_DIR/$message"
  git_quiet add -A
  git_quiet commit -m "$message"
  git -C "$REPO_DIR" rev-parse HEAD
}

# A history where main and a side branch genuinely diverge, so "not reachable"
# is a property of the graph and not of a name.
make_repository() {
  REPO_DIR="$WORK_DIR/repo"
  mkdir -p "$REPO_DIR"
  git_quiet init
  MAIN_FIRST="$(commit_on main first)"
  MAIN_TIP="$(commit_on main second)"
  git_quiet checkout -B side "$MAIN_FIRST"
  SIDE_SHA="$(commit_on side third)"
  git_quiet checkout main
}

run_gate() {
  (
    cd "$REPO_DIR"
    NCHAT_RELEASE_MAIN_REF=refs/heads/main bash "$MAIN_GATE" "$@"
  )
}

expect_gate_accepts() {
  local name="$1" sha="$2"
  if run_gate "$sha" >/dev/null 2>&1; then
    pass "$name"
    return
  fi
  fail "$name: the gate refused a commit main can reach"
}

expect_gate_refuses() {
  local name="$1"
  shift
  if run_gate "$@" >/dev/null 2>&1; then
    fail "$name: the gate accepted it"
    return
  fi
  pass "$name"
}

test_main_gate() {
  echo "reachable-from-main gate"
  make_repository
  expect_gate_accepts "the tip of main" "$MAIN_TIP"
  expect_gate_accepts "an older commit main still reaches" "$MAIN_FIRST"
  expect_gate_refuses "a commit on a branch main never merged" "$SIDE_SHA"
  expect_gate_refuses "a SHA with 39 characters" "${MAIN_TIP:0:39}"
  expect_gate_refuses "an abbreviated SHA" "${MAIN_TIP:0:12}"
  expect_gate_refuses "an uppercase SHA" "${MAIN_TIP^^}"
  expect_gate_refuses "an empty SHA" ""
  expect_gate_refuses "no SHA at all"
  expect_gate_refuses "two SHAs at once" "$MAIN_TIP" "$MAIN_FIRST"
  expect_gate_refuses "a well-formed SHA no object matches" \
    0123456789abcdef0123456789abcdef01234567
}

test_main_gate_reports_the_reference() {
  local output
  echo "the gate names the reference it considered"
  output="$(run_gate "$MAIN_FIRST")"
  assert_equals "the verdict names the tip of main it was taken against" \
    "Release SHA $MAIN_FIRST is reachable from refs/heads/main (tip $MAIN_TIP)." "$output"
  if (cd "$REPO_DIR" && NCHAT_RELEASE_MAIN_REF=refs/heads/absent bash "$MAIN_GATE" "$MAIN_TIP" \
    >/dev/null 2>&1); then
    fail "an unresolvable main reference was accepted"
    return
  fi
  pass "an unresolvable main reference is refused"
}

main() {
  MUTATOR="$WORK_DIR/mutate.py"
  write_mutator
  test_workflows_satisfy_the_contract
  test_sha_contract
  test_inventory_and_gate
  test_sha_is_validated_first
  test_sha_gate_must_execute
  test_build_checkout_is_mandatory
  test_build_and_digest
  test_release_dag
  test_caller_contract
  test_published_image_contract
  test_guardian_publish_contract
  write_fake_docker
  test_published_image_verifier_accepts
  test_published_image_verifier_refuses
  test_main_gate
  test_main_gate_reports_the_reference
  if [[ "$FAILURES" -ne 0 ]]; then
    echo "Image builder workflow tests failed: $FAILURES" >&2
    return 1
  fi
  echo "Image builder workflow tests passed."
}

main "$@"
