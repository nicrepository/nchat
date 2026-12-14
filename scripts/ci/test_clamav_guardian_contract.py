"""Validate the file-service Guardian contract against rendered Kubernetes resources."""

import argparse
import hashlib
import ipaddress
import json
import re
import unittest
from contextlib import nullcontext
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

import yaml

ROOT = Path(__file__).resolve().parents[2]
COMPONENT = "app.kubernetes.io/component"
SLOT = "nchat.io/release-slot"
AGE = "FILE_MALWARE_SIGNATURE_MAX_AGE_SECONDS"
ADDRESS = "FILE_MALWARE_SCANNER_ADDRESS"
REQUIRED = "FILE_MALWARE_SCAN_REQUIRED"
TIMEOUT = "FILE_MALWARE_SCAN_TIMEOUT_SECONDS"
TLS_DIR = "FILE_MALWARE_GUARDIAN_TLS_DIR"
TLS_PEER = "FILE_MALWARE_GUARDIAN_TLS_PEER_DNS"
VERIFY_DIR = "FILE_MALWARE_RECEIPT_VERIFIER_TLS_DIR"
VERIFY_PEER = "FILE_MALWARE_RECEIPT_VERIFIER_TLS_PEER_DNS"
VERIFY_ADDRESS = "FILE_MALWARE_RECEIPT_VERIFIER_ADDRESS"
RECEIPTS = "FILE_MALWARE_SCAN_RECEIPTS_REQUIRED"
FILER_URL = "SEAWEEDFS_FILER_URL"
FILER_AUTH = "SEAWEEDFS_FILER_AUTH_DIR"
VERIFIER = "receipt-verifier"
SCAN_WORKER = "file-scan-worker"
PREVIEW_WORKER = "file-preview-worker"
CERT_FILES = {"ca.crt", "tls.crt", "tls.key"}
# The verified-snapshot spool budget (verified_object.go spoolBudgetBytes): four of the largest NCF1
# object (512 MiB upload), weighed in bytes since #1305 — the same worst case as the former four slots.
SNAPSHOT_MIN_BYTES = 4 * (512 * 1024**2 + (512 * 1024**2 // (64 * 1024) + 1) * 16 + 12)
# The API also spools one transcoded MP3 (MaxAudioOutputBytes, one conversion at a time) after the
# audio snapshot is released; kubelet keeps up to 3 x 10 MiB of container logs on the same disk.
AUDIO_SPOOL_BYTES = 50 * 1024**2
LOG_BYTES = 30 * 1024**2
SNAPSHOT_TMP_MIN_BYTES = -(-(SNAPSHOT_MIN_BYTES + AUDIO_SPOOL_BYTES) * 105 // 100)
SNAPSHOT_REQUEST_MIN_BYTES = SNAPSHOT_TMP_MIN_BYTES + LOG_BYTES
INTERNAL_ZONE = ".k3s.nic-labs.com"
FILER_SERVER_NAME = "SEAWEEDFS_FILER_TLS_SERVER_NAME"
PROD_POSTGRES_CIDR = "192.168.61.10/32"
REGISTRAR = "clamav-signature-registrar"
HOSTNAME = "kubernetes.io/hostname"
QUALIFICATION_ANNOTATION = "nchat.nicrepository.io/storage-qualification-sha256"
EVIDENCE_SCHEMA = "nchat.io/clamav-signature-storage-qualification/v1"
EVIDENCE_CHECKS = ("locking", "visibility", "atomicRename", "fsync", "recovery", "permissions")
EFFECTIVE_SETTINGS = {AGE, ADDRESS, REQUIRED, TIMEOUT, TLS_DIR, TLS_PEER, VERIFY_DIR, VERIFY_PEER,
                      VERIFY_ADDRESS, RECEIPTS, FILER_URL, FILER_AUTH, "FILE_BOOT_MODE", "SSL_CERT_FILE"}
APPROVAL = "nchat.nicrepository.io/policy-approval"
SCANNER = "clamav"
UPDATER = "clamav-signature-updater"
CLAIM = "clamav-signatures"
PORT = 3310
IMAGE = re.compile(
    r"(?:[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]+)?/)?"
    r"[a-z0-9]+(?:[._/-][a-z0-9]+)*(?::[\w][\w.-]{0,127})?@sha256:[a-f0-9]{64}",
    re.ASCII,
)
PLACEHOLDER = re.compile(r"__[A-Z][A-Z0-9_]*__")


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def read_render(path):
    with path.open() as stream:
        return [doc for doc in yaml.safe_load_all(stream) if doc is not None]


def resource(docs, kind, name):
    found = [doc for doc in docs if doc["kind"] == kind and doc["metadata"]["name"] == name]
    require(len(found) == 1, f"expected one {kind}/{name}, found {len(found)}")
    return found[0]


def named(items, name):
    found = [item for item in items if item.get("name") == name]
    require(len(found) == 1, f"expected one entry named {name}, found {len(found)}")
    return found[0]


def pod(workload):
    return workload["spec"]["template"]["spec"]


def container(workload, name):
    return named(pod(workload)["containers"], name)


def worker_settings(shared, workload):
    cfg = resource(shared, "ConfigMap", "nchat-config")
    require(cfg["metadata"]["namespace"] == workload["metadata"]["namespace"],
            "file worker and nchat-config must share a namespace")
    worker = container(workload, "file-service")
    result = {}
    for source in worker.get("envFrom", []):
        if ref := source.get("configMapRef"):
            values = resource(shared, "ConfigMap", ref["name"])["data"]
            result.update({source.get("prefix", "") + key: value for key, value in values.items()})
    for item in worker.get("env", []):
        if item["name"] in EFFECTIVE_SETTINGS:
            result[item["name"]] = env_value(item, shared)
    require(workload["spec"].get("replicas", 1) > 0, "file-service must have a running scan consumer")
    require(result.get("FILE_BOOT_MODE", "combined") in {"combined", "scan-worker"},
            "file-service must run a scan consumer")
    return result


def env_value(item, docs):
    if "value" in item:
        return item["value"]
    ref = item.get("valueFrom", {}).get("configMapKeyRef")
    require(ref is not None, f"{item['name']} must resolve from a literal or ConfigMap")
    return resource(docs, "ConfigMap", ref["name"])["data"].get(ref["key"], "")


def age_seconds(settings):
    age = settings.get(AGE, "")
    require(re.fullmatch(r"[0-9]{1,8}", age) and 0 < int(age) <= 31536000,
            f"{AGE} must be positive and at most 31536000 seconds")
    return int(age)


def flag(args, key):
    values = [arg.removeprefix(key) for arg in args if arg.startswith(key)]
    require(len(values) == 1, f"expected exactly one {key} argument")
    return values[0]


def verify_age_argument(docs, runtime, age, component):
    args = runtime.get("args", [])
    max_age = flag(args, "--max-age=")
    if max_age == f"$({AGE})s":
        max_age = env_value(named(runtime.get("env", []), AGE), docs) + "s"
    require(max_age == f"{age}s", f"{component} --max-age differs from file-service age")


def labels(workload):
    return workload["spec"]["template"]["metadata"]["labels"]


def matching_workloads(docs, selector):
    return [doc for doc in docs if doc["kind"] == "Deployment"
            and selector.items() <= labels(doc).items()]


def guardian_service(docs, settings):
    require(settings.get(REQUIRED) == "true", f"{REQUIRED} must be true")
    address = settings.get(ADDRESS, "")
    require(address == f"{SCANNER}:{PORT}",
            f"{ADDRESS} must use the private Guardian Service clamav:3310")
    service = resource(docs, "Service", SCANNER)
    spec = service["spec"]
    require(spec.get("type", "ClusterIP") == "ClusterIP" and not spec.get("externalIPs"),
            "Guardian Service must be private ClusterIP")
    port, = spec["ports"]
    require(port["port"] == PORT and port.get("protocol", "TCP") == "TCP"
            and port.get("appProtocol") == "https",
            "Guardian Service must publish its HTTPS API on port 3310")
    require(spec.get("selector") and SLOT not in spec["selector"],
            "Guardian Service needs a pod selector shared across release slots")
    selected = matching_workloads(docs, spec["selector"])
    guardian = resource(selected, "Deployment", SCANNER)
    require(len(selected) == 1 and SLOT not in labels(guardian),
            "Guardian Service selector must route exclusively to the Guardian")
    verify_namespace(docs, service, guardian)
    return guardian, port


def guardian_http(guardian, service_port):
    active = container(guardian, "clamav")
    require("--mode=serve" in active.get("args", []),
            "Service/clamav targets legacy clamd or lacks the HTTP Guardian")
    require(active["args"][0] == "/tools/clamav-signatures"
            and active.get("command") == ["/init-unprivileged"],
            "Guardian must execute the installed signature helper")
    require(all(arg.lstrip("-").partition("=")[0] != "isolated-synthetic-approved" for arg in active["args"]),
            "isolated synthetic approval is forbidden in an active overlay")
    verify_invocation(active, "serve")
    listener = [v for v in active["args"] if v.startswith("--listen=")]
    require(listener in ([], [f"--listen=:{PORT}"]), "Guardian must listen on port 3310")
    ports = [p for p in active.get("ports", []) if p["containerPort"] == PORT]
    require(len(ports) == 1 and service_port["targetPort"] in (PORT, ports[0]["name"]),
            "Guardian HTTP listener and Service targetPort must match")
    require(flag(active["args"], "--probe-port=") == "3311",
            "Guardian local probe port must be 3311")
    verify_probes(active, "/tools/clamav-signatures", ["--mode=probe"], "--probe-path=")


def verify_invocation(runtime, mode):
    args = runtime["args"]
    require(flag(args, "--mode=") == mode, f"signature helper must run in {mode} mode")
    defaults = {"--store": "/signatures", "--ack": "/ack", "--clamd-config": "/etc/clamav/clamd.conf"}
    allowed = {"--mode", "--max-age", *defaults}
    allowed.update({"--listen", "--probe-port"} if mode == "serve" else {"--mirror"})
    require(all(arg.partition("=")[0] in allowed and "=" in arg for arg in args[1:]),
            f"unsupported argument to signature helper in {mode} mode")
    for key, path in defaults.items():
        overrides = [arg for arg in args if arg.startswith(key + "=")]
        require(overrides in ([], [f"{key}={path}"]),
                f"{key} must point to the qualified mount {path}")


def verify_probes(active, binary, options, path_flag):
    for probe, path in (("startupProbe", "/readyz"), ("readinessProbe", "/readyz"),
                        ("livenessProbe", "/healthz")):
        command = active.get(probe, {}).get("exec", {}).get("command")
        if binary == "/service" and probe == "startupProbe":
            path = "/healthz"
        require(command == [binary, *options, path_flag + path],
                f"{probe} must use local exec {path} without a credential")


def verify_guardian_replica(guardian):
    require(guardian["spec"].get("replicas") == 1, "Guardian needs one active replica")
    require(guardian["spec"].get("strategy", {}).get("type") == "Recreate",
            "Guardian generations require a single Recreate consumer")


def pinned_image(image):
    return bool(IMAGE.fullmatch(image)) and ":latest@" not in image


def verify_installer(workload, runtime):
    spec = pod(workload)
    init = named(spec.get("initContainers", []), "install-guardian")
    require(init.get("args") == ["--mode=install"] and not init.get("command"),
            "installer must run the helper image entrypoint in install mode")
    require(pinned_image(init.get("image", "")) and
            re.search(r"^[^/]+[.:][^/]*/.+/clamav-signatures(?=[:@])", init["image"]),
            "helper image must have a valid registry reference and SHA-256 digest")
    require(pinned_image(runtime.get("image", "")) and re.match(r"^(?:docker\.io/)?clamav/clamav[:@]", runtime["image"]),
            "each ClamAV runtime image must have a valid SHA-256 digest")
    require(named(init["volumeMounts"], "tools")["mountPath"] == "/tools"
            and named(runtime["volumeMounts"], "tools") ==
            {"name": "tools", "mountPath": "/tools", "readOnly": True},
            "installer must copy the helper into the runtime's read-only tools mount")
    for c in (init, runtime):
        verify_container_security(c)
    return init["image"]


def verify_container_security(container_spec):
    require(all(container_spec.get("resources", {}).get(bound, {}).keys() >=
                {"cpu", "memory", "ephemeral-storage"} for bound in ("requests", "limits")),
            "installer and runtime require explicit CPU, memory and ephemeral storage budgets")
    security = container_spec.get("securityContext", {})
    require(security.get("allowPrivilegeEscalation") is False
            and security.get("readOnlyRootFilesystem") is True
            and "ALL" in security.get("capabilities", {}).get("drop", [])
            and not security.get("capabilities", {}).get("add"),
            "ClamAV containers require a read-only rootfs, dropped capabilities and no escalation")


def verify_account(docs, workload, expected):
    spec = pod(workload)
    require(not spec.get("hostNetwork"), "ClamAV workloads must use the pod network")
    require(spec.get("serviceAccountName") == expected
            and spec.get("automountServiceAccountToken") is False,
            f"workload must use ServiceAccount/{expected} without an API token")
    account = resource(docs, "ServiceAccount", expected)
    verify_namespace(docs, account)
    require(account.get("automountServiceAccountToken") is False,
            f"ServiceAccount/{expected} must disable API token mounting")
    require(all(spec.get("securityContext", {}).get(key) == value
                for key, value in {"runAsUser": 100, "runAsGroup": 101, "fsGroup": 101,
                                   "runAsNonRoot": True, "seccompProfile": {"type": "RuntimeDefault"}}.items()),
            "ClamAV installer, updater and consumer must share UID/GID 100:101")


def verify_mount(workload, runtime, name, path, readonly=False, subpath=None):
    source = named(pod(workload).get("volumes", []), name).get("persistentVolumeClaim", {})
    mount = named(runtime.get("volumeMounts", []), name)
    require(source.get("claimName") == CLAIM and mount.get("mountPath") == path
            and mount.get("subPath") == subpath
            and bool(source.get("readOnly") or mount.get("readOnly")) == readonly,
            f"{name} must mount the shared claim at {path} with the required access")


def san(role, ns):
    return f"{role}.{ns}{INTERNAL_ZONE}"


EVIDENCE_FIELDS = {"schema", "environment", "node", "storageClass", "accessMode", "filesystem", "uid", "gid",
                   "fsGroup", "pods", "checks", "executedAt", "operator", "logSha256"}
WORKLOAD_KINDS = {"Deployment", "StatefulSet", "CronJob", "Job", "DaemonSet"}
GUARDIAN_COMPONENTS = {"clamav", "clamav-updater", REGISTRAR, "receipt-verifier", "file-scan-worker",
                       "file-preview-worker"}


def load_storage_evidence(path, ns, storage_class):
    """Load the Operation 1 RWO qualification record; never trust a partial or foreign one."""
    path = Path(path)
    if path.is_symlink() or not path.is_file():
        raise ValueError("storage evidence must be a regular file")
    raw = path.read_bytes()
    record = json.loads(raw)
    if not isinstance(record, dict) or set(record) != EVIDENCE_FIELDS:
        raise ValueError("storage evidence has missing or unknown fields")
    for field, accepted in evidence_rules(ns, storage_class).items():
        if not accepted(record[field]):
            raise ValueError(f"storage evidence field {field} does not prove the RWO premises")
    return record | {"sha256": hashlib.sha256(raw).hexdigest()}


def exact(expected):
    return lambda value: type(value) is type(expected) and value == expected


def text(pattern):
    return lambda value: isinstance(value, str) and re.fullmatch(pattern, value) is not None


def evidence_rules(ns, storage_class):
    return {
        "schema": exact(EVIDENCE_SCHEMA), "environment": exact(ns), "storageClass": exact(storage_class),
        "accessMode": exact("ReadWriteOnce"), "uid": exact(100), "gid": exact(101), "fsGroup": exact(101),
        "node": text(r"[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?"), "filesystem": text(r"[a-z0-9]{2,16}"),
        "operator": text(r"[A-Za-z0-9][A-Za-z0-9 ._@/-]{0,127}"), "logSha256": text(r"[a-f0-9]{64}"),
        "checks": exact(dict.fromkeys(EVIDENCE_CHECKS, "passed")),
        "pods": same_node_pods, "executedAt": past_timestamp,
    }


def same_node_pods(value):
    return (isinstance(value, dict) and value.get("sameNode") is True and value.get("concurrentMount") is True
            and isinstance(value.get("writer"), str) and isinstance(value.get("readers"), list)
            and bool(value["readers"]))


def past_timestamp(value):
    try:
        moment = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return False
    return moment.tzinfo is not None and moment <= datetime.now(timezone.utc)


def pod_template(doc):
    workload = doc["spec"]["jobTemplate"] if doc["kind"] == "CronJob" else doc
    return workload["spec"]["template"]


def claim_consumers(docs):
    return [doc for doc in docs if doc["kind"] in WORKLOAD_KINDS
            and any(volume.get("persistentVolumeClaim", {}).get("claimName") == CLAIM
                    for volume in pod_template(doc)["spec"].get("volumes", []))]


def verify_rwo_premises(docs, evidence):
    claim = resource(docs, "PersistentVolumeClaim", CLAIM)
    require(claim["spec"].get("accessModes") == ["ReadWriteOnce"],
            "ReadWriteOncePod or another mode forbids the Guardian, updater and registrar sharing the store")
    require(evidence is not None, "RWO signature storage requires qualified same-node evidence")
    require(claim["metadata"].get("annotations", {}).get(QUALIFICATION_ANNOTATION) == evidence["sha256"],
            "the claim must reference the evidence digest it was qualified with")
    require(claim["spec"].get("storageClassName") == evidence["storageClass"],
            "the claim must use the qualified StorageClass")
    require(claim["metadata"].get("namespace") == evidence["environment"],
            "the claim must live in the qualified namespace")
    for consumer in claim_consumers(docs):
        spec = pod_template(consumer)["spec"]
        require(spec.get("nodeSelector") == {HOSTNAME: evidence["node"]}
                and "nodeName" not in spec and "affinity" not in spec,
                f"{consumer['metadata']['name']} must run on the same node as the qualified RWO store")


def verify_storage(docs, guardian, job, evidence=None):
    claim = resource(docs, "PersistentVolumeClaim", CLAIM)
    verify_namespace(docs, claim)
    pvc = claim["spec"]
    storage_class = pvc.get("storageClassName", "")
    require(storage_class and pvc.get("volumeMode", "Filesystem") == "Filesystem"
            and pvc.get("resources", {}).get("requests", {}).get("storage"),
            "the signature store requires an explicit filesystem StorageClass and size")
    if pvc.get("accessModes") == ["ReadWriteMany"]:
        require(storage_class != "local-path",
                "the cross-pod candidate requires an explicit RWX filesystem StorageClass and size")
    else:
        verify_rwo_premises(docs, evidence)
    active = container(guardian, "clamav")
    verify_mount(guardian, active, "signatures", "/signatures", readonly=True)
    verify_mount(guardian, active, "acknowledgement", "/ack", subpath="ack")
    verify_mount(job, container(job, "freshclam"), "signatures", "/signatures")
    config = named(pod(guardian)["volumes"], "config")["configMap"]
    engine = resource(docs, "ConfigMap", config["name"])["data"].get("clamd.conf")
    require(engine == (ROOT / "infra/k8s/base/services/clamav/clamd.conf").read_text(),
            "Guardian must mount the versioned clamd configuration")
    mount = named(active["volumeMounts"], "config")
    require(mount.get("mountPath") == "/etc/clamav/clamd.conf"
            and mount.get("subPath") == "clamd.conf" and mount.get("readOnly") is True,
            "Guardian must read the versioned clamd configuration")


def updater_job(docs, guardian):
    cron = resource(docs, "CronJob", UPDATER)
    verify_namespace(docs, cron)
    spec = cron["spec"]
    require(spec.get("suspend", False) is False and spec.get("concurrencyPolicy") == "Forbid",
            "FreshClam updater must run and forbid concurrent scheduled jobs")
    approval = guardian["metadata"].get("annotations", {}).get(APPROVAL, "")
    config = resource(docs, "ConfigMap", "nchat-config")
    references = [obj["metadata"].get("annotations", {}).get(APPROVAL) for obj in (cron, config)]
    require(approval and references == [approval, approval],
            "Guardian, updater and nchat-config must point to the same policy approval reference")
    return spec["jobTemplate"]


def namespace(docs):
    return resource(docs, "ConfigMap", "nchat-config")["metadata"]["namespace"]


def verify_namespace(docs, *objects):
    expected = namespace(docs)
    for obj in objects:
        require(obj["metadata"].get("namespace") == expected,
                f"{obj['kind']}/{obj['metadata']['name']} must be in {expected}")


def effective_policy(docs, workload, direction):
    expected = namespace(docs)
    policies = [doc["spec"] for doc in docs if doc["kind"] == "NetworkPolicy"
                and doc["metadata"].get("namespace") == expected
                and selector_matches(doc["spec"]["podSelector"], labels(workload))
                and governs(doc["spec"], direction)]
    require(policies, f"{direction} NetworkPolicy must isolate {labels(workload)[COMPONENT]}")
    return [rule for policy in policies for rule in policy.get(direction, [])]


def governs(policy, direction):
    defaults = ["Ingress"]
    if policy.get("egress"):
        defaults.append("Egress")
    return direction.title() in policy.get("policyTypes", defaults)


def selector_matches(selector, pod_labels):
    return selector.get("matchLabels", {}).items() <= pod_labels.items() and all(
        expression_matches(rule, pod_labels) for rule in selector.get("matchExpressions", []))


def expression_matches(rule, pod_labels):
    key = rule["key"]
    operator = rule["operator"]
    if operator == "In":
        return pod_labels.get(key) in rule["values"]
    if operator == "NotIn":
        return pod_labels.get(key) not in rule["values"]
    if operator == "Exists":
        return key in pod_labels
    require(operator == "DoesNotExist", "unexpected NetworkPolicy selector operator")
    return key not in pod_labels


def verify_worker_access(docs, worker):
    peer = {"podSelector": {"matchLabels": {COMPONENT: SCANNER}}}
    port = {"port": PORT, "protocol": "TCP"}
    require({"to": [peer], "ports": [port]} in effective_policy(docs, worker, "egress"),
            "file worker needs explicit TCP egress to the Guardian Service pods")


def verify_guardian_network(docs, guardian):
    worker = pod_peer(SCAN_WORKER)
    expected = {"from": [worker], "ports": [{"port": PORT, "protocol": "TCP"}]}
    ingress = effective_policy(docs, guardian, "ingress")
    require(ingress and all(rule == expected for rule in ingress),
            "Guardian ingress must allow only same-namespace scan workers on 3310")
    require(not effective_policy(docs, guardian, "egress"), "Guardian must have no egress")


def verify_updater_network(docs, job):
    policy = resource(docs, "NetworkPolicy", "clamav-updater-isolation")
    verify_namespace(docs, policy)
    require(not effective_policy(docs, job, "ingress"), "updater must have no ingress")
    rules = effective_policy(docs, job, "egress")
    require(len(rules) == 2, "updater must have exactly the DNS and mirror egress rules")
    dns_peer = {"namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "kube-system"}},
                "podSelector": {"matchLabels": {"k8s-app": "kube-dns"}}}
    dns = [rule for rule in rules if rule.get("to") == [dns_peer]]
    require(len(dns) == 1 and sorted((p["port"], p["protocol"]) for p in dns[0]["ports"])
            == [(53, "TCP"), (53, "UDP")], "updater DNS must go only to kube-dns on TCP/UDP 53")
    mirror, = [rule for rule in rules if rule not in dns]
    require(mirror.get("ports") == [{"port": 443, "protocol": "TCP"}],
            "updater mirror egress must use TCP 443")
    peer, = mirror["to"]
    cidr = peer.get("ipBlock", {}).get("cidr", "")
    require(cidr and ipaddress.ip_network(cidr).num_addresses == 1,
            "updater mirror egress requires one explicit mirror host IP")


def verify_resources(docs, guardian, evidence=None):
    require(not PLACEHOLDER.search(yaml.safe_dump_all(docs)), "unresolved placeholder in render")
    verify_guardian_replica(guardian)
    active = container(guardian, "clamav")
    job = updater_job(docs, guardian)
    freshclam = container(job, "freshclam")
    require(freshclam.get("command") == ["/init-unprivileged"]
            and freshclam.get("args", [])[:2] == ["/tools/clamav-signatures", "--mode=update"],
            "updater must start the FreshClam signature helper")
    verify_invocation(freshclam, "update")
    require(verify_installer(guardian, active) == verify_installer(job, freshclam)
            and active["image"] == freshclam["image"],
            "Guardian and updater must use identical helper and engine digests")
    verify_account(docs, guardian, "clamav-consumer")
    verify_account(docs, job, "clamav-updater")
    verify_storage(docs, guardian, job, evidence)
    verify_guardian_network(docs, guardian)
    verify_updater_network(docs, job)


def verify_updater_policy(docs, guardian, age):
    job = updater_job(docs, guardian)
    freshclam = container(job, "freshclam")
    verify_age_argument(docs, freshclam, age, "updater")
    mirror = flag(freshclam["args"], "--mirror=")
    require(re.fullmatch(r"https://[A-Za-z0-9.-]+(?::443)?(?:/[A-Za-z0-9_/-]*)?", mirror),
            "updater requires an explicit HTTPS mirror on 443")
    ca = mounted_volume(job, freshclam, "/mirror-trust").get("configMap", {})
    require(runtime_settings(freshclam).get("CURL_CA_BUNDLE") == "/mirror-trust/ca.crt"
            and ca.get("name") == "nchat-clamav-mirror-trust" and not ca.get("optional")
            and ca.get("items") == [{"key": "ca.crt", "path": "ca.crt"}],
            "updater requires the approved mirror trust bundle")
    host = urlsplit(mirror).hostname
    require(host != "clamav.net" and not host.endswith(".clamav.net"),
            "current updater requires a private mirror serving complete CVDs")


def verify_slots(shared, slots):
    stable = resource(shared, "Service", "file-service")
    require(stable["spec"]["selector"].get(SLOT) == "blue", "shared stable selector must retain blue bootstrap")
    service_labels = {k: v for k, v in stable["spec"]["selector"].items() if k != SLOT}
    for slot, docs in slots.items():
        name = f"file-service-{slot}"
        worker = resource(docs, "Deployment", name)
        selector = resource(docs, "Service", name)["spec"]["selector"]
        require(selector == {**service_labels, SLOT: slot} and selector.items() <= labels(worker).items(),
                f"{slot} file-service Service must continue to select only its own slot")
        require(not any(belongs_to_scanner(doc) for doc in docs),
                f"{slot} must leave scanner workloads and configuration in shared")
        require({"configMapRef": {"name": "nchat-config"}} in container(worker, "file-service")["envFrom"],
                f"{slot} must consume the shared nchat-config")


def belongs_to_scanner(doc):
    metadata = doc["metadata"]
    if metadata["name"] in {SCANNER, UPDATER, CLAIM, VERIFIER, SCAN_WORKER, PREVIEW_WORKER, "nchat-config"}:
        return True
    if doc["kind"] == "Deployment":
        return labels(doc).get(COMPONENT) in {SCANNER, VERIFIER, SCAN_WORKER, PREVIEW_WORKER}
    if doc["kind"] == "CronJob":
        return labels(doc["spec"]["jobTemplate"]).get(COMPONENT) == "clamav-updater"
    return metadata.get("labels", {}).get(COMPONENT) in {SCANNER, "clamav-updater"}


def verify_capacity_source_contract():
    """The snapshot formula holds only while these code limits stay as measured."""
    sources = {
        "services/file-service/internal/service/verified_object.go":
            r"spoolBudgetBytes = 4 \* crypto\.CiphertextSize\(domain\.MaxMaxUploadBytes\)",
        "libs/go/platform/uploadpolicy/uploadpolicy.go": r"MaxMaxUploadBytes(?: int64)? = 512 << 20",
        "services/file-service/internal/converter/client.go": r"MaxAudioOutputBytes = 50 << 20",
        "services/file-service/internal/service/audio_transcode.go": r"const audioConversionConcurrency = 1",
    }
    for path, pattern in sources.items():
        require(re.search(pattern, (ROOT / path).read_text()),
                f"{path} changed a limit the snapshot capacity formula depends on")


def verify_source_contract():
    app = (ROOT / "services/file-service/internal/app/app.go").read_text()
    scanner = (ROOT / "services/file-service/internal/scanner/guarded.go").read_text()
    guard = (ROOT / "services/file-service/internal/signatureguard/handler.go").read_text()
    cmd = (ROOT / "services/file-service/cmd/clamav-signatures/main.go").read_text()
    require(re.search(r"func malwareScanner\([^}]+return scanner\.NewGuarded\(", app),
            "file-service scanner constructor changed; update the deploy contract")
    require('return newGuarded(address, timeout, maxAge, "https", options)' in scanner
            and 'Path: "/scan"' in scanner and "identity.Client()" in scanner
            and "http.MethodPost" in scanner and "if maxAge <= 0" in scanner,
            "Guarded client HTTP/age contract changed")
    require('r.Method == http.MethodPost && r.URL.Path == "/scan"' in guard
            and 'case "/readyz":' in guard and 'case "/healthz":' in guard
            and 'flag.String("listen", ":3310"' in cmd,
            "Guardian HTTP paths or listener changed")


def runtime_settings(runtime):
    return {item["name"]: item.get("value", "") for item in runtime.get("env", [])}


def exact_dns(peer):
    return re.fullmatch(r"[a-z0-9]+(?:[.-][a-z0-9]+)*\.nic-labs\.com", peer)


def mounted_volume(workload, runtime, directory):
    mounts = [mount for mount in runtime.get("volumeMounts", []) if mount["mountPath"] == directory]
    require(len(mounts) == 1, f"exactly one TLS identity mount or Secret mount must match {directory}")
    mount = mounts[0]
    require(mount.get("readOnly") is True and not mount.get("subPath") and not mount.get("subPathExpr"),
            "credential mount must be read-only and support rotation")
    return named(pod(workload).get("volumes", []), mount["name"])


def verify_secret_mount(workload, runtime, path, name, keys):
    volume = mounted_volume(workload, runtime, path)
    source = volume.get("secret", {})
    require(source.get("secretName") == name and not source.get("optional"),
            f"{path} needs required Secret {name}")
    require(source.get("defaultMode") == 288 and
            {(item["key"], item["path"]) for item in source.get("items", [])} == {(k, k) for k in keys},
            f"{name} must expose exactly {sorted(keys)} with restricted permissions")


def verify_worker_identity(shared, worker):
    settings = worker_settings(shared, worker)
    directory, peer = settings.get(TLS_DIR, ""), settings.get(TLS_PEER, "")
    require(directory.startswith("/") and exact_dns(peer),
            "file worker needs a TLS mount path and exact Guardian DNS SAN")
    runtime = container(worker, "file-service")
    verify_secret_mount(worker, runtime, directory, "nchat-guardian-scanner-tls", CERT_FILES)


def verify_guardian_credentials(docs, guardian, scanner):
    runtime = container(guardian, "clamav")
    settings = runtime_settings(runtime)
    expected = worker_settings(docs, scanner)
    require(settings.get("CLAMAV_GUARDIAN_TLS_PEER_DNS") == san("scan-guardian", namespace(docs))
            and expected.get(TLS_PEER) == san("guardian", namespace(docs)),
            "Guardian and scan worker must use their exact declared DNS SANs")
    verify_secret_mount(guardian, runtime, settings.get("CLAMAV_GUARDIAN_TLS_DIR", ""),
                        "nchat-guardian-server-tls", CERT_FILES)
    verify_secret_mount(guardian, runtime, settings.get("CLAMAV_RECEIPT_KEY_DIR", ""),
                        "nchat-guardian-receipt-signer", {"key"})
    require(re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", settings.get("CLAMAV_RECEIPT_KID", "")) and
            re.fullmatch(r"[1-9][0-9]{0,8}", settings.get("CLAMAV_RECEIPT_EPOCH", "")),
            "Guardian requires an explicit Ed25519 key ID and positive policy epoch")


def pod_peer(component):
    return {"podSelector": {"matchLabels": {COMPONENT: component}}}


def pod_rule(direction, component, port):
    return {direction: [pod_peer(component)], "ports": [{"port": port, "protocol": "TCP"}]}


def dns_rule():
    return {"to": [{"namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "kube-system"}},
                    "podSelector": {"matchLabels": {"k8s-app": "kube-dns"}}}],
            "ports": [{"port": 53, "protocol": "TCP"}, {"port": 53, "protocol": "UDP"}]}


def rule_key(rule):
    return yaml.safe_dump({**rule, "ports": sorted(rule.get("ports", []), key=lambda p: p.get("protocol", ""))})


def verify_only_rules(actual, expected, label):
    require({rule_key(r) for r in actual} == {rule_key(r) for r in expected},
            f"{label} has missing or excessive effective NetworkPolicy rules")


def postgres_rule(ns):
    """Dev runs PostgreSQL in the cluster; production reaches only the dedicated VM on 5432."""
    if ns == "nchat-prod":
        return {"to": [{"ipBlock": {"cidr": PROD_POSTGRES_CIDR}}], "ports": [{"port": 5432, "protocol": "TCP"}]}
    return pod_rule("to", "postgres", 5432)


def verify_postgres_peer(docs, source):
    if namespace(docs) == "nchat-dev":
        verify_stateful_peer(docs, source, "postgres", 5432)


def verify_verifier_network(docs, verifier, scanner):
    ns = namespace(docs)
    verify_only_rules(effective_policy(docs, verifier, "ingress"),
                      [pod_rule("from", SCAN_WORKER, 8083)], "receipt-verifier ingress")
    verify_only_rules(effective_policy(docs, verifier, "egress"),
                      [dns_rule(), postgres_rule(ns)], "receipt-verifier egress")
    verify_only_rules(effective_policy(docs, scanner, "egress"),
                      [dns_rule(), pod_rule("to", VERIFIER, 8083), postgres_rule(ns),
                       pod_rule("to", "valkey", 6379), pod_rule("to", "seaweedfs", 8888),
                       pod_rule("to", SCANNER, PORT)], "scan worker egress to Guardian/verifier/data")
    verify_postgres_peer(docs, VERIFIER)
    verify_postgres_peer(docs, SCAN_WORKER)
    verify_stateful_peer(docs, SCAN_WORKER, "valkey", 6379)
    verify_stateful_peer(docs, SCAN_WORKER, "seaweedfs", 8888)


def verify_stateful_peer(docs, source, target, port):
    synthetic = {"spec": {"template": {"metadata": {"labels": {COMPONENT: target}}}}}
    rule = pod_rule("from", source, port)
    require(any(rule["ports"] == r.get("ports") and rule["from"][0] in r.get("from", [])
                for r in effective_policy(docs, synthetic, "ingress")),
            f"{target} requires explicit ingress from {source}")


def verify_verifier_service(docs, verifier):
    service = resource(docs, "Service", VERIFIER)
    verify_namespace(docs, service, verifier)
    spec = service["spec"]
    require(spec.get("type") == "ClusterIP" and not spec.get("externalIPs")
            and spec.get("ports") == [{"name": "https", "port": 8083, "targetPort": "https",
                                      "protocol": "TCP", "appProtocol": "https"}],
            "receipt-verifier must be a private HTTPS ClusterIP on 8083")
    require(spec.get("selector") == {COMPONENT: VERIFIER} and SLOT not in labels(verifier)
            and matching_workloads(docs, spec["selector"]) == [verifier],
            "receipt-verifier must select exactly one shared workload")
    other = [doc for doc in docs if doc["kind"] == "Service" and doc != service]
    require(not any(doc["spec"].get("selector") and
                    doc["spec"]["selector"].items() <= labels(verifier).items() for doc in other),
            "receipt-verifier must have only one private Service")
    routes = [doc for doc in docs if doc["kind"] in {"Ingress", "IngressRoute", "HTTPRoute", "TCPRoute", "IngressRouteTCP"}]
    require(not any(re.search(r":\s*receipt-verifier\s*(?:$|\n)", yaml.safe_dump(doc.get("spec", {})))
                    for doc in routes), "receipt-verifier must have no public route")


def verify_db_identity(runtime, suffix):
    env = named(runtime.get("env", []), "DATABASE_URL")
    ref = env.get("valueFrom", {}).get("secretKeyRef", {})
    require("value" not in env and ref.get("name") == f"nchat-file-db-{suffix}"
            and ref.get("key") == "DATABASE_URL" and not ref.get("optional"),
            f"{suffix} requires its dedicated PostgreSQL Secret")
    verify_no_secret_envfrom(runtime)


def verify_no_secret_envfrom(runtime):
    require(not any("secretRef" in src for src in runtime.get("envFrom", [])),
            "a generic Secret cannot be imported through envFrom")


def verify_verifier(docs, scanner):
    verifier = resource(docs, "Deployment", VERIFIER)
    verify_verifier_service(docs, verifier)
    runtime = container(verifier, VERIFIER)
    settings = runtime_settings(runtime)
    require(verifier["spec"].get("replicas", 0) > 0 and settings.get("FILE_BOOT_MODE") == VERIFIER
            and runtime.get("command") == ["/service"] and not runtime.get("args"),
            "receipt-verifier must run the isolated /service boot mode")
    require(pinned_image(runtime["image"]) and "/file-service@" in runtime["image"],
            "receipt-verifier must pin the file-service image by digest")
    verify_container_security(runtime)
    verify_verifier_account(docs, verifier)
    verify_db_identity(runtime, "verifier")
    require(settings.get(VERIFY_PEER) == san("scan-verifier", namespace(docs)),
            "receipt-verifier must expect the exact scanner DNS SAN")
    verify_postgres_trust(verifier, runtime, settings)
    require({e["name"] for e in runtime["env"]} == {
        "FILE_BOOT_MODE", "PORT", VERIFY_DIR, VERIFY_PEER, "DATABASE_URL", "PGSSLMODE", "PGSSLROOTCERT"}
            and settings.get("PORT") == "8083" and not runtime.get("envFrom"),
            "receipt-verifier must receive only its boot, port, TLS, and SQL settings")
    verify_secret_mount(verifier, runtime, settings.get(VERIFY_DIR, ""), "nchat-verifier-server-tls", CERT_FILES)
    verify_probes(runtime, "/service", [], "--receipt-probe=")
    verify_verifier_network(docs, verifier, scanner)
    return verifier


def verify_postgres_trust(verifier, runtime, settings):
    ca = mounted_volume(verifier, runtime, "/pg-trust").get("configMap", {})
    require(settings.get("PGSSLMODE") == "verify-full" and settings.get("PGSSLROOTCERT") == "/pg-trust/ca.crt"
            and ca.get("name") == "nchat-receipt-postgres-trust" and not ca.get("optional")
            and ca.get("items") == [{"key": "ca.crt", "path": "ca.crt"}],
            "receipt workload requires authenticated PostgreSQL TLS with approved CA")


def verify_verifier_account(docs, verifier):
    spec = pod(verifier)
    account = resource(docs, "ServiceAccount", "nchat-receipt-verifier")
    require(spec.get("serviceAccountName") == account["metadata"]["name"]
            and spec.get("automountServiceAccountToken") is False
            and account.get("automountServiceAccountToken") is False and not spec.get("hostNetwork"),
            "receipt-verifier requires a dedicated zero-token ServiceAccount")
    security = spec.get("securityContext", {})
    require(security.get("runAsNonRoot") is True and security.get("runAsUser", 0) > 0
            and security.get("seccompProfile", {}).get("type") == "RuntimeDefault"
            and len(spec.get("containers", [])) == 1 and not spec.get("initContainers"),
            "receipt-verifier requires a single non-root container and RuntimeDefault seccomp")
    resources = container(verifier, VERIFIER).get("resources", {})
    require(all(set(resources.get(bound, {})) == {"cpu", "memory", "ephemeral-storage"}
                and all(re.fullmatch(r"[1-9][0-9]*(m|Ki|Mi|Gi)?", str(v))
                        for v in resources[bound].values()) for bound in ("requests", "limits")),
            "receipt-verifier requires positive CPU, memory and ephemeral-storage requests and limits")


def verify_scanner(docs, scanner):
    runtime = container(scanner, "file-service")
    settings = worker_settings(docs, scanner)
    require(settings.get("FILE_BOOT_MODE") == "scan-worker" and settings.get(RECEIPTS) == "true"
            and settings.get(VERIFY_ADDRESS) == "receipt-verifier:8083",
            "scanner requires isolated scan-worker mode, Ed25519 receipts and the private verifier")
    require(settings.get(VERIFY_PEER) == san("receipt-verifier", namespace(docs)),
            "scanner must expect the exact receipt-verifier DNS SAN")
    verify_secret_mount(scanner, runtime, settings.get(VERIFY_DIR, ""),
                        "nchat-verifier-scanner-tls", CERT_FILES)
    verify_db_identity(runtime, "scanner")
    verify_postgres_trust(scanner, runtime, runtime_settings(runtime))
    require(pinned_image(runtime["image"]) and "/file-service@" in runtime["image"],
            "scanner must pin a compatible file-service image by digest")
    verify_filer_client(docs, scanner, "scanner")


def filer_service(namespace_name):
    return "seaweedfs" if namespace_name == "nchat-dev" else "seaweedfs-filer"


def verify_filer_client(docs, workload, role):
    runtime = container(workload, "file-service")
    settings = runtime_settings(runtime)
    verify_filer_endpoint(settings, namespace(docs), role)
    volume = mounted_volume(workload, runtime, settings.get(FILER_AUTH, ""))
    sources = volume.get("projected", {}).get("sources", [])
    expected = {"nchat-filer-read"}
    if role != "scanner":
        expected.add("nchat-filer-write")
    require({x.get("secret", {}).get("name") for x in sources} == expected,
            f"{role} must receive only the allowed Filer read/write Secrets")
    require(all(valid_filer_key(src["secret"]) for src in sources),
            "Filer credentials must explicitly project only the required key")
    trust = mounted_volume(workload, runtime, "/filer-trust").get("configMap", {})
    require(settings.get("SSL_CERT_FILE") == "/filer-trust/ca.crt" and trust.get("name") == "nchat-filer-trust"
            and not trust.get("optional") and trust.get("items") == [{"key": "ca.crt", "path": "ca.crt"}],
            "Filer HTTPS needs an explicitly mounted, required trust bundle")
    if role != "scanner":
        verify_snapshot_budget(workload, runtime)


def verify_filer_endpoint(settings, ns, role):
    """Dial the internal Service, verify the certificate as the internal-CA name (application contract v1)."""
    endpoint = urlsplit(settings.get(FILER_URL, ""))
    require(endpoint.scheme == "https" and endpoint.hostname == f"{filer_service(ns)}.{ns}.svc" and
            endpoint.port == 8888 and not endpoint.username and endpoint.path in {"", "/"}
            and not endpoint.query and not endpoint.fragment,
            "Filer requires an explicit HTTPS endpoint on 8888")
    require(settings.get(FILER_SERVER_NAME) == san("seaweedfs", ns),
            f"{role} must verify the Filer certificate as {san('seaweedfs', ns)}")


def valid_filer_key(secret):
    key = "read.key" if secret["name"] == "nchat-filer-read" else "write.key"
    return not secret.get("optional") and secret.get("items") == [{"key": key, "path": key}]


def quantity_bytes(raw):
    parsed = re.fullmatch(r"([0-9]+)(Ki|Mi|Gi)?", raw)
    require(parsed is not None, "snapshot budget must be an integer byte or binary quantity")
    return int(parsed[1]) * {None: 1, "Ki": 1024, "Mi": 1024**2, "Gi": 1024**3}[parsed[2]]


def verify_filer_backend(docs):
    workload = resource(docs, "StatefulSet", "seaweedfs")
    runtime = container(workload, "seaweedfs")
    ns = workload["metadata"]["namespace"]
    service = resource(docs, "Service", filer_service(ns))
    ports = service["spec"]["ports"]
    require(service["spec"]["selector"].items() <= labels(workload).items()
            and any(port["port"] == 8888 and port["targetPort"] == "filer" for port in ports),
            "Filer endpoint must reach the actual stateful Pod on 8888")
    verify_secret_mount(workload, runtime, "/etc/seaweedfs", "nchat-seaweed-filer-security", {"security.toml"})
    verify_secret_mount(workload, runtime, "/filer-tls", "nchat-seaweed-filer-tls", {"tls.crt", "tls.key"})
    require(pinned_image(runtime["image"]), "SeaweedFS must use its qualified digest")
    verify_credential_ownership(docs)
    # Master /readyz turns 200 before the Filer serves data; only the unauthenticated Filer /healthz is valid.
    probe = runtime.get("readinessProbe", {}).get("httpGet", {})
    require(probe.get("path") == "/healthz" and probe.get("port") == "filer" and probe.get("scheme") == "HTTPS"
            and "httpHeaders" not in probe,
            "Filer readiness must be the unauthenticated HTTPS /healthz of the filer port")


def verify_snapshot_budget(workload, runtime):
    tmp = named(pod(workload).get("volumes", []), "tmp").get("emptyDir", {})
    budget = quantity_bytes(tmp.get("sizeLimit", "0"))
    requested = quantity_bytes(runtime["resources"]["requests"].get("ephemeral-storage", "0"))
    limit = quantity_bytes(runtime["resources"]["limits"].get("ephemeral-storage", "0"))
    require(tmp.get("medium", "") != "Memory" and SNAPSHOT_TMP_MIN_BYTES <= budget
            and budget + LOG_BYTES <= requested <= limit,
            "snapshot capacity must reserve four maximum NCF1 originals, the audio spool, a 5% margin "
            "and container logs in disk-backed /tmp")


def verify_api(docs, workload):
    runtime = container(workload, "file-service")
    settings = runtime_settings(runtime)
    require(workload["spec"].get("replicas", 0) > 0 and settings.get("FILE_BOOT_MODE") == "api"
            and settings.get(RECEIPTS) == "true",
            "File API must use isolated ingest with authoritative digest")
    verify_db_identity(runtime, "ingest")
    verify_postgres_trust(workload, runtime, settings)
    verify_filer_client(docs, workload, "ingest")


def verify_credential_ownership(docs):
    allowed = {
        "nchat-file-db-verifier": {VERIFIER},
        "nchat-file-db-scanner": {SCAN_WORKER},
        "nchat-file-db-ingest": {"file"},
        "nchat-file-db-preview": {PREVIEW_WORKER},
        "nchat-file-db-registrar": {REGISTRAR},
        "nchat-guardian-receipt-signer": {SCANNER},
        "nchat-guardian-server-tls": {SCANNER},
        "nchat-verifier-server-tls": {VERIFIER},
        "nchat-guardian-scanner-tls": {SCAN_WORKER},
        "nchat-verifier-scanner-tls": {SCAN_WORKER},
        "nchat-seaweed-filer-security": {"seaweedfs"},
        "nchat-seaweed-filer-tls": {"seaweedfs"},
        "nchat-filer-write": {"file", PREVIEW_WORKER},
        "nchat-filer-read": {"file", PREVIEW_WORKER, SCAN_WORKER},
    }
    for doc in docs:
        require(not (doc["kind"] == "Secret" and doc["metadata"]["name"] in allowed
                     and (doc.get("data") or doc.get("stringData"))),
                "credential bytes must come from approved provisioning outside the render")
    for doc in (d for d in docs if d["kind"] in {"Deployment", "CronJob", "StatefulSet", "DaemonSet", "Job"}):
        workload = doc["spec"]["jobTemplate"] if doc["kind"] == "CronJob" else doc
        owner = labels(workload).get(COMPONENT)
        for name in secret_references(pod(workload)) & allowed.keys():
            require(owner in allowed[name], f"credential {name} mounted by unauthorized component {owner}")


def secret_references(value):
    if isinstance(value, list):
        return set().union(*(secret_references(child) for child in value))
    if not isinstance(value, dict):
        return set()
    names = {value["secretName"]} if "secretName" in value else set()
    names.update(v["name"] for k, v in value.items()
                 if k in {"secretRef", "secretKeyRef", "secret"} and isinstance(v, dict) and "name" in v)
    return names | set().union(*(secret_references(child) for child in value.values()))


def snapshot_surge(spec):
    strategy = spec.get("strategy", {})
    if strategy.get("type") == "Recreate":
        return 0
    surge = str(strategy.get("rollingUpdate", {}).get("maxSurge", "25%"))
    if surge.endswith("%"):
        return (int(surge[:-1]) * spec.get("replicas", 1) + 99) // 100
    return int(surge)


def limitrange_defaults(docs):
    """Ephemeral defaults a LimitRange injects into containers that declare none."""
    defaults = {}
    for doc in (d for d in docs if d["kind"] == "LimitRange"):
        for item in (i for i in doc["spec"].get("limits", []) if i.get("type") == "Container"):
            for key, field in (("request", "defaultRequest"), ("limit", "default")):
                if "ephemeral-storage" in item.get(field, {}):
                    defaults[key] = quantity_bytes(item[field]["ephemeral-storage"])
    return defaults


def container_ephemeral(spec, defaults):
    resources = spec.get("resources", {})
    limit = resources.get("limits", {}).get("ephemeral-storage")
    limit = quantity_bytes(limit) if limit else defaults.get("limit")
    request = resources.get("requests", {}).get("ephemeral-storage")
    if request:
        return quantity_bytes(request), limit
    explicit = resources.get("limits", {}).get("ephemeral-storage")
    return (quantity_bytes(explicit) if explicit else defaults.get("request", 0)), limit


def pod_ephemeral(workload, defaults):
    """(request, limit) the quota charges for one Pod: init containers count as max, never as a sum."""
    spec = pod_template(workload)["spec"]
    apps = [container_ephemeral(c, defaults) for c in spec.get("containers", [])]
    inits = [container_ephemeral(c, defaults) for c in spec.get("initContainers", [])]
    request = max([sum(r for r, _ in apps), *(r for r, _ in inits)])
    if any(limit is None for _, limit in apps + inits):
        return request, None
    return request, max([sum(lim for _, lim in apps), *(lim for _, lim in inits)])


def pod_count(workload, factor):
    if workload["kind"] == "CronJob":
        return 1
    slotted = SLOT in pod_template(workload)["metadata"].get("labels", {})
    return workload["spec"].get("replicas", 1) * (factor if slotted else 1)


def slot_of(workload):
    return pod_template(workload)["metadata"].get("labels", {}).get(SLOT)


def ephemeral_peak(workloads, defaults):
    """Namespace peak at a Blue/Green cutover: both colours full, shared surges and one colour rolling.

    A GitOps tree holding one colour is doubled, since the release adds the other one beside it.
    Returns (requests, limits); limits is None when any container has no limit at all.
    """
    slots = {slot_of(w) for w in workloads} - {None}
    factor = 2 if len(slots) == 1 else 1
    charges = [(w, pod_ephemeral(w, defaults)) for w in workloads]
    requests = peak([(w, charge[0]) for w, charge in charges], slots, factor)
    if any(charge[1] is None for _, charge in charges):
        return requests, None
    return requests, peak([(w, charge[1]) for w, charge in charges], slots, factor)


def peak(charged, slots, factor):
    steady = sum(pod_count(w, factor) * value for w, value in charged)
    surges = [(slot_of(w), snapshot_surge(w["spec"]) * value) for w, value in charged if w["kind"] == "Deployment"]
    shared = sum(value for slot, value in surges if slot is None)
    rolling = max([sum(v for s, v in surges if s == slot) for slot in slots] or [0])
    return steady + shared + rolling


def verify_disk_headroom(workload):
    """A container limit below its own disk-backed scratch evicts the Pod before sizeLimit ever applies."""
    spec = pod_template(workload)["spec"]
    scratch = 0
    for volume in (v["emptyDir"] for v in spec.get("volumes", []) if "emptyDir" in v):
        if volume.get("medium") != "Memory":
            require(volume.get("sizeLimit"), f"{workload['metadata']['name']} has an unbounded emptyDir")
            scratch += quantity_bytes(volume["sizeLimit"])
    _, limit = pod_ephemeral(workload, {})
    require(limit is None or limit >= scratch + LOG_BYTES,
            f"{workload['metadata']['name']} ephemeral limit is below its own scratch volumes plus logs")


def verify_snapshot_quota(docs, workloads):
    ns = namespace(docs)
    hard = resource(docs, "ResourceQuota", f"{ns}-quota")["spec"]["hard"]
    require("requests.ephemeral-storage" in hard, "snapshot rollout requires a namespace ephemeral-storage quota")
    defaults = limitrange_defaults(docs)
    needed = {"request", "limit"} if "limits.ephemeral-storage" in hard else {"request"}
    require(needed <= defaults.keys(),
            "a LimitRange must default ephemeral-storage so undeclared Pods are not charged as zero")
    unique = list({(w["kind"], w["metadata"]["name"]): w for w in workloads}.values())
    requests, limits = ephemeral_peak(unique, defaults)
    require(quantity_bytes(hard["requests.ephemeral-storage"]) >= requests,
            "namespace ephemeral quota cannot fit the API and preview snapshot Pods with one rollout surge")
    if "limits.ephemeral-storage" in hard:
        require(quantity_bytes(hard["limits.ephemeral-storage"]) >= limits,
                "namespace ephemeral limits quota cannot fit the Blue/Green peak")


def verify_preview(docs, preview, scanner):
    runtime = container(preview, "file-service")
    require(preview["spec"].get("replicas", 0) > 0 and runtime_settings(runtime).get("FILE_BOOT_MODE") == "preview-worker",
            "preview requires a running isolated preview-worker")
    require(runtime["image"] == container(scanner, "file-service")["image"],
            "preview and scanner must use the same platform digest")
    verify_db_identity(runtime, "preview")
    verify_postgres_trust(preview, runtime, runtime_settings(runtime))
    verify_filer_client(docs, preview, "preview")
    peers = (("seaweedfs", 8888), ("document-converter", 8089))
    verify_only_rules(effective_policy(docs, preview, "egress"),
                      [dns_rule(), postgres_rule(namespace(docs)), *(pod_rule("to", target, port) for target, port in peers)],
                      "preview worker egress")
    verify_postgres_peer(docs, PREVIEW_WORKER)
    for target, port in peers:
        verify_stateful_peer(docs, PREVIEW_WORKER, target, port)


def verify_registrar(docs):
    """The generation registrar: its own SQL login, no ingress, egress to PostgreSQL and DNS only."""
    found = [doc for doc in docs if doc["kind"] == "CronJob"
             and labels(doc["spec"]["jobTemplate"]).get(COMPONENT) == REGISTRAR]
    require(len(found) == 1, f"expected one CronJob labelled {COMPONENT}={REGISTRAR}, found {len(found)}")
    job = found[0]["spec"]["jobTemplate"]
    runtimes = pod(job)["containers"]
    require(len(runtimes) == 1, "registrar must run a single container")
    verify_db_identity(runtimes[0], "registrar")
    require(not pod(job).get("hostNetwork") and pod(job).get("automountServiceAccountToken") is False,
            "registrar requires the pod network and no API token")
    store = {v["name"]: v.get("persistentVolumeClaim", {}) for v in pod(job).get("volumes", [])}
    for mount in runtimes[0].get("volumeMounts", []):
        source = store.get(mount["name"], {})
        require(source.get("claimName") != CLAIM or source.get("readOnly") is True or mount.get("readOnly") is True
                or mount.get("subPath") == "registrations",
                "registrar may only read the signature store and write its registrations")
    require(not effective_policy(docs, job, "ingress"), "registrar must have no ingress")
    verify_only_rules(effective_policy(docs, job, "egress"), [dns_rule(), postgres_rule(namespace(docs))],
                      "registrar egress")
    verify_postgres_peer(docs, REGISTRAR)


def only_peer(rule, component):
    return all(set(peer) == {"podSelector"} and peer["podSelector"] == {"matchLabels": {COMPONENT: component}}
               for peer in rule.get("from", []))


def verify_seaweed_exposure(docs):
    """JWT protects only Filer HTTP: clients reach 8888 and nothing else; SeaweedFS keeps self access."""
    seaweed = {"spec": {"template": {"metadata": {"labels": {COMPONENT: "seaweedfs"}}}}}
    for rule in effective_policy(docs, seaweed, "ingress"):
        if rule.get("from") and only_peer(rule, "seaweedfs"):
            continue
        sources = rule.get("from", [])
        require(sources and all(set(peer) == {"podSelector"} for peer in sources)
                and rule.get("ports") == [{"port": 8888, "protocol": "TCP"}],
                "SeaweedFS ingress must expose only the Filer 8888 to same-namespace clients")


def verify_secure_chain(docs, apps):
    require("$patch" not in yaml.safe_dump_all(docs + apps),
            "a strategic-merge directive leaked into the render; the API server would reject it")
    scanner = resource(docs, "Deployment", SCAN_WORKER)
    guardian = resource(docs, "Deployment", SCANNER)
    verify_scanner(docs, scanner)
    verify_guardian_credentials(docs, guardian, scanner)
    verifier = verify_verifier(docs, scanner)
    require(container(scanner, "file-service")["image"] == container(verifier, VERIFIER)["image"],
            "scanner and receipt-verifier must use the same platform release digest")
    preview = resource(docs, "Deployment", PREVIEW_WORKER)
    verify_preview(docs, preview, scanner)
    for api in apps:
        verify_api(docs, api)
    verify_registrar(docs)
    verify_seaweed_exposure(docs)
    for workload in (d for d in docs if d["kind"] in WORKLOAD_KINDS and labels(
            d["spec"]["jobTemplate"] if d["kind"] == "CronJob" else d).get(COMPONENT) in GUARDIAN_COMPONENTS):
        verify_disk_headroom(workload)
    for api in apps:
        verify_disk_headroom(api)
    workloads = [doc for doc in docs if doc["kind"] in WORKLOAD_KINDS - {"Job"}]
    verify_snapshot_quota(docs, [*workloads, *apps])
    verify_credential_ownership(docs + apps)


class ActiveContract(unittest.TestCase):
    def test_application_contract(self):
        verify_source_contract()
        verify_capacity_source_contract()

    def test_guardian_supports_active_mode(self):
        entrypoint = (ROOT / "services/file-service/cmd/clamav-signatures/main.go").read_text()
        serve = re.search(r'case "serve":(.*?)case "rollback":', entrypoint, re.DOTALL)
        require(serve is not None, "the Guardian serve mode changed; update the deploy contract")
        require(not re.search(r"if\s+!\*syntheticApproved\s*\{\s*return signatures\.ErrUntrusted", serve[1]),
                "Guardian serve mode requires isolated synthetic approval; SEC-B-002 blocks active startup")
        require("return serveWithReceipts(" in serve[1] and "signatureguard.ServeWithReceipts(" in entrypoint,
                "Guardian serve mode must use the authenticated receipt listener")

    def test_dev(self):
        api = resource(self.dev, "Deployment", "file-service")
        verify_overlay(self, self.dev, scan_consumers(self.dev, [api]), evidence=self.evidence.get("nchat-dev"))

    def test_prod(self):
        workers = [resource(docs, "Deployment", f"file-service-{slot}") for slot, docs in self.slots.items()]
        verify_overlay(self, self.shared, scan_consumers(self.shared, workers),
                       evidence=self.evidence.get("nchat-prod"))

    def test_active_worker_identities(self):
        workloads = [(self.dev, resource(self.dev, "Deployment", "file-service"))]
        workloads.extend((self.shared, resource(docs, "Deployment", f"file-service-{slot}"))
                         for slot, docs in self.slots.items())
        for shared, apis in ((self.dev, [workloads[0][1]]), (self.shared, [w for d, w in workloads[1:]])):
            with self.subTest(overlay=namespace(shared)):
                for worker in scan_consumers(shared, apis):
                    verify_worker_identity(shared, worker)

    def test_active_receipt_authority_and_worker(self):
        dev_api = resource(self.dev, "Deployment", "file-service")
        for docs, apps in ((self.dev, [dev_api]), (self.shared, [
            resource(slot_docs, "Deployment", f"file-service-{slot}")
            for slot, slot_docs in self.slots.items()
        ])):
            with self.subTest(overlay=namespace(docs)):
                verify_secure_chain(docs, apps)

    def test_stateful_filer(self):
        for docs in self.stateful:
            with self.subTest(namespace=resource(docs, "StatefulSet", "seaweedfs")["metadata"]["namespace"]):
                verify_filer_backend(docs)

    def test_prod_sharing_and_selectors(self):
        verify_slots(self.shared, self.slots)


def scan_consumers(docs, previous):
    if any(d["kind"] == "Deployment" and d["metadata"]["name"] == SCAN_WORKER for d in docs):
        return [resource(docs, "Deployment", SCAN_WORKER)]
    return previous


def verify_overlay(test, shared, workers, subtests=True, evidence=None):
    context = test.subTest if subtests else lambda **_params: nullcontext()
    for worker in workers:
        with context(workload=worker["metadata"]["name"], contract="HTTP"):
            guardian, port = guardian_service(shared, worker_settings(shared, worker))
            guardian_http(guardian, port)
            verify_worker_access(shared, worker)
        with context(workload=worker["metadata"]["name"], contract="policy"):
            settings = worker_settings(shared, worker)
            age = age_seconds(settings)
            require(age == age_seconds(resource(shared, "ConfigMap", "nchat-config")["data"]),
                    "file worker overrides the shared signature age policy")
            require(settings.get(TIMEOUT) == "300", "file worker must retain the 300-second scan budget")
            guardian = resource(shared, "Deployment", SCANNER)
            verify_age_argument(shared, container(guardian, "clamav"), age, "Guardian")
            verify_updater_policy(shared, guardian, age)
    with context(contract="operational_resources"):
        verify_resources(shared, resource(shared, "Deployment", SCANNER), evidence)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for overlay in ("dev", "shared", "blue", "green", "dev-data", "prod-data"):
        parser.add_argument(f"--{overlay}", type=Path, required=True)
    parser.add_argument("--storage-evidence", type=Path, action="append", default=[],
                        help="RWO qualification record; required whenever the signature claim is not RWX")
    args, tests = parser.parse_known_args()
    ActiveContract.evidence = {}
    for path in args.storage_evidence:
        record = json.loads(path.read_text())
        ActiveContract.evidence[record.get("environment")] = load_storage_evidence(
            path, record.get("environment"), record.get("storageClass"))
    ActiveContract.stateful = [read_render(args.dev_data), read_render(args.prod_data)]
    ActiveContract.dev = read_render(args.dev)
    ActiveContract.shared = read_render(args.shared)
    ActiveContract.slots = {"blue": read_render(args.blue), "green": read_render(args.green)}
    unittest.main(argv=[__file__, "-v", *tests])
