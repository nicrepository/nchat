#!/usr/bin/env python3
"""The image builder must be callable only with a commit it can prove.

CICD-05 moved the eleven builds into one reusable workflow so that production
and development cannot drift apart. That only holds if the builder keeps the
properties the release depends on: a full SHA arrives as an explicit input, the
checkouts and the pushed tag all name that same SHA, the matrix comes from the
canonical inventory rather than a second hand-written list, attestations stay
on, each image records the digest its own push returned, and the registry write
lives in the one job that pushes.

The caller is half of the contract too: develop must keep building the commit it
pushed and deploying it exactly as before, and a manual dispatch must ask for
the reachable-from-main proof.

Every value is compared for equality against the parsed YAML, never by
substring, so a lookalike expression is a violation rather than a match.

P0-H (#1244) adds what the Guardian preparer needs from a published image: one
explicit linux/amd64 build, the OCI revision/source/created labels (plus the
Guardian protocol label on the file service), the pushed digest read back and
proved before it is handed on, and a Trivy HIGH/CRITICAL gate with no ignore
file. The manual Guardian helper publication is held to the same contract.

Usage: check_build_images_workflow.py <builder-workflow> <caller-workflow> [<publish-workflow>]
Exit code 0 when the contract holds; 1 with one short reason per violation on
stderr when it does not.
"""

from __future__ import annotations

import pathlib
import re
import sys

import yaml

ROOT = pathlib.Path(__file__).resolve().parents[2]
INVENTORY = ROOT / "scripts" / "deploy" / "nchat-dev" / "images.txt"
PUBLISH_WORKFLOW = ROOT / ".github" / "workflows" / "publish-clamav-signatures.yml"

SHA = "${{ inputs.sha }}"
PINNED = re.compile(r"[^@]+@[a-f0-9]{40}")
CHECKOUT_ACTION = "actions/checkout"
UPLOAD_ACTION = "actions/upload-artifact"
BUILD_ACTION = "docker/build-push-action"

EXPECTED_IMAGES = {
    "admin-service",
    "admin-web",
    "auth-service",
    "chat-service",
    "document-converter",
    "file-service",
    "media-service",
    "migrations",
    "notification-service",
    "search-service",
    "web",
}

# The builder only builds. Sealing the release belongs to the caller, where it
# cannot hold back a deploy whose images already exist.
JOBS = {"inventory", "build"}
JOB_PERMISSIONS = {
    "inventory": {"contents": "read"},
    "build": {"actions": "read", "contents": "read", "packages": "write"},
}
BUILDER_SHA_OUTPUT = "${{ jobs.inventory.outputs.sha }}"
INVENTORY_SHA_OUTPUT = "${{ inputs.sha }}"
MATRIX_IMAGE = "${{ fromJSON(needs.inventory.outputs.images) }}"
IMAGES_OUTPUT = "${{ steps.images.outputs.images }}"
MATRIX_SCRIPT = "scripts/deploy/nchat-dev/image-matrix.sh"
# A commit is 40 lowercase hex characters or it is not a commit. Anything
# looser -- an abbreviation, a ref name -- would let the checkout resolve
# something nobody can name again afterwards.
SHA_FORMAT = "^[a-f0-9]{40}$"
SHA_FORMAT_ENV = {"RELEASE_SHA": SHA}
# The gate as the repository writes it, plus the only two variations bash treats
# identically: the braces and the quotes around the variable are optional. This
# is a contract checker for one controlled workflow, not a shell parser, so the
# accepted set stays this small and this auditable. The regex on the right must
# stay unquoted -- quoting it would make bash compare literal text instead of
# matching, which is the same no-op the pattern exists to refuse.
SHA_GATE = re.compile(
    r'\[\[\s+"?\$\{?RELEASE_SHA\}?"?\s+=~\s+\^\[a-f0-9\]\{40\}\$\s+\]\]'
)
MAIN_GATE_SCRIPT = "scripts/deploy/nchat-prod/require-main-sha.sh"
MAIN_GATE_CONDITION = "${{ inputs.require_main }}"
# The commit the gate proves has to be the commit the build then checks out.
# Anything else -- github.sha, a matrix value, another job's output -- would
# prove one commit and build a different one.
MAIN_GATE_ENV = {"RELEASE_SHA": SHA}
# `git merge-base --is-ancestor` walks history, so a production build fetches
# all of it. Development keeps the shallow clone: full history is only needed
# where the proof is demanded.
GATE_FETCH_DEPTH = "${{ inputs.require_main && '0' || '1' }}"
BUILD_INPUTS = {
    "platforms": "linux/amd64",
    "push": True,
    "provenance": "mode=max",
    "sbom": True,
    "tags": "ghcr.io/nicrepository/nchat/${{ matrix.image }}:" + SHA,
}
DIGEST_SOURCE = "${{ steps.push.outputs.digest }}"
DIGEST_CONTRACT = "sha256:[a-f0-9]{64}"
DIGEST_ARTIFACT = {
    "name": "digest-${{ matrix.image }}",
    "path": "digest-${{ matrix.image }}.txt",
    "retention-days": 7,
}
MUTABLE_TAGS = ("latest", "main", "master", "prod", "stable")

# --- P0-H: what a published image has to prove --------------------------------
TRIVY_ACTION = "aquasecurity/trivy-action"
LOGIN_ACTION = "docker/login-action"
VERIFY_SCRIPT = "scripts/testing/verify-published-image.sh"
SOURCE_LABEL = "org.opencontainers.image.source=${{ github.server_url }}/${{ github.repository }}"
BUILDER_LABELS = [
    "org.opencontainers.image.revision=" + SHA,
    SOURCE_LABEL,
    "org.opencontainers.image.created=${{ steps.build.outputs.created }}",
    "${{ matrix.image == 'file-service' && 'io.nchat.guardian.protocol=1' || '' }}",
]
HEAD_PROOF = '[[ "$(git rev-parse HEAD)" == "$SHA" ]]'
PUSHED_DIGEST = {"PUSHED_DIGEST": DIGEST_SOURCE}
# Exactly these inputs: an ignore file, a skip list or a softer exit code is a
# finding hidden rather than fixed.
TRIVY_INPUTS = {
    "scan-type": "image",
    "scanners": "vuln",
    "severity": "HIGH,CRITICAL",
    "ignore-unfixed": False,
    "exit-code": 1,
}
BUILDER_TRIVY = {
    "if": "${{ matrix.image == 'file-service' }}",
    "scan-ref": "ghcr.io/nicrepository/nchat/file-service@" + DIGEST_SOURCE,
}

EXPECTED = "${{ inputs.expected_sha }}"
PUBLISH_GUARD = (
    "github.event_name == 'workflow_dispatch' && github.repository == 'nicrepository/nchat' && "
    "github.ref == 'refs/heads/fix/files-1244-clamav-guardian-rollout' && inputs.expected_sha == github.sha"
)
PUBLISH_PERMISSIONS = {"actions": "read", "contents": "read", "packages": "write"}
GUARDIAN_MODE = {"type": "boolean", "default": False}
DISPATCH_INPUT = {"required": True, "type": "string"}
PUBLISH_GATE = re.compile(
    r'\[\[\s+"\$EXPECTED_SHA"\s+=~\s+\^\[a-f0-9\]\{40\}\$\s+&&\s+'
    r'"\$EXPECTED_SHA"\s+==\s+"\$SOURCE_SHA"\s+\]\]'
)
PUBLISH_GATE_ENV = {"EXPECTED_SHA": EXPECTED, "SOURCE_SHA": "${{ github.sha }}"}
PUBLISH_LABELS = [
    "org.opencontainers.image.revision=" + EXPECTED,
    SOURCE_LABEL,
    "org.opencontainers.image.created=${{ steps.context.outputs.created }}",
    "io.nchat.guardian.protocol=1",
]
PUBLISH_PUSH = {
    "platforms": "linux/amd64",
    "push": True,
    "provenance": "mode=max",
    "sbom": True,
    "tags": "ghcr.io/nicrepository/nchat/clamav-signatures:guardian-" + EXPECTED,
}
PUBLISH_CANDIDATE = {"platforms": "linux/amd64", "load": True, "push": False}
CANDIDATE_REF = "nchat-guardian-helper:candidate"
FILE_REF = "${{ steps.file.outputs.reference }}"
HELPER_SMOKE = "scripts/testing/verify-clamav-helper-image.sh"
PINS_ARTIFACT = {"name": "guardian-images", "path": "guardian-images.json", "if-no-files-found": "error"}

BUILDER_REFERENCE = "./.github/workflows/build-nchat-images.yml"
# The caller -- images.yml -- became a reusable unit with issue #933. It used
# to be triggered by a push to develop, which meant it built in parallel with
# the CI of the same commit and could deploy one CI then failed. Eligibility
# now belongs to the CD workflows, which call this after `CI / Required` has
# passed, so the caller must carry no trigger of its own at all.
#
# Everything it may contain is written out: two jobs, one `workflow_call`
# trigger, two inputs. A deploy job reappearing here, or a `push:` trigger,
# would restore exactly the race #933 removed, and is refused by name.
CALLER_TRIGGERS = {"workflow_call"}
CALLER_JOBS = {"build", "release-manifest"}
CALLER_FORBIDDEN_JOBS = ("deploy",)
CALLER_CALL_INPUTS = {
    "sha": {"required": True, "type": "string"},
    "require_main": {"required": False, "type": "boolean", "default": False},
}
CALLER_SHA_OUTPUT = "${{ jobs.build.outputs.sha }}"
# Passed straight through. A caller that rewrote either value would be a second
# place deciding what production builds.
CALLER_BUILD_WITH = {
    "sha": "${{ inputs.sha }}",
    "require_main": "${{ inputs.require_main }}",
}
MANIFEST_JOB = "release-manifest"
# The manifest hangs off the build alone.
CONSUMER_NEEDS = {"build"}
MANIFEST_SHA = "${{ needs.build.outputs.sha }}"
MANIFEST_GENERATOR = "scripts/deploy/nchat-prod/release-manifest.sh"


def load(path):
    with open(path, encoding="utf-8") as handle:
        return yaml.safe_load(handle)


def steps_using(steps, action):
    """Steps running exactly `action`, at whatever SHA it is pinned to."""
    return [s for s in steps if str(s.get("uses", "")).split("@")[0] == action]


def invokes(step, script):
    """True when the step actually runs `script`, not merely names it.

    The path has to be the first word of a command line: `echo <script>`,
    `printf '%s' <script>` and a comment all mention the path without ever
    running it, and each one would leave the contract unproven.
    """
    for line in str(step.get("run", "")).splitlines():
        command = line.strip()
        if command.startswith("#"):
            continue
        if command.split()[:1] == [script]:
            return True
    return False


def steps_running(steps, script):
    """Steps that actually invoke `script`."""
    return [s for s in steps if invokes(s, script)]


def compare(label, actual, expected):
    problems = []
    for key, value in expected.items():
        if actual.get(key) != value:
            problems.append(f"{label} {key} must be {value!r}, got {actual.get(key)!r}")
    return problems


def check_call_contract(workflow):
    """The builder takes a full SHA from its caller and nothing implicit."""
    call = (workflow.get(True) or workflow.get("on") or {}).get("workflow_call")
    if not isinstance(call, dict):
        return ["the builder must be a workflow_call workflow"]
    return check_declared_inputs(call.get("inputs") or {})


def check_declared_inputs(inputs):
    problems = []
    sha = inputs.get("sha") or {}
    if sha.get("required") is not True or sha.get("type") != "string":
        problems.append("input sha must be a required string")
    require_main = inputs.get("require_main") or {}
    if require_main.get("type") != "boolean" or require_main.get("default") is not False:
        problems.append("input require_main must be a boolean defaulting to false")
    mode = inputs.get("guardian_only") or {}
    problems += compare("guardian_only", mode, GUARDIAN_MODE)
    unexpected = sorted(set(inputs) - {"sha", "require_main", "guardian_only"})
    if unexpected:
        problems.append(f"the builder must not accept the inputs {unexpected}")
    return problems


def check_sha_output(workflow):
    """The caller can only name the commit this run validated and built."""
    call = (workflow.get(True) or workflow.get("on") or {}).get("workflow_call") or {}
    value = ((call.get("outputs") or {}).get("sha") or {}).get("value")
    problems = []
    if value != BUILDER_SHA_OUTPUT:
        problems.append(f"the builder must output sha as {BUILDER_SHA_OUTPUT!r}")
    return problems + check_inventory_sha_output(workflow)


def check_inventory_sha_output(workflow):
    inventory = (workflow.get("jobs") or {}).get("inventory") or {}
    if (inventory.get("outputs") or {}).get("sha") != INVENTORY_SHA_OUTPUT:
        return [f"inventory must output sha as {INVENTORY_SHA_OUTPUT!r}"]
    return []


def check_jobs(workflow):
    jobs = workflow.get("jobs") or {}
    problems = []
    if set(jobs) != JOBS:
        problems.append(f"the builder must define exactly the jobs {sorted(JOBS)}")
    for name, permissions in JOB_PERMISSIONS.items():
        job = jobs.get(name) or {}
        if job and job.get("permissions") != permissions:
            problems.append(f"{name} must run with exactly {permissions}")
    return problems


def check_pinning(workflow):
    """Every action is pinned by commit, so a moved tag cannot change a build."""
    problems = []
    for name, job in (workflow.get("jobs") or {}).items():
        for step in job.get("steps", []):
            uses = str(step.get("uses", ""))
            if uses and not PINNED.fullmatch(uses):
                problems.append(f"{name} action is not pinned by a full SHA: {uses}")
    return problems


def check_checkout_refs(workflow):
    """Every checkout names the requested SHA, never the caller's default ref."""
    problems = []
    for name, job in (workflow.get("jobs") or {}).items():
        for step in steps_using(job.get("steps", []), CHECKOUT_ACTION):
            ref = step.get("with", {}).get("ref")
            if ref != SHA:
                problems.append(f"{name} checkout must use ref {SHA!r}, got {ref!r}")
    return problems


def check_inventory_job(workflow):
    job = (workflow.get("jobs") or {}).get("inventory") or {}
    steps = job.get("steps", [])
    problems = []
    if (job.get("outputs") or {}).get("images") != IMAGES_OUTPUT:
        problems.append(f"inventory must output images as {IMAGES_OUTPUT!r}")
    matrix = steps_running(steps, MATRIX_SCRIPT)
    if len(matrix) != 1 or matrix[0].get("id") != "images":
        problems.append(f"inventory must run {MATRIX_SCRIPT} in exactly one step with id images")
    elif matrix[0].get("env") != {"GUARDIAN_IMAGES_ONLY": "${{ inputs.guardian_only }}"}:
        problems.append("inventory must pass guardian_only to the canonical image matrix")
    return problems + check_sha_validation(steps) + check_main_gate(steps)


def executable_lines(run):
    """The lines of a `run:` block bash would actually execute.

    Blank lines and whole-line comments are dropped, so a gate that has been
    commented out cannot go on satisfying the contract it no longer enforces.
    """
    for line in str(run).splitlines():
        stripped = line.strip()
        if stripped and not stripped.startswith("#"):
            yield stripped


def gates_sha(step):
    """True when the whole step is the gate: one line, and that line tests it.

    Containing the pattern is not the same as applying it, and neither is
    running it somewhere whose exit code nobody reads. A step that holds only
    this line has nowhere left to put an `if false`, a `|| true`, or a later
    command whose status replaces the gate's, so the step fails exactly when
    the commit is not a full SHA. The canonical workflow already writes it as
    that single line; anything richer is outside the contract.
    """
    lines = list(executable_lines(step.get("run", "")))
    return len(lines) == 1 and SHA_GATE.fullmatch(lines[0]) is not None


def check_sha_validation(steps):
    """The requested commit is proved well-formed before anything uses it.

    First step of the first job, so neither the checkout nor the main gate
    ever sees a value this workflow has not shown to be a full SHA.
    """
    validate = [s for s in steps if gates_sha(s)]
    if len(validate) != 1:
        return [f"inventory must test RELEASE_SHA against {SHA_FORMAT!r} in exactly one step"]
    problems = compare("SHA validation env", validate[0].get("env") or {}, SHA_FORMAT_ENV)
    if steps.index(validate[0]) != 0:
        problems.append("the requested SHA must be validated before any other inventory step")
    return problems


def check_main_gate(steps):
    """The reachable-from-main proof runs before anything is built."""
    gate = steps_running(steps, MAIN_GATE_SCRIPT)
    if len(gate) != 1:
        return [f"inventory must run {MAIN_GATE_SCRIPT} in exactly one step"]
    problems = []
    if str(gate[0].get("if", "")) != MAIN_GATE_CONDITION:
        problems.append(f"the main gate must be guarded by {MAIN_GATE_CONDITION!r}")
    problems += compare("main gate env", gate[0].get("env") or {}, MAIN_GATE_ENV)
    return problems + check_gate_checkout(steps, gate[0])


def check_gate_checkout(steps, gate):
    """The proof needs the repository, and enough history to walk main."""
    checkout = steps_using(steps, CHECKOUT_ACTION)
    if not checkout:
        return ["the main gate must run on a checked-out repository"]
    if steps.index(checkout[0]) > steps.index(gate):
        return ["the main gate must run on an already checked-out repository"]
    depth = (checkout[0].get("with") or {}).get("fetch-depth")
    if depth != GATE_FETCH_DEPTH:
        return [f"the main gate checkout must use fetch-depth {GATE_FETCH_DEPTH!r}, got {depth!r}"]
    return []


def check_build_job(workflow):
    job = (workflow.get("jobs") or {}).get("build") or {}
    steps = job.get("steps", [])
    problems = []
    if job.get("needs") not in ("inventory", ["inventory"]):
        problems.append("build must depend on inventory")
    strategy = job.get("strategy") or {}
    if (strategy.get("matrix") or {}).get("image") != MATRIX_IMAGE:
        problems.append(f"build must iterate the inventory matrix {MATRIX_IMAGE!r}")
    return (problems + check_build_checkout(steps) + check_push_step(steps) + check_digest(steps)
            + check_published_image(steps))


def check_build_checkout(steps):
    """The build context is a checkout of the requested SHA, or it is nothing.

    Existence first: a build job with no checkout at all would build whatever
    the runner's workspace happened to hold, and validating "every checkout
    found" says nothing when none was found.
    """
    checkout = steps_using(steps, CHECKOUT_ACTION)
    if len(checkout) != 1:
        return [f"build must contain exactly one {CHECKOUT_ACTION} step, found {len(checkout)}"]
    return check_checkout_inputs(checkout[0].get("with") or {}) + check_checkout_order(
        steps, checkout[0]
    )


def check_checkout_inputs(inputs):
    problems = []
    if inputs.get("ref") != SHA:
        problems.append(f"build checkout must use ref {SHA!r}, got {inputs.get('ref')!r}")
    if inputs.get("persist-credentials") is not False:
        problems.append("build checkout must set persist-credentials: false")
    return problems


def check_checkout_order(steps, checkout):
    """A checkout after the push would have built the wrong tree."""
    push = steps_using(steps, BUILD_ACTION)
    if len(push) != 1:
        return []
    if steps.index(checkout) > steps.index(push[0]):
        return [f"build must check out the requested SHA before {BUILD_ACTION} runs"]
    return []


def check_push_step(steps):
    push = steps_using(steps, BUILD_ACTION)
    if len(push) != 1:
        return [f"build must use {BUILD_ACTION} exactly once"]
    if push[0].get("id") != "push":
        return ["the build step must be identified as push so its digest can be read"]
    inputs = push[0].get("with", {})
    problems = compare(BUILD_ACTION, inputs, BUILD_INPUTS)
    for tag in str(inputs.get("tags", "")).splitlines():
        if tag.rsplit(":", 1)[-1] in MUTABLE_TAGS:
            problems.append(f"a mutable tag must never identify a build: {tag}")
    return problems


def check_digest(steps):
    """The digest is read from this push and refused unless it is one."""
    record = [s for s in steps if (s.get("env") or {}).get("DIGEST") == DIGEST_SOURCE]
    problems = []
    if len(record) != 1:
        problems.append(f"build must record exactly one digest taken from {DIGEST_SOURCE!r}")
    elif DIGEST_CONTRACT not in str(record[0].get("run", "")):
        problems.append(f"the recorded digest must be gated on {DIGEST_CONTRACT!r}")
    upload = steps_using(steps, UPLOAD_ACTION)
    if len(upload) != 1:
        return problems + ["build must upload exactly one digest artifact"]
    return problems + compare("digest artifact", upload[0].get("with", {}), DIGEST_ARTIFACT)


def labels_of(step):
    """The label lines of a build step, as build-push-action reads them."""
    text = str((step.get("with") or {}).get("labels", ""))
    return [line.strip() for line in text.splitlines() if line.strip()]


def runs_line(steps, line):
    return any(line in executable_lines(s.get("run", "")) for s in steps)


def position(steps, step):
    return steps.index(step) if step in steps else -1


def in_order(steps, *chain):
    """Each step exists and comes strictly after the one before it."""
    indexes = [position(steps, step) for step in chain]
    return -1 not in indexes and indexes == sorted(indexes) and len(set(indexes)) == len(indexes)


def check_trivy(step, label):
    """The scan inputs are exactly the gate: nothing ignored, nothing softened."""
    inputs = dict(step.get("with") or {})
    inputs.pop("scan-ref", None)
    if inputs != TRIVY_INPUTS:
        return [f"{label} must scan with exactly {TRIVY_INPUTS}, got {inputs}"]
    return []


def check_published_image(steps):
    """Labelled, proved by digest after the push, and the file service gated by Trivy."""
    push = steps_using(steps, BUILD_ACTION)
    upload = steps_using(steps, UPLOAD_ACTION)
    if len(push) != 1 or len(upload) != 1:
        return []
    problems = []
    if labels_of(push[0]) != BUILDER_LABELS:
        problems.append(f"the builder must label every image with exactly {BUILDER_LABELS}")
    if not runs_line(steps, HEAD_PROOF):
        problems.append(f"the build must prove its context with {HEAD_PROOF!r}")
    return problems + check_builder_verification(steps, push[0], upload[0]) + check_builder_trivy(
        steps, push[0], upload[0])


def check_builder_verification(steps, push, upload):
    verify = steps_running(steps, VERIFY_SCRIPT)
    if len(verify) != 1:
        return [f"build must run {VERIFY_SCRIPT} in exactly one step"]
    problems = compare("published image verification env", verify[0].get("env") or {},
                       PUSHED_DIGEST | {"SHA": SHA})
    if not in_order(steps, push, verify[0], upload):
        problems.append("the pushed digest must be verified after the push and before it is handed on")
    return problems


def check_builder_trivy(steps, push, upload):
    trivy = steps_using(steps, TRIVY_ACTION)
    if len(trivy) != 1:
        return [f"build must gate the file service with {TRIVY_ACTION} exactly once"]
    problems = check_trivy(trivy[0], "the file-service Trivy gate")
    actual = {"if": str(trivy[0].get("if", "")), "scan-ref": (trivy[0].get("with") or {}).get("scan-ref")}
    problems += compare("the file-service Trivy gate", actual, BUILDER_TRIVY)
    if not in_order(steps, push, trivy[0], upload):
        problems.append("the Trivy gate must run after the push and before the digest is handed on")
    return problems


# --- The Guardian helper publication ------------------------------------------


def check_publish_trigger(workflow):
    """Callable from the existing CI dispatch, naming exactly one required commit."""
    triggers = workflow.get(True) or workflow.get("on") or {}
    inputs = ((triggers.get("workflow_call") or {}).get("inputs")) or {}
    declared = inputs.get("expected_sha") or {}
    if set(triggers) != {"workflow_call"} or inputs != {"expected_sha": declared | DISPATCH_INPUT}:
        return ["the publication must be a workflow_call taking only a required string expected_sha"]
    return []


def check_publish_shape(workflow):
    """Manual, one SHA, contents read everywhere and the registry write in one job."""
    problems = check_publish_trigger(workflow)
    if workflow.get("permissions") != {"contents": "read"}:
        problems.append("the publication must default to contents: read")
    jobs = workflow.get("jobs") or {}
    if set(jobs) != {"build-application-images", "publish"}:
        return problems + ["the publication may only build the application images and publish the helper"]
    problems += check_publish_job(jobs["publish"])
    return problems + compare("isolated application build", jobs["build-application-images"], {
        "if": PUBLISH_GUARD,
        "permissions": PUBLISH_PERMISSIONS,
        "uses": BUILDER_REFERENCE,
        "with": {"sha": EXPECTED, "guardian_only": True},
    })


def check_publish_job(job):
    problems = []
    if job.get("permissions") != PUBLISH_PERMISSIONS:
        problems.append(f"publish must run with exactly {PUBLISH_PERMISSIONS}")
    if job.get("needs") != "build-application-images":
        problems.append("publish must require the verified application images")
    if job.get("if") != PUBLISH_GUARD:
        problems.append(f"publish must be guarded by {PUBLISH_GUARD!r}")
    return problems


def check_publish_source(steps):
    """The dispatched commit is proved, checked out by SHA and compared again."""
    problems = []
    gate = steps[0] if steps else {}
    lines = list(executable_lines(gate.get("run", "")))
    if len(lines) != 1 or not PUBLISH_GATE.fullmatch(lines[0]):
        problems.append("the first publish step must only require EXPECTED_SHA to be the dispatched 40-hex commit")
    problems += compare("the publish gate env", gate.get("env") or {}, PUBLISH_GATE_ENV)
    checkout = steps_using(steps, CHECKOUT_ACTION)
    inputs = (checkout[0].get("with") or {}) if len(checkout) == 1 else {}
    if inputs.get("ref") != EXPECTED or inputs.get("persist-credentials") is not False:
        problems.append(f"publish must check out {EXPECTED!r} once, without persisting credentials")
    if not runs_line(steps, HEAD_PROOF):
        problems.append(f"the helper context must be proved with {HEAD_PROOF!r}")
    return problems


def publish_builds(steps):
    builds = steps_using(steps, BUILD_ACTION)
    push = [s for s in builds if s.get("id") == "push"]
    candidate = [s for s in builds if s.get("id") != "push"]
    if len(builds) != 2 or len(push) != 1:
        return None, None
    return candidate[0], push[0]


def check_publish_builds(candidate, push):
    if candidate is None:
        return ["publish must build exactly one local candidate and one push identified as push"]
    problems = compare("the candidate build", candidate.get("with") or {}, PUBLISH_CANDIDATE)
    problems += compare("the helper push", push.get("with") or {}, PUBLISH_PUSH)
    for step in (candidate, push):
        if labels_of(step) != PUBLISH_LABELS:
            problems.append(f"the helper must be labelled with exactly {PUBLISH_LABELS}")
    if (candidate.get("with") or {}).get("context") != (push.get("with") or {}).get("context"):
        problems.append("the candidate and the push must build the same context")
    return problems


def publish_scans(steps):
    scans = {str((s.get("with") or {}).get("scan-ref")): s for s in steps_using(steps, TRIVY_ACTION)}
    return scans.get(CANDIDATE_REF), scans.get(FILE_REF), len(scans)


def publish_gate_steps(steps):
    """The gate steps by role, or None unless each exists exactly as often as the contract says."""
    scan, file_scan, count = publish_scans(steps)
    found = {
        "smoke": [s for s in steps_running(steps, "bash") if HELPER_SMOKE in str(s.get("run"))],
        "login": steps_using(steps, LOGIN_ACTION),
        "verify": steps_running(steps, VERIFY_SCRIPT),
        "upload": steps_using(steps, UPLOAD_ACTION),
    }
    sizes = {name: len(found_steps) for name, found_steps in found.items()}
    if None in (scan, file_scan) or count != 2 or sizes != {"smoke": 1, "login": 1, "verify": 2, "upload": 1}:
        return None
    return {"scan": scan, "file_scan": file_scan} | {name: found[name][0] for name in ("smoke", "login", "upload")} | {
        "verify": found["verify"]}


def check_publish_gates(steps, candidate, push):
    """Smoke and Trivy before any credential; digests proved, scanned and pinned after."""
    gate = publish_gate_steps(steps)
    if gate is None:
        return ["publish must smoke and Trivy the candidate, log in once, verify both digests, Trivy the file"
                " service and pin them, each exactly once"]
    problems = check_trivy(gate["scan"], "the candidate Trivy gate")
    problems += check_trivy(gate["file_scan"], "the file-service Trivy gate")
    chain = (candidate, gate["smoke"], gate["scan"], gate["login"], push, *gate["verify"], gate["file_scan"],
             gate["upload"])
    if not in_order(steps, *chain):
        problems.append("publish must build, smoke, scan, log in, push, verify, scan the file service and pin, in order")
    problems += compare("the helper verification env", gate["verify"][0].get("env") or {}, PUSHED_DIGEST)
    return problems + compare("the pins artifact", gate["upload"].get("with") or {}, PINS_ARTIFACT)


def check_publish_workflow(workflow):
    steps = ((workflow.get("jobs") or {}).get("publish") or {}).get("steps") or []
    problems = check_publish_shape(workflow) + check_pinning(workflow) + check_publish_source(steps)
    candidate, push = publish_builds(steps)
    problems += check_publish_builds(candidate, push)
    if candidate is None:
        return problems
    return problems + check_publish_gates(steps, candidate, push)


def check_inventory_file(path):
    """Exactly the eleven images production is contracted to ship."""
    try:
        lines = [line.split() for line in path.read_text(encoding="utf-8").splitlines() if line]
    except OSError as error:
        return [f"the canonical inventory cannot be read: {error}"]
    images = [fields[1] for fields in lines if len(fields) == 3]
    if len(images) != len(lines) or sorted(images) != sorted(EXPECTED_IMAGES):
        return [f"the canonical inventory must list exactly {sorted(EXPECTED_IMAGES)}"]
    return []


def check_caller(caller):
    """The release build is a reusable unit: build once, seal once, no trigger."""
    jobs = caller.get("jobs") or {}
    build = jobs.get("build") or {}
    problems = []
    if build.get("uses") != BUILDER_REFERENCE:
        problems.append(f"the caller build job must use {BUILDER_REFERENCE}")
    problems += compare("caller build with", build.get("with", {}), CALLER_BUILD_WITH)
    if set(jobs) != CALLER_JOBS:
        problems.append(f"the caller must contain exactly the jobs {sorted(CALLER_JOBS)}")
    for forbidden in CALLER_FORBIDDEN_JOBS:
        if forbidden in jobs:
            problems.append(
                f"the caller must not contain a {forbidden!r} job: delivery is the CD"
                " workflows' decision, taken after CI / Required"
            )
    return problems + check_release_dag(jobs) + check_caller_triggers(caller)


def needs_of(job):
    """`needs: build` and `needs: [build]` are the same dependency."""
    needs = job.get("needs", [])
    return {needs} if isinstance(needs, str) else set(needs)


def check_release_dag(jobs):
    """The manifest is sealed from the build, and from nothing else."""
    manifest = jobs.get(MANIFEST_JOB) or {}
    problems = []
    if not manifest:
        return [f"the caller must seal the release in a {MANIFEST_JOB} job"]
    if needs_of(manifest) != CONSUMER_NEEDS:
        problems.append(f"{MANIFEST_JOB} must depend on exactly {sorted(CONSUMER_NEEDS)}")
    return problems + check_manifest_identity(manifest.get("steps", []))


def check_manifest_identity(steps):
    """The manifest names the SHA the builder reported, not the caller's ref."""
    generate = steps_running(steps, MANIFEST_GENERATOR)
    if len(generate) != 1:
        return [f"the caller must run {MANIFEST_GENERATOR} in exactly one step"]
    source = (generate[0].get("env") or {}).get("NCHAT_RELEASE_SOURCE_SHA")
    if source != MANIFEST_SHA:
        return [f"the manifest source SHA must be {MANIFEST_SHA!r}, got {source!r}"]
    return []


def check_caller_triggers(caller):
    """No trigger of its own: a build starts only when a CD workflow calls it."""
    triggers = caller.get(True) or caller.get("on") or {}
    if set(triggers) != CALLER_TRIGGERS:
        return [
            f"the caller must be triggered by exactly {sorted(CALLER_TRIGGERS)}; a trigger"
            " of its own would build in parallel with the CI of the same commit"
        ]
    return check_call_inputs(triggers) + check_call_output(triggers)


def check_call_inputs(triggers):
    """The two values a caller may choose, and their gate-bearing shapes."""
    declared = (triggers.get("workflow_call") or {}).get("inputs") or {}
    problems = []
    if set(declared) != set(CALLER_CALL_INPUTS):
        problems.append(
            f"the release build must take exactly the inputs {sorted(CALLER_CALL_INPUTS)}"
        )
    for name, contract in CALLER_CALL_INPUTS.items():
        spec = declared.get(name) or {}
        problems += [
            f"input {name}.{key} is {spec.get(key)!r}, expected {want!r}"
            for key, want in contract.items()
            if spec.get(key) != want
        ]
    return problems


def check_call_output(triggers):
    """The commit the images were built from, reported from the job that proved it."""
    outputs = (triggers.get("workflow_call") or {}).get("outputs") or {}
    value = (outputs.get("sha") or {}).get("value")
    if value != CALLER_SHA_OUTPUT:
        return [f"the release build must output sha={CALLER_SHA_OUTPUT!r}, got {value!r}"]
    return []


def run(builder_path, caller_path, publish_path=PUBLISH_WORKFLOW):
    try:
        builder = load(builder_path)
        caller = load(caller_path)
        publish = load(publish_path)
    except (OSError, yaml.YAMLError) as error:
        print(f"the image workflows cannot be read: {error}", file=sys.stderr)
        return 1
    problems = (
        check_call_contract(builder)
        + check_sha_output(builder)
        + check_jobs(builder)
        + check_pinning(builder)
        + check_checkout_refs(builder)
        + check_inventory_job(builder)
        + check_build_job(builder)
        + check_inventory_file(INVENTORY)
        + check_caller(caller)
        + check_publish_workflow(publish)
    )
    for problem in problems:
        print(problem, file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(run(*sys.argv[1:4]))
