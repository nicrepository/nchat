"""Materialize the Guardian rollout on a new copy of the effective overlays or of a flat GitOps directory."""

import argparse
import hashlib
import ipaddress
import json
import re
import shutil
import ssl
import subprocess
import tempfile
from copy import deepcopy
from pathlib import Path
from urllib.parse import urlsplit

import yaml
from test_clamav_guardian_contract import (
    COMPONENT,
    HOSTNAME,
    REGISTRAR,
    ROOT,
    SCAN_WORKER,
    SCANNER,
    SLOT,
    UPDATER,
    VERIFIER,
    claim_consumers,
    filer_service,
    labels,
    load_storage_evidence,
    pod_template,
    postgres_rule,
    quantity_bytes,
    resource,
    san,
    verify_filer_backend,
    verify_overlay,
    verify_secure_chain,
    verify_slots,
)

DEV = "nchat-dev-server"
SHARED = "k3s-prod/shared"
FILE_REPOSITORY = "ghcr.io/nicrepository/nchat/file-service"
HELPER_REPOSITORY = "ghcr.io/nicrepository/nchat/clamav-signatures"
POSTGRES_SELECTOR = {"matchLabels": {COMPONENT: "postgres"}}
POSTGRES_PEER = {"podSelector": POSTGRES_SELECTOR}
# SHA-256 of the DER of "NIC-LABS Internal CA" (name constraints DNS:nic-labs.com, IP:192.168.0.0/16).
NIC_LABS_CA_SHA256 = "dffc41ea838c3ca7ae9450a485e4c1af16faf6f45bb783a4e365c2c0c600fac7"
TRUST_CONFIGMAPS = ("nchat-receipt-postgres-trust", "nchat-filer-trust", "nchat-clamav-mirror-trust")
# Objects Flux will prune because the Guardian makes them meaningless. Anything else missing is refused.
GITOPS_RETIRED = {
    # Admin health probed clamd on 3310; the Guardian accepts only scan workers over mTLS.
    "nchat-dev": {("NetworkPolicy", "nchat-allow-admin-clamav-health-ingress")},
    "nchat-prod": set(),
}
CANDIDATE_RESOURCES = ("updater", "storage", "network-policy", "receipt-verifier", "registrar")
CANDIDATE_PATCHES = ("consumer-patch", "rollout-policy-patch", "service-patch", "scanner-patch", "preview-patch")
WORKER_FILES = ("file-workers.yaml", "file-workers-network-policies.yaml")


def materialize(candidate, overlay, name, values):
    source = candidate / f"{name}.yaml.in"
    if not source.is_file() or source.is_symlink():
        raise ValueError(f"candidate {source.name} is missing; the rollout is incomplete without it")

    def substitute(token):
        if token[1] not in values:
            raise ValueError(f"unknown placeholder {token[0]} in {source.name}")
        return values[token[1]]
    path = overlay / f"guardian-{name}.yaml"
    path.write_text(re.sub(r"__([A-Z0-9_]+)__", substitute, source.read_text()))
    return path


def finalize_file(path, ns, node, active=True):
    """Apply the environment's PostgreSQL egress, RWO pinning and (unless dormant) activation to one file."""
    docs = [doc for doc in yaml.safe_load_all(path.read_text()) if doc is not None]
    docs = pin_claim_consumers(compose_postgres(docs, ns), node)
    if active:
        activate(docs)
    path.write_text(yaml.safe_dump_all(docs, sort_keys=False))


def compose_postgres(docs, ns):
    """Production has no PostgreSQL Pod: egress goes to the dedicated VM and Pod-side ingress disappears."""
    if ns != "nchat-prod":
        return docs
    kept = []
    for doc in docs:
        if doc.get("kind") == "NetworkPolicy":
            if doc["spec"].get("podSelector") == POSTGRES_SELECTOR:
                continue
            if "egress" in doc["spec"]:
                doc["spec"]["egress"] = [external_postgres(rule) for rule in doc["spec"]["egress"]]
        kept.append(doc)
    return kept


def external_postgres(rule):
    if POSTGRES_PEER not in rule.get("to", []):
        return rule
    if rule["to"] != [POSTGRES_PEER] or rule.get("ports") != [{"protocol": "TCP", "port": 5432}]:
        raise ValueError("PostgreSQL egress must be TCP 5432 to the database alone")
    return postgres_rule("nchat-prod")


def pin_claim_consumers(docs, node):
    """RWO local-path: the Guardian, updater and registrar must share the node that holds the volume."""
    if node is not None:
        for doc in claim_consumers(docs):
            pod_template(doc)["spec"]["nodeSelector"] = {HOSTNAME: node}
    return docs


def activate(docs):
    for doc in docs:
        key = (doc.get("kind"), doc.get("metadata", {}).get("name"))
        if key in {("Deployment", SCANNER), ("Deployment", VERIFIER)}:
            doc["spec"]["replicas"] = 1
        elif doc.get("kind") == "CronJob" and key[1] in {UPDATER, REGISTRAR}:
            doc["spec"]["suspend"] = False
    return docs


def worker_selector_patches():
    return [{
        "target": {"kind": "NetworkPolicy", "name": name},
        "patch": yaml.safe_dump([{"op": "replace", "path": path, "value": SCAN_WORKER}]),
    } for name, path in (
        ("nchat-allow-file-clamav-egress", "/spec/podSelector/matchLabels/app.kubernetes.io~1component"),
        ("nchat-allow-clamav", "/spec/ingress/0/from/0/podSelector/matchLabels/app.kubernetes.io~1component"),
    )]


def capacity_patches(ns, values):
    quota = [{"op": "add", "path": f"/spec/hard/{key}", "value": values[field]}
             for key, field in (("requests.ephemeral-storage", "EPHEMERAL_QUOTA"),
                                ("limits.ephemeral-storage", "EPHEMERAL_LIMIT_QUOTA")) if values[field] != "none"]
    defaults = [{"op": "add", "path": f"/spec/limits/0/{key}/ephemeral-storage", "value": values[field]}
                for key, field in (("defaultRequest", "EPHEMERAL_DEFAULT_REQUEST"),
                                   ("default", "EPHEMERAL_DEFAULT_LIMIT")) if values[field] != "none"]
    return [{"target": {"kind": "ResourceQuota", "name": f"{ns}-quota"}, "patch": yaml.safe_dump(quota)},
            {"target": {"kind": "LimitRange"}, "patch": yaml.safe_dump(defaults)}]


def wire_patch(overlay, candidate, values, name):
    config_file = overlay / "kustomization.yaml"
    config = yaml.safe_load(config_file.read_text())
    path = materialize(candidate, overlay, name, values)
    config.setdefault("patches", []).append({"path": path.name})
    config_file.write_text(yaml.safe_dump(config))


def wire_platform(overlay, candidate, ns, values, node):
    config_file = overlay / "kustomization.yaml"
    config = yaml.safe_load(config_file.read_text())
    paths = [materialize(candidate, overlay, name, values) for name in CANDIDATE_RESOURCES + CANDIDATE_PATCHES]
    for name in WORKER_FILES:
        shutil.copyfile(candidate.parent / "clamav-capacity-isolation" / name, overlay / name)
        paths.append(overlay / name)
        config["resources"].append(name)
    for path in paths:
        finalize_file(path, ns, node)
    config["resources"].extend(f"guardian-{name}.yaml" for name in CANDIDATE_RESOURCES)
    config["patches"].extend({"path": f"guardian-{name}.yaml"} for name in CANDIDATE_PATCHES)
    config["patches"].extend(worker_selector_patches() + capacity_patches(ns, values))
    config_file.write_text(yaml.safe_dump(config))


def render(tree, overlay):
    rendered = subprocess.check_output(["kustomize", "build", tree / "overlays" / overlay], text=True)
    return list(yaml.safe_load_all(rendered))


def pin_file_service(overlay, reference):
    config_file = overlay / "kustomization.yaml"
    config = yaml.safe_load(config_file.read_text())
    digest = reference.split("@", maxsplit=1)[1]
    image, = [entry for entry in config["images"] if entry["name"] == FILE_REPOSITORY]
    image.pop("newTag", None)
    image["digest"] = digest
    config_file.write_text(yaml.safe_dump(config))


def prepare_overlays(tree, ns, values, evidence=None):
    candidate = tree / "candidates/clamav-signatures"
    overlays = tree / "overlays"
    if ns == "nchat-dev":
        platform = overlays / DEV
        stateful = platform / "data"
        apis = [platform]
    else:
        platform = overlays / SHARED
        stateful = overlays / "k3s-prod/stateful"
        apis = [overlays / "k3s-prod/slots" / slot for slot in ("blue", "green")]
    wire_platform(platform, candidate, ns, values, evidence and evidence["node"])
    wire_patch(stateful, candidate, values, "filer-patch")
    for api in apis:
        pin_file_service(api, values["FILE_IMAGE"])
        wire_patch(api, candidate, values, "ingest-patch")


def check_prepared_overlays(tree, ns, evidence=None):
    platform = render(tree, DEV if ns == "nchat-dev" else SHARED)
    verify_filer_backend(render(tree, "nchat-dev-server/data" if ns == "nchat-dev" else "k3s-prod/stateful"))
    if ns == "nchat-dev":
        apis = [resource(platform, "Deployment", "file-service")]
    else:
        slots = {slot: render(tree, "k3s-prod/slots/" + slot) for slot in ("blue", "green")}
        verify_slots(platform, slots)
        apis = [resource(docs, "Deployment", "file-service-" + slot) for slot, docs in slots.items()]
    scanner = resource(platform, "Deployment", SCAN_WORKER)
    verify_overlay(None, platform, [scanner], subtests=False, evidence=evidence)
    verify_secure_chain(platform, apis)


QUANTITIES = ("SNAPSHOT_TMP", "SNAPSHOT_DISK_REQUESTS", "SNAPSHOT_DISK_LIMITS", "EPHEMERAL_QUOTA",
              "EPHEMERAL_LIMIT_QUOTA", "EPHEMERAL_DEFAULT_REQUEST", "EPHEMERAL_DEFAULT_LIMIT",
              "VERIFIER_MEMORY_REQUEST", "VERIFIER_MEMORY_LIMIT", "VERIFIER_DISK_REQUEST", "VERIFIER_DISK_LIMIT")


OPTIONAL_LIMITS = ("EPHEMERAL_LIMIT_QUOTA", "EPHEMERAL_DEFAULT_LIMIT")


def validate_strings(values):
    rules = dict.fromkeys(QUANTITIES, r"[1-9][0-9]*(?:Mi|Gi)")
    # A limits quota is optional: without one, no default limit is imposed on unmeasured workloads.
    rules.update(dict.fromkeys(OPTIONAL_LIMITS, r"[1-9][0-9]*(?:Mi|Gi)|none"))
    rules.update({
        "HELPER_IMAGE": re.escape(HELPER_REPOSITORY) + r"@sha256:[a-f0-9]{64}",
        "FILE_IMAGE": re.escape(FILE_REPOSITORY) + r"@sha256:[a-f0-9]{64}",
        "SOURCE_SHA": r"[a-f0-9]{40}",
        "STORAGE_CLASS": r"[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]",
        "STORAGE_ACCESS_MODE": r"ReadWriteMany|ReadWriteOnce",
        "STORAGE_EVIDENCE_SHA256": r"[a-f0-9]{64}|none",
        "APPROVAL": r"[A-Za-z0-9][A-Za-z0-9_/#.-]{0,127}",
        "MAX_AGE": r"[1-9][0-9]{0,7}",
        "MIRROR": r"https://[a-z0-9]+(?:[.-][a-z0-9]+)+(?:/[-A-Za-z0-9_/]*)?",
        "MIRROR_CIDR": r"[0-9a-fA-F:.]+/(?:32|128)",
        "RECEIPT_KID": r"[A-Za-z0-9_-]{1,64}",
        "RECEIPT_EPOCH": r"[1-9][0-9]{0,8}",
        "VERIFIER_CPU_REQUEST": r"[1-9][0-9]*m?",
        "VERIFIER_CPU_LIMIT": r"[1-9][0-9]*m?",
    })
    if not isinstance(values, dict) or values.keys() != rules.keys():
        raise ValueError("profile is incomplete or contains an unknown field")
    for key, rule in rules.items():
        if not isinstance(values[key], str) or not re.fullmatch(rule, values[key]):
            raise ValueError(f"invalid rollout profile field {key}")
    return values


def validate_storage(values):
    """RWX keeps its multinode path; RWO is admitted only against a qualification record's digest."""
    rwx = values["STORAGE_ACCESS_MODE"] == "ReadWriteMany"
    if rwx and (values["STORAGE_CLASS"] == "local-path" or values["STORAGE_EVIDENCE_SHA256"] != "none"):
        raise ValueError("RWX needs a real RWX StorageClass and no RWO qualification record")
    if not rwx and values["STORAGE_EVIDENCE_SHA256"] == "none":
        raise ValueError("RWO signature storage requires the digest of its same-node qualification record")


def require_internal_san(name):
    if not re.fullmatch(r"[a-z0-9]+(?:[.-][a-z0-9]+)*\.nic-labs\.com", name):
        raise ValueError(f"{name} is outside nic-labs.com, which the internal CA cannot issue")
    return name


def validate_mirror(values):
    network = ipaddress.ip_network(values["MIRROR_CIDR"])
    host = urlsplit(values["MIRROR"]).hostname
    if network.is_loopback or network.is_multicast or network.is_unspecified or host.endswith((".example", ".invalid", ".test", ".localhost")):
        raise ValueError("the mirror must be an approved reachable HTTPS host")


def validate_capacity(values):
    limits = [values[field] == "none" for field in OPTIONAL_LIMITS]
    if limits[0] != limits[1]:
        raise ValueError("a limits quota and a LimitRange default limit come together or not at all")
    if not limits[0] and quantity_bytes(values["EPHEMERAL_DEFAULT_REQUEST"]) > quantity_bytes(
            values["EPHEMERAL_DEFAULT_LIMIT"]):
        raise ValueError("the LimitRange default request cannot exceed its default limit")


def load_profile(path, ns):
    values = validate_strings(json.loads(path.read_text()))
    validate_mirror(values)
    if int(values["MAX_AGE"]) > 31536000:
        raise ValueError("invalid rollout profile field MAX_AGE")
    validate_storage(values)
    validate_capacity(values)
    names = {key: require_internal_san(san(role, ns)) for key, role in (
        ("GUARDIAN_SAN", "guardian"), ("VERIFIER_SAN", "receipt-verifier"), ("FILER_SAN", "seaweedfs"),
        ("SCANNER_GUARDIAN_SAN", "scan-guardian"), ("SCANNER_VERIFIER_SAN", "scan-verifier"))}
    return values | names | {"FILER_DNS": f"{filer_service(ns)}.{ns}.svc"}


def load_evidence(args, values):
    if values["STORAGE_ACCESS_MODE"] == "ReadWriteMany":
        if args.storage_evidence is not None:
            raise ValueError("an RWX rollout must not carry an RWO qualification record")
        return None
    if args.storage_evidence is None:
        raise ValueError("RWO signature storage requires --storage-evidence")
    evidence = load_storage_evidence(args.storage_evidence, args.environment, values["STORAGE_CLASS"])
    if evidence["sha256"] != values["STORAGE_EVIDENCE_SHA256"]:
        raise ValueError("the qualification record differs from the reviewed STORAGE_EVIDENCE_SHA256")
    return evidence


def registry_metadata(reference, field):
    result = subprocess.check_output(
        ["docker", "buildx", "imagetools", "inspect", "--format", "{{json ." + field + "}}", reference],
        text=True, timeout=45,
    )
    return json.loads(result)


def linux_amd64_image(reference, manifests):
    if manifests is None:
        return reference
    children = [image["digest"] for image in manifests
                if image.get("platform", {}).get("os") == "linux"
                and image.get("platform", {}).get("architecture") == "amd64"]
    if len(children) != 1:
        raise ValueError("published image index must contain exactly one linux/amd64 build")
    return reference.split("@", maxsplit=1)[0] + "@" + children[0]


def verify_registry_image(reference, source_sha):
    manifest = registry_metadata(reference, "Manifest")
    if manifest.get("digest") != reference.split("@", maxsplit=1)[1]:
        raise ValueError("registry returned a different image digest")
    image = registry_metadata(linux_amd64_image(reference, manifest.get("manifests")), "Image")
    if image.get("os") != "linux" or image.get("architecture") != "amd64":
        raise ValueError("published image must run on linux/amd64")
    labels_found = image.get("config", {}).get("Labels") or {}
    if labels_found.get("org.opencontainers.image.revision") != source_sha or labels_found.get("io.nchat.guardian.protocol") != "1":
        raise ValueError("published image does not match the reviewed Guardian source revision")


def copy_gitops_inputs(root, tree):
    base = Path("infra/k8s")
    files = subprocess.check_output(
        ["git", "-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", base],
    )
    for path in set(files.rstrip(b"\0").split(b"\0")) - {b""}:
        relative = Path(path.decode()).relative_to(base)
        if relative.is_relative_to("secrets/unsealed"):
            continue
        source = root / base / relative
        if source.resolve() != source or not source.is_file():
            raise ValueError(f"GitOps input is not a regular checkout file: {relative}")
        destination = tree / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, destination)


# --- flat GitOps directories (k3s-dev/nchat-dev, k3s-producao/nchat-prod) ---------------------------------


def read_gitops_dir(source, ns):
    """A Flux-applied flat directory: a plain resource list and one regular YAML file per listed entry."""
    source = Path(source)
    if source.is_symlink() or not source.is_dir():
        raise ValueError("the GitOps input must be a real directory")
    config = gitops_listing(source)
    return config, {name: read_gitops_file(source / name, ns) for name in config["resources"]}


def gitops_listing(source):
    config = yaml.safe_load((source / "kustomization.yaml").read_text())
    if not isinstance(config, dict) or config.get("kind") != "Kustomization" \
            or set(config) - {"apiVersion", "kind", "resources"}:
        raise ValueError("the GitOps kustomization must be a plain resource list")
    names = config.setdefault("resources", [])
    if not all(isinstance(n, str) and re.fullmatch(r"[a-z0-9][a-z0-9.-]*\.yaml", n) for n in names):
        raise ValueError("GitOps resources must be files of the same directory")
    if {entry.name for entry in source.iterdir()} != set(names) | {"kustomization.yaml"}:
        raise ValueError("the GitOps directory holds unlisted entries or misses listed files")
    return config


def read_gitops_file(path, ns):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"{path.name} is not a regular file")
    docs = [doc for doc in yaml.safe_load_all(path.read_text()) if doc is not None]
    if any(doc.get("kind") == "Secret" or doc.get("metadata", {}).get("namespace") != ns for doc in docs):
        raise ValueError(f"{path.name} holds a clear Secret or an object outside {ns}")
    return docs


def key(doc):
    return doc["kind"], doc["metadata"]["name"]


def frozen_fields(doc):
    """Fields Flux must never change: they recreate PVCs, orphan Pods or reroute Blue/Green traffic."""
    spec = doc.get("spec", {})
    if doc["kind"] in {"SealedSecret", "PersistentVolumeClaim"}:
        return doc
    if doc["kind"] == "StatefulSet":
        return [spec.get(f) for f in ("volumeClaimTemplates", "selector", "serviceName")]
    if doc["kind"] == "Deployment":
        return [spec.get("selector"), labels(doc).get(SLOT)]
    if doc["kind"] == "Service":
        return spec.get("selector")
    return None


def base_object_problem(doc, found, retired):
    """Why one existing GitOps object would not survive the render, or None."""
    name = key(doc)
    if name in retired:
        return f"{name} is declared retired but still rendered" if name in found else None
    if name not in found:
        return f"{name} would be pruned by Flux"
    if frozen_fields(doc) != frozen_fields(found[name]):
        return f"{name} changes a field that recreates storage or reroutes traffic"
    return None


def verify_gitops_preservation(base, out, retired):
    found = {key(doc): doc for doc in out}
    for doc in out:
        if doc["kind"] == "Secret" or doc["metadata"].get("namespace") != base[0]["metadata"]["namespace"]:
            raise ValueError(f"{key(doc)} would publish a clear Secret or leave the namespace")
    for doc in base:
        problem = base_object_problem(doc, found, retired)
        if problem:
            raise ValueError(problem)


def split_render(out, files):
    """Place each rendered object back in its GitOps file; new objects get kind-name.yaml files."""
    home = {key(doc): name for name, docs in files.items() for doc in docs}
    placed = {name: [] for name in files}
    new = []
    for doc in out:
        name = home.get(key(doc))
        if name is None:
            name = f"{doc['kind'].lower()}-{doc['metadata']['name']}.yaml"
            if name in placed:
                raise ValueError(f"{name} already exists in the GitOps directory")
            placed[name] = []
            new.append(name)
        placed[name].append(doc)
    return {name: docs for name, docs in placed.items() if docs}, sorted(new)


def load_trust_ca(path):
    """The public NIC-LABS CA, pinned by fingerprint, so trust bundles can be generated without secrets."""
    path = Path(path)
    if path.is_symlink() or not path.is_file():
        raise ValueError("the trust CA must be a regular file")
    pem = path.read_text()
    blocks = re.findall(r"-----BEGIN CERTIFICATE-----.+?-----END CERTIFICATE-----", pem, re.DOTALL)
    if len(blocks) != 1 or hashlib.sha256(ssl.PEM_cert_to_DER_cert(blocks[0])).hexdigest() != NIC_LABS_CA_SHA256:
        raise ValueError("the trust bundle must be exactly the pinned NIC-LABS Internal CA")
    return blocks[0] + "\n"


def trust_configmaps(pem, ns):
    return [{"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": name, "namespace": ns},
             "data": {"ca.crt": pem}} for name in TRUST_CONFIGMAPS]


def capacity_objects(ns, values):
    hard = {"requests.ephemeral-storage": values["EPHEMERAL_QUOTA"]}
    limits = {"type": "Container", "defaultRequest": {"ephemeral-storage": values["EPHEMERAL_DEFAULT_REQUEST"]}}
    if values["EPHEMERAL_LIMIT_QUOTA"] != "none":
        hard["limits.ephemeral-storage"] = values["EPHEMERAL_LIMIT_QUOTA"]
        limits["default"] = {"ephemeral-storage": values["EPHEMERAL_DEFAULT_LIMIT"]}
    return [
        {"apiVersion": "v1", "kind": "ResourceQuota", "metadata": {"name": f"{ns}-quota", "namespace": ns},
         "spec": {"hard": hard}},
        {"apiVersion": "v1", "kind": "LimitRange", "metadata": {"name": f"{ns}-ephemeral-defaults", "namespace": ns},
         "spec": {"limits": [limits]}},
    ]


def api_names(files):
    return [doc["metadata"]["name"] for docs in files.values() for doc in docs
            if doc["kind"] == "Deployment" and labels(doc).get(COMPONENT) == "file"]


def gitops_patches(ns, files):
    targets = [("consumer-patch", "Deployment", SCANNER), ("service-patch", "Service", SCANNER),
               ("rollout-policy-patch", "ConfigMap", "nchat-config"), ("scanner-patch", "Deployment", SCAN_WORKER),
               ("preview-patch", "Deployment", "file-preview-worker"), ("filer-patch", "StatefulSet", "seaweedfs")]
    targets += [("ingest-patch", "Deployment", name) for name in api_names(files)]
    return [{"path": f"guardian-{patch}.yaml", "target": {"kind": kind, "name": name}}
            for patch, kind, name in targets] + worker_selector_patches()


def write_candidate(work, source, files, ns, values, extra, candidates):
    base = work / "base"
    shutil.copytree(source, base, symlinks=True)
    candidate = work / "candidate"
    candidate.mkdir()
    templates = candidates / "clamav-signatures"
    for name in CANDIDATE_RESOURCES + CANDIDATE_PATCHES + ("filer-patch", "ingest-patch"):
        materialize(templates, candidate, name, values)
    for name in WORKER_FILES:
        shutil.copyfile(templates.parent / "clamav-capacity-isolation" / name, candidate / name)
    (candidate / "gitops-generated.yaml").write_text(yaml.safe_dump_all(extra, sort_keys=False))
    resources = ["../base", *(f"guardian-{n}.yaml" for n in CANDIDATE_RESOURCES), *WORKER_FILES,
                 "gitops-generated.yaml"]
    (candidate / "kustomization.yaml").write_text(yaml.safe_dump({
        "apiVersion": "kustomize.config.k8s.io/v1beta1", "kind": "Kustomization", "namespace": ns,
        "resources": resources, "patches": gitops_patches(ns, files),
        "images": [{"name": FILE_REPOSITORY, "digest": values["FILE_IMAGE"].split("@", 1)[1]}],
    }, sort_keys=False))
    return candidate


def inherit_host_aliases(docs, files):
    """New PostgreSQL clients resolve the database exactly like the existing API (prod hostAliases)."""
    aliases = [pod_template(doc)["spec"].get("hostAliases") for doc in api_deployments(docs, files)]
    if not aliases or not aliases[0]:
        return
    for spec in (pod_template(d)["spec"] for d in docs if d["kind"] in {"Deployment", "CronJob"}):
        if "nchat-file-db-" in json.dumps(spec.get("containers", [])):
            spec.setdefault("hostAliases", deepcopy(aliases[0]))


def api_deployments(docs, files):
    names = api_names(files)
    return [doc for doc in docs if doc["kind"] == "Deployment" and doc["metadata"]["name"] in names]


def check_prepared_gitops(docs, ns, files, evidence):
    apis = api_deployments(docs, files)
    if not apis:
        raise ValueError("the GitOps directory has no file-service API Deployment")
    verify_overlay(None, docs, [resource(docs, "Deployment", SCAN_WORKER)], subtests=False, evidence=evidence)
    verify_secure_chain(docs, apis)
    verify_filer_backend(docs)
    if any(SLOT in labels(doc) for doc in docs if doc["kind"] == "Deployment"
           and doc["metadata"]["name"] in {SCANNER, VERIFIER, SCAN_WORKER, "file-preview-worker"}):
        raise ValueError("Guardian workloads are shared and must not join a release slot")


def finalize_gitops(docs, base, ns, evidence):
    """Existing GitOps objects are left as rendered; only the new ones get the environment composition."""
    known = {key(doc) for doc in base}
    added = compose_postgres([doc for doc in docs if key(doc) not in known], ns)
    node = evidence["node"] if evidence else None
    return activate(pin_claim_consumers([doc for doc in docs if key(doc) in known] + added, node))


def prepare_gitops(source, ns, values, evidence=None, trust=None, candidates=ROOT / "infra/k8s/candidates"):
    """Render the candidate on top of a flat GitOps copy and return (files, new file names, retired files)."""
    config, files = read_gitops_dir(source, ns)
    base = [doc for docs in files.values() for doc in docs]
    retired = GITOPS_RETIRED[ns] & {key(doc) for doc in base}
    extra = capacity_objects(ns, values) + (trust_configmaps(trust, ns) if trust else [])
    with tempfile.TemporaryDirectory(prefix="guardian-gitops-") as tmp:
        candidate = write_candidate(Path(tmp), Path(source), files, ns, values, extra, candidates)
        rendered = yaml.safe_load_all(subprocess.check_output(["kustomize", "build", candidate], text=True))
        docs = [doc for doc in rendered if doc is not None and key(doc) not in retired]
    docs = finalize_gitops(docs, base, ns, evidence)
    inherit_host_aliases(docs, files)
    verify_gitops_preservation(base, docs, retired)
    check_prepared_gitops(docs, ns, files, evidence)
    placed, new = split_render(docs, files)
    gone = sorted(set(files) - set(placed))
    return config, files, placed, new, gone


def write_gitops(source, output, prepared):
    config, files, placed, new, gone = prepared
    source = Path(source)
    output.mkdir()
    for name, docs in placed.items():
        if files.get(name) == docs:
            shutil.copyfile(source / name, output / name)
        else:
            (output / name).write_text(yaml.safe_dump_all(docs, sort_keys=False, allow_unicode=True, width=120))
    listed = [name for name in config["resources"] if name not in gone]
    resources = sorted(listed + new) if listed == sorted(listed) else listed + new
    (output / "kustomization.yaml").write_text(yaml.safe_dump({**config, "resources": resources}, sort_keys=False))


def check_output_location(output, scopes):
    if output.exists() or output.is_symlink():
        raise ValueError("output must be a new directory")
    resolved = output.resolve()
    if any(resolved.is_relative_to(Path(scope).resolve()) for scope in scopes):
        raise ValueError("write the prepared tree outside the source and GitOps trees")


def build_gitops(args, values, evidence):
    check_output_location(args.output, [ROOT / "infra/k8s", args.gitops_dir])
    trust = load_trust_ca(args.trust_ca) if args.trust_ca else None
    prepared = prepare_gitops(args.gitops_dir, args.environment, values, evidence, trust)
    write_gitops(args.gitops_dir, args.output, prepared)


def build_rollout(args, values, evidence):
    check_output_location(args.output, [ROOT / "infra/k8s"])
    with tempfile.TemporaryDirectory(dir=args.output.parent, prefix=".guardian-build-") as tmp:
        tree = Path(tmp) / "k8s"
        copy_gitops_inputs(ROOT, tree)
        if args.environment == "nchat-dev":
            subprocess.run(
                ["bash", "-ec", 'source "$1"; load_nchat_dev_topology "$2"', "topology",
                 ROOT / "scripts/deploy/nchat-dev/topology.sh", args.dev_topology], check=True,
            )
            shutil.copyfile(args.dev_topology, tree / "overlays" / DEV / "topology.env")
        prepare_overlays(tree, args.environment, values, evidence)
        check_prepared_overlays(tree, args.environment, evidence)
        tree.rename(args.output)


def run(args):
    values = load_profile(args.profile, args.environment)
    evidence = load_evidence(args, values)
    for image in ("HELPER_IMAGE", "FILE_IMAGE"):
        verify_registry_image(values[image], values["SOURCE_SHA"])
    if args.gitops_dir is not None:
        build_gitops(args, values, evidence)
    else:
        build_rollout(args, values, evidence)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--environment", choices=("nchat-dev", "nchat-prod"), required=True)
    parser.add_argument("--profile", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--dev-topology", type=Path)
    parser.add_argument("--storage-evidence", type=Path, help="RWO same-node qualification record (JSON)")
    parser.add_argument("--gitops-dir", type=Path, help="copy of k3s-dev/nchat-dev or k3s-producao/nchat-prod")
    parser.add_argument("--trust-ca", type=Path, help="public NIC-LABS CA used to emit the trust ConfigMaps")
    args = parser.parse_args()
    if args.environment == "nchat-dev" and args.dev_topology is None and args.gitops_dir is None:
        parser.error("--dev-topology is required for nchat-dev")
    try:
        run(args)
    except (AssertionError, OSError, ValueError, subprocess.SubprocessError, yaml.YAMLError) as exc:
        parser.exit(1, f"Guardian rollout refused: {exc}\n")


if __name__ == "__main__":
    main()
