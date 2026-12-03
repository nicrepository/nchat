"""Exercise the same Guardian contract on disposable renders of the Delivery B candidate."""

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

import yaml
from guardian_rollout import (
    FILE_REPOSITORY,
    HELPER_REPOSITORY,
    check_prepared_overlays,
    copy_gitops_inputs,
    load_profile,
    load_trust_ca,
    prepare_gitops,
    prepare_overlays,
    render,
    trust_configmaps,
    verify_registry_image,
    write_gitops,
)
from test_clamav_guardian_contract import (
    ADDRESS,
    AGE,
    APPROVAL,
    CLAIM,
    COMPONENT,
    PREVIEW_WORKER,
    PROD_POSTGRES_CIDR,
    REGISTRAR,
    ROOT,
    SCAN_WORKER,
    SCANNER,
    TLS_DIR,
    TLS_PEER,
    UPDATER,
    VERIFIER,
    container,
    filer_service,
    load_storage_evidence,
    named,
    pod,
    resource,
    san,
    verify_filer_backend,
    verify_overlay,
    verify_secure_chain,
    verify_slots,
    verify_worker_identity,
)

DEV = "nchat-dev-server"
SHARED = "k3s-prod/shared"
FIXTURE_AGE = "86400"
HELPER = "example.invalid/test/clamav-signatures@sha256:" + "b" * 64


def fixture_values(ns):
    return {
        "HELPER_IMAGE": HELPER, "FILE_IMAGE": "ghcr.io/nicrepository/nchat/file-service@sha256:" + "a" * 64,
        "STORAGE_CLASS": "fixture-rwx", "STORAGE_ACCESS_MODE": "ReadWriteMany", "STORAGE_EVIDENCE_SHA256": "none",
        "MAX_AGE": FIXTURE_AGE, "APPROVAL": "TEST-ONLY-NOT-APPROVED",
        "MIRROR": "https://fixture.invalid", "MIRROR_CIDR": "192.0.2.1/32",
        "RECEIPT_KID": "fixture", "RECEIPT_EPOCH": "1", "FILER_DNS": f"{filer_service(ns)}.{ns}.svc",
        "GUARDIAN_SAN": san("guardian", ns), "VERIFIER_SAN": san("receipt-verifier", ns),
        "SCANNER_GUARDIAN_SAN": san("scan-guardian", ns), "SCANNER_VERIFIER_SAN": san("scan-verifier", ns),
        "FILER_SAN": san("seaweedfs", ns),
        "SNAPSHOT_TMP": "2204Mi", "SNAPSHOT_DISK_REQUESTS": "2234Mi", "SNAPSHOT_DISK_LIMITS": "2304Mi",
        "EPHEMERAL_QUOTA": "16Gi", "EPHEMERAL_LIMIT_QUOTA": "40Gi",
        "EPHEMERAL_DEFAULT_REQUEST": "32Mi", "EPHEMERAL_DEFAULT_LIMIT": "256Mi",
        "VERIFIER_CPU_REQUEST": "50m", "VERIFIER_MEMORY_REQUEST": "64Mi", "VERIFIER_DISK_REQUEST": "16Mi",
        "VERIFIER_CPU_LIMIT": "250m", "VERIFIER_MEMORY_LIMIT": "128Mi", "VERIFIER_DISK_LIMIT": "64Mi",
    }


# Stand-in for the REGISTRAR front's candidate, used only when that file is not in the tree yet. It carries
# the fixed contract: CronJob labelled clamav-signature-registrar, its own SQL Secret, read-only store.
REGISTRAR_STAND_IN = """apiVersion: batch/v1
kind: CronJob
metadata:
  name: clamav-signature-registrar
spec:
  suspend: true
  schedule: "47 */2 * * *"
  concurrencyPolicy: Forbid
  jobTemplate:
    spec:
      template:
        metadata:
          labels: { app.kubernetes.io/component: clamav-signature-registrar }
        spec:
          restartPolicy: Never
          automountServiceAccountToken: false
          containers:
            - name: registrar
              image: __FILE_IMAGE__
              env:
                - name: DATABASE_URL
                  valueFrom: { secretKeyRef: { name: nchat-file-db-registrar, key: DATABASE_URL } }
              resources:
                requests: { cpu: 10m, memory: 32Mi, ephemeral-storage: 16Mi }
                limits: { cpu: 100m, memory: 64Mi, ephemeral-storage: 64Mi }
              volumeMounts:
                - { name: signatures, mountPath: /signatures, readOnly: true }
                - { name: registrations, mountPath: /registrations, subPath: registrations }
          volumes:
            - name: signatures
              persistentVolumeClaim: { claimName: clamav-signatures, readOnly: true }
            - name: registrations
              persistentVolumeClaim: { claimName: clamav-signatures }
"""


def copy_tree(directory):
    tree = Path(directory) / "k8s"
    shutil.copytree(ROOT / "infra/k8s", tree)
    shutil.copyfile(ROOT / "scripts/ci/testdata/nchat-dev-topology.env", tree / "overlays" / DEV / "topology.env")
    registrar = tree / "candidates/clamav-signatures/registrar.yaml.in"
    if not registrar.exists():
        registrar.write_text(REGISTRAR_STAND_IN)
    return tree


FLAT_LAYERS = {"nchat-dev": (DEV, "nchat-dev-server/data"),
               "nchat-prod": (SHARED, "k3s-prod/stateful", "k3s-prod/slots/green")}


def flatten(tree, ns, directory):
    """A GitOps-shaped flat directory (one object per file) from the effective nchat render."""
    target = Path(directory) / ns
    target.mkdir()
    seen = {}
    for layer in FLAT_LAYERS[ns]:
        for doc in render(tree, layer):
            if doc and doc["metadata"].get("namespace") == ns and doc["kind"] not in {
                    "Secret", "ResourceQuota", "LimitRange"}:
                seen.setdefault(f"{doc['kind'].lower()}-{doc['metadata']['name']}.yaml", doc)
    for name, doc in seen.items():
        (target / name).write_text(yaml.safe_dump(doc))
    (target / "kustomization.yaml").write_text(yaml.safe_dump(
        {"apiVersion": "kustomize.config.k8s.io/v1beta1", "kind": "Kustomization", "resources": sorted(seen)}))
    return target


def rwo_evidence(directory):
    path = Path(directory) / "storage-evidence.json"
    path.write_text(json.dumps({
        "schema": "nchat.io/clamav-signature-storage-qualification/v1", "environment": "nchat-dev",
        "node": "vm-dev-01", "storageClass": "local-path", "accessMode": "ReadWriteOnce", "filesystem": "ext4",
        "uid": 100, "gid": 101, "fsGroup": 101,
        "pods": {"writer": "updater", "readers": ["guardian", "registrar"], "sameNode": True, "concurrentMount": True},
        "checks": dict.fromkeys(("locking", "visibility", "atomicRename", "fsync", "recovery", "permissions"), "passed"),
        "executedAt": "2026-11-30T18:00:00Z", "operator": "TEST-ONLY", "logSha256": "c" * 64}))
    return load_storage_evidence(path, "nchat-dev", "local-path")


def changed(docs, kind, name, mutate):
    altered = deepcopy(docs)
    obj = resource(altered, kind, name)
    if mutate is None:
        altered.remove(obj)
    else:
        mutate(obj)
    return altered


def config(key, value):
    def mutate(obj):
        if value is None:
            obj["data"].pop(key)
        else:
            obj["data"][key] = value
    return mutate


def runtime(obj):
    return container(obj, "clamav")


def installer_image(value):
    def mutate(obj):
        named(pod(obj)["initContainers"], "install-guardian")["image"] = value
    return mutate


INVALID = [
    ("missing age", "ConfigMap", "nchat-config", config(AGE, None), "must be positive"),
    ("zero age", "ConfigMap", "nchat-config", config(AGE, "0"), "must be positive"),
    ("negative age", "ConfigMap", "nchat-config", config(AGE, "-1"), "must be positive"),
    ("legacy address", "ConfigMap", "nchat-config", config(ADDRESS, "clamd:3310"), "private Guardian Service"),
    ("legacy clamd", "Deployment", SCANNER, lambda d: runtime(d).update(args=["clamd", "--foreground"]),
     "targets legacy clamd"),
    ("missing consumer", "Deployment", SCANNER, None, "expected one Deployment/clamav"),
    ("missing service", "Service", SCANNER, None, "expected one Service/clamav"),
    ("public service", "Service", SCANNER, lambda d: d["spec"].update(type="LoadBalancer"), "private ClusterIP"),
    ("synthetic activation flag", "Deployment", SCANNER,
     lambda d: runtime(d)["args"].append("--isolated-synthetic-approved=true"), "synthetic approval is forbidden"),
    ("zero replicas", "Deployment", SCANNER, lambda d: d["spec"].update(replicas=0), "one active replica"),
    ("missing updater", "CronJob", UPDATER, None, "expected one CronJob"),
    ("mutable helper", "Deployment", SCANNER, installer_image("example.invalid/test/clamav-signatures:test"),
     "helper image must have"),
    ("empty digest", "Deployment", SCANNER, installer_image(HELPER.removesuffix("b" * 64)),
     "helper image must have"),
    ("invalid image", "Deployment", SCANNER, installer_image(HELPER.replace("/test/", "//")),
     "helper image must have"),
    ("wrong helper", "Deployment", SCANNER, installer_image(HELPER.replace("/clamav-signatures", "/other")),
     "helper image must have"),
    ("latest helper", "Deployment", SCANNER, installer_image(HELPER.replace("@", ":latest@")),
     "helper image must have"),
    ("image placeholder", "Deployment", SCANNER, installer_image("__HELPER_IMAGE__"), "unresolved placeholder"),
    ("different age", "Deployment", SCANNER, lambda d: runtime(d)["args"].__setitem__(2, "--max-age=7s"),
     "Guardian --max-age differs"),
    ("different updater age", "CronJob", UPDATER,
     lambda d: container(d["spec"]["jobTemplate"], "freshclam")["args"].__setitem__(2, "--max-age=7s"),
     "updater --max-age differs"),
    ("different approval", "CronJob", UPDATER, lambda d: d["metadata"]["annotations"].update({APPROVAL: "NEW"}),
     "same policy approval reference"),
    ("incompatible volume", "PersistentVolumeClaim", CLAIM, lambda d: d["spec"].update(accessModes=["ReadWriteOnce"]),
     "same-node evidence"),
    ("local-path RWX", "PersistentVolumeClaim", CLAIM, lambda d: d["spec"].update(storageClassName="local-path"),
     "explicit RWX filesystem"),
    ("single pod volume", "PersistentVolumeClaim", CLAIM,
     lambda d: d["spec"].update(accessModes=["ReadWriteOncePod"]), "ReadWriteOncePod"),
    ("missing NetworkPolicy", "NetworkPolicy", "clamav-updater-isolation", None, "expected one NetworkPolicy/clamav-updater-isolation"),
    ("wide ingress", "NetworkPolicy", "clamav-consumer-egress-denied", lambda d: d["spec"]["ingress"].append({}),
     "Guardian ingress must allow only"),
    ("wrong probe", "Deployment", SCANNER, lambda d: runtime(d)["startupProbe"]["exec"].update(command=["/tool"]),
     "startupProbe must use local exec"),
]


def scanner_db(secret):
    def mutate(doc):
        named(container(doc, "file-service")["env"], "DATABASE_URL")["valueFrom"]["secretKeyRef"]["name"] = secret
    return mutate


def leak_signing_key(doc):
    pod(doc)["volumes"].append({"name": "unsafe", "secret": {"secretName": "nchat-guardian-receipt-signer"}})


def writer_on_scanner(doc):
    named(pod(doc)["volumes"], "filer-auth")["projected"]["sources"].append({
        "secret": {"name": "nchat-filer-write", "items": [{"key": "write.key", "path": "write.key"}]},
    })


def optional_signing_key(doc):
    named(pod(doc)["volumes"], "guardian-signer")["secret"]["optional"] = True


def mutable_verifier(doc):
    container(doc, VERIFIER)["image"] = "ghcr.io/nicrepository/nchat/file-service:mutable"


def reduce_snapshot_disk(doc):
    named(pod(doc)["volumes"], "tmp")["emptyDir"]["sizeLimit"] = "1Gi"


# Storage mutations that only mean something on the RWX path; RWO has its own dedicated test.
RWX_ONLY = {"incompatible volume", "local-path RWX"}


class FixtureContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        directory = tempfile.TemporaryDirectory(prefix="nchat-1244-contract-")
        cls.addClassCleanup(directory.cleanup)
        cls.workdir = Path(directory.name)
        tree = cls.tree = copy_tree(cls.workdir / "rwx")
        cls.flat = {ns: flatten(tree, ns, cls.workdir) for ns in ("nchat-dev", "nchat-prod")}
        # A copy already prepared by guardian_rollout.py (gate run on prepared overlays) is checked as is,
        # with the RWO record(s) the gate received; tests that need pristine overlays are skipped there.
        cls.prepared = any(doc["kind"] == "Deployment" and doc["metadata"]["name"] == VERIFIER
                           for doc in render(tree, DEV))
        cls.evidence = {}
        for path in filter(None, os.environ.get("GUARDIAN_STORAGE_EVIDENCE", "").split(":")):
            record = json.loads(Path(path).read_text())
            cls.evidence[record["environment"]] = load_storage_evidence(path, record["environment"],
                                                                        record["storageClass"])
        if not cls.prepared:
            for ns in ("nchat-dev", "nchat-prod"):
                prepare_overlays(tree, ns, fixture_values(ns))
        cls.dev, cls.shared = [render(tree, path) for path in (DEV, SHARED)]
        cls.slots = {slot: render(tree, f"k3s-prod/slots/{slot}") for slot in ("blue", "green")}
        cls.stateful = [render(tree, path) for path in ("nchat-dev-server/data", "k3s-prod/stateful")]


    def environments(self):
        yield DEV, self.dev, [resource(self.dev, "Deployment", SCAN_WORKER)]
        yield SHARED, self.shared, [resource(self.shared, "Deployment", SCAN_WORKER)]

    def evidence_for(self, docs):
        return self.evidence.get(resource(docs, "ConfigMap", "nchat-config")["metadata"]["namespace"])

    def pristine_only(self):
        if self.prepared:
            self.skipTest("needs pristine overlays; this tree was already prepared")

    def test_candidate_shape(self):
        for overlay, docs, workloads in self.environments():
            with self.subTest(overlay=overlay):
                verify_overlay(self, docs, workloads, evidence=self.evidence_for(docs))
                verify_secure_chain(docs, self.apis(overlay, docs))
        verify_slots(self.shared, self.slots)

    def test_filer_credentials_only_on_filer(self):
        for docs in self.stateful:
            with self.subTest(namespace=resource(docs, "StatefulSet", "seaweedfs")["metadata"]["namespace"]):
                verify_filer_backend(docs)

    def test_filer_readiness_is_the_unauthenticated_filer_healthz(self):
        def probe(update):
            def mutate(doc):
                named(pod(doc)["containers"], "seaweedfs")["readinessProbe"]["httpGet"].update(update)
            return mutate
        for update in ({"path": "/readyz", "port": "master", "scheme": "HTTP"},
                       {"httpHeaders": [{"name": "Authorization", "value": "Bearer x"}]}, {"scheme": "HTTP"}):
            for docs in self.stateful:
                copy = changed(docs, "StatefulSet", "seaweedfs", probe(update))
                with self.subTest(update=update), self.assertRaisesRegex(AssertionError, "Filer readiness"):
                    verify_filer_backend(copy)

    def apis(self, overlay, docs):
        if overlay == DEV:
            return [resource(docs, "Deployment", "file-service")]
        return [resource(layer, "Deployment", f"file-service-{slot}") for slot, layer in self.slots.items()]

    def test_reject_invalid_render(self):
        for overlay, docs, workloads in self.environments():
            rwx = resource(docs, "PersistentVolumeClaim", CLAIM)["spec"]["accessModes"] == ["ReadWriteMany"]
            for name, kind, resource_name, mutate, reason in INVALID:
                if not rwx and name in RWX_ONLY:
                    continue
                with self.subTest(overlay=overlay, mutation=name):
                    copy = changed(docs, kind, resource_name, mutate)
                    with self.assertRaisesRegex(AssertionError, reason):
                        verify_overlay(self, copy, [resource(copy, "Deployment", SCAN_WORKER)], subtests=False,
                                       evidence=self.evidence_for(docs))

    def test_worker_tls_configuration(self):
        docs = deepcopy(self.dev)
        worker = resource(docs, "Deployment", SCAN_WORKER)
        runtime = container(worker, "file-service")
        verify_worker_identity(docs, worker)
        secret = named(pod(worker)["volumes"], "guardian-identity")["secret"]
        cases = (
            (named(runtime["env"], TLS_PEER), "value", "*.test", "exact Guardian DNS SAN"),
            (named(runtime["env"], TLS_DIR), "value", "/missing", "exactly one TLS identity mount"),
            (named(runtime["volumeMounts"], "guardian-identity"), "readOnly", False, "read-only"),
            (secret, "optional", True, "required Secret"),
            (secret, "items", [{"key": "tls.key", "path": "tls.key"}], "must expose exactly"),
        )
        for target, key, value, reason in cases:
            with self.subTest(field=key):
                original = target.get(key)
                target[key] = value
                with self.assertRaisesRegex(AssertionError, reason):
                    verify_worker_identity(docs, worker)
                target[key] = original

    def test_reject_trust_boundary_mutations(self):
        mutations = (
            ("Deployment", VERIFIER, None, "expected one Deployment/receipt-verifier"),
            ("Service", VERIFIER, lambda d: d["spec"].update(type="NodePort"), "private HTTPS"),
            ("Deployment", SCAN_WORKER, scanner_db("nchat-file-db-verifier"), "dedicated PostgreSQL Secret"),
            ("Deployment", SCAN_WORKER, leak_signing_key, "mounted by unauthorized component"),
            ("Deployment", SCAN_WORKER, writer_on_scanner, "allowed Filer read/write Secrets"),
            ("Deployment", SCANNER, optional_signing_key, "required Secret"),
            ("Deployment", VERIFIER, mutable_verifier, "pin the file-service image"),
            ("NetworkPolicy", "nchat-receipt-verifier-isolation", None, "ingress has missing or excessive effective NetworkPolicy"),
            ("Deployment", PREVIEW_WORKER, reduce_snapshot_disk, "four maximum NCF1"),
            ("Deployment", "file-scan-worker", lambda d: named(container(d, "file-service")["env"],
                                                               "SEAWEEDFS_FILER_TLS_SERVER_NAME").update(value="x.svc"),
             "must verify the Filer certificate"),
            ("CronJob", REGISTRAR, lambda d: named(d["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"][0]
                                                   ["volumeMounts"], "registrations").pop("subPath"),
             "registrar may only read"),
            ("NetworkPolicy", "clamav-signature-registrar-isolation", lambda d: d["spec"]["egress"].append(
                {"to": [{"ipBlock": {"cidr": "0.0.0.0/0"}}], "ports": [{"port": 443, "protocol": "TCP"}]}),
             "registrar egress"),
            ("NetworkPolicy", "nchat-allow-file-workers-seaweedfs", lambda d: d["spec"]["ingress"].append(
                {"from": [{"podSelector": {"matchLabels": {COMPONENT: SCAN_WORKER}}}],
                 "ports": [{"port": 9333, "protocol": "TCP"}]}), "only the Filer 8888"),
            ("Deployment", PREVIEW_WORKER, lambda d: d["spec"].update(replicas=0), "running isolated preview-worker"),
            ("Deployment", PREVIEW_WORKER, lambda d: named(container(d, "file-service")["env"], "FILE_BOOT_MODE")
             .update(value="combined"), "running isolated preview-worker"),
            ("NetworkPolicy", "nchat-allow-file-preview-worker-egress", lambda d: d["spec"].update(egress=[]),
             "preview worker egress"),
        )
        for overlay, docs, _ in self.environments():
            for kind, name, mutate, reason in mutations:
                with self.subTest(overlay=overlay, name=name, reason=reason):
                    copy = changed(docs, kind, name, mutate)
                    with self.assertRaisesRegex(AssertionError, reason):
                        verify_secure_chain(copy, self.apis(overlay, copy))

    def test_reject_inline_custody(self):
        docs = deepcopy(self.dev)
        docs.append({"kind": "Secret", "metadata": {"name": "nchat-guardian-receipt-signer"},
                     "stringData": {"key": "test-only-invalid-value"}})
        with self.assertRaisesRegex(AssertionError, "credential bytes must come from approved provisioning"):
            verify_secure_chain(docs, self.apis(DEV, docs))

    def test_reject_production_quota_below_the_declared_requests(self):
        deficient = changed(self.shared, "ResourceQuota", "nchat-prod-quota",
                            lambda d: d["spec"]["hard"].update({"requests.ephemeral-storage": "8Gi"}))
        with self.assertRaisesRegex(AssertionError, "namespace ephemeral quota cannot fit"):
            verify_secure_chain(deficient, self.apis(SHARED, deficient))

    def test_reject_quota_that_fits_steady_state_but_not_surge(self):
        deficient = changed(self.shared, "ResourceQuota", "nchat-prod-quota",
                            lambda d: d["spec"]["hard"].update({"requests.ephemeral-storage": "12Gi"}))
        with self.assertRaisesRegex(AssertionError, "namespace ephemeral quota cannot fit"):
            verify_secure_chain(deficient, self.apis(SHARED, deficient))

    def test_reject_untrusted_rollout_inputs(self):
        values = {key: value for key, value in fixture_values("nchat-prod").items()
                  if not key.endswith(("_DNS", "_SAN"))}
        values.update({"SOURCE_SHA": "a" * 40, "EPHEMERAL_QUOTA": "16Gi", "MIRROR": "https://mirror.internal.local",
                       "MIRROR_CIDR": "10.10.10.5/32", "HELPER_IMAGE": HELPER_REPOSITORY + "@sha256:" + "a" * 64})
        with tempfile.TemporaryDirectory() as directory:
            profile = Path(directory) / "profile.json"
            profile.write_text(json.dumps(values))
            self.assertEqual(load_profile(profile, "nchat-prod")["FILER_DNS"], "seaweedfs-filer.nchat-prod.svc")
            for overrides in (
                {"FILE_IMAGE": FILE_REPOSITORY + ":latest"},
                {"HELPER_IMAGE": HELPER},
                {"MAX_AGE": "0"},
                {"MAX_AGE": "31536001"},
                {"MIRROR": "https://example.invalid"},
                {"MIRROR_CIDR": "127.0.0.1/32"},
                {"RECEIPT_KID": "x\nkind: Secret"},
                {"APPROVAL": ""},
                {"PLAINTEXT_OVERRIDE": "true"},
            ):
                with self.subTest(field=next(iter(overrides))):
                    profile.write_text(json.dumps(values | overrides))
                    with self.assertRaises(ValueError):
                        load_profile(profile, "nchat-prod")

    def test_registry_accepts_an_index_or_a_single_linux_amd64_image(self):
        digest = "sha256:" + "b" * 64
        source = "a" * 40
        ref = FILE_REPOSITORY + "@" + digest
        image = {"os": "linux", "architecture": "amd64", "config": {
            "Labels": {"org.opencontainers.image.revision": source, "io.nchat.guardian.protocol": "1"}
        }}
        child = {"digest": "sha256:" + "c" * 64, "platform": {"os": "linux", "architecture": "amd64"}}
        for manifest in ({"digest": digest}, {"digest": digest, "manifests": [child]}):
            with self.subTest(index="manifests" in manifest), patch("guardian_rollout.registry_metadata",
                        side_effect=[manifest, image]) as inspect:
                verify_registry_image(ref, source)
                expected_ref = ref if "manifests" not in manifest else FILE_REPOSITORY + "@" + child["digest"]
                self.assertEqual(inspect.call_args.args, (expected_ref, "Image"))
        for overrides in ({"architecture": "arm64"}, {"config": {"Labels": {}}}):
            with (
                self.subTest(overrides=overrides),
                patch("guardian_rollout.registry_metadata", side_effect=[{"digest": digest}, image | overrides]),
                self.assertRaises(ValueError),
            ):
                verify_registry_image(ref, source)

    def test_gitops_export_skips_ignored_and_unsealed_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            subprocess.run(["git", "init", "-q", root], check=True)
            base = root / "infra/k8s"
            (base / "secrets/unsealed").mkdir(parents=True)
            (root / ".gitignore").write_text("infra/k8s/hidden.yaml\n")
            (base / "hidden.yaml").write_text("fixture only")
            (base / "secrets/unsealed/local.yaml").write_text("fixture only")
            (base / "overlay.yaml").write_text("kind: ConfigMap")
            tree = root / "export"
            copy_gitops_inputs(root, tree)
            self.assertEqual({item.name for item in tree.iterdir()}, {"overlay.yaml"})
            (base / "link.yaml").symlink_to(base / "hidden.yaml")
            with self.assertRaisesRegex(ValueError, "regular checkout file"):
                copy_gitops_inputs(root, tree)

    def test_reject_slot_guardian_and_selector_change(self):
        slot = deepcopy(self.slots["green"])
        guardian = deepcopy(resource(self.shared, "Deployment", SCANNER))
        guardian["metadata"].update(name="unexpected-guardian-green", labels={})
        slot.append(guardian)
        with self.assertRaisesRegex(AssertionError, "leave scanner workloads"):
            verify_slots(self.shared, {**self.slots, "green": slot})
        stable = changed(self.shared, "Service", "file-service",
                         lambda d: d["spec"]["selector"].update({"nchat.io/release-slot": "green"}))
        with self.assertRaisesRegex(AssertionError, "stable selector"):
            verify_slots(stable, self.slots)

    def test_limits_need_ephemeral_defaults_and_a_limits_quota_that_fits(self):
        self.pristine_only()
        for overlay, docs, _ in self.environments():
            name = "nchat-dev-limits" if overlay == DEV else "nchat-prod-limits"
            copy = changed(docs, "LimitRange", name,
                           lambda d: d["spec"]["limits"][0]["default"].pop("ephemeral-storage"))
            with self.subTest(overlay=overlay), self.assertRaisesRegex(AssertionError, "LimitRange must default"):
                verify_secure_chain(copy, self.apis(overlay, copy))
            quota = "nchat-dev-quota" if overlay == DEV else "nchat-prod-quota"
            copy = changed(docs, "ResourceQuota", quota,
                           lambda d: d["spec"]["hard"].update({"limits.ephemeral-storage": "4Gi"}))
            with self.subTest(overlay=overlay), self.assertRaisesRegex(AssertionError, "limits quota"):
                verify_secure_chain(copy, self.apis(overlay, copy))

    def test_production_reaches_only_the_external_postgres_vm(self):
        external = {"to": [{"ipBlock": {"cidr": PROD_POSTGRES_CIDR}}], "ports": [{"port": 5432, "protocol": "TCP"}]}
        policies = [d for d in self.shared if d["kind"] == "NetworkPolicy"
                    and d["metadata"]["name"] in {"nchat-receipt-verifier-isolation", "nchat-allow-file-scan-worker-egress",
                                                  "nchat-allow-file-preview-worker-egress",
                                                  "clamav-signature-registrar-isolation"}]
        self.assertEqual(len(policies), 4)
        for policy in policies:
            with self.subTest(policy=policy["metadata"]["name"]):
                self.assertIn(external, policy["spec"]["egress"])
                self.assertNotIn("component: postgres", yaml.safe_dump(policy))
        for name in ("nchat-allow-receipt-verifier-postgres", "nchat-allow-file-workers-postgres",
                     "nchat-allow-signature-registrar-postgres"):
            self.assertFalse(any(d["metadata"]["name"] == name for d in self.shared), name)
            self.assertTrue(any(d["metadata"]["name"] == name for d in self.dev), name)
        wider = changed(self.shared, "NetworkPolicy", "nchat-receipt-verifier-isolation",
                        lambda d: d["spec"]["egress"][0]["to"][0]["ipBlock"].update(cidr="192.168.61.0/24"))
        with self.assertRaisesRegex(AssertionError, "receipt-verifier egress"):
            verify_secure_chain(wider, self.apis(SHARED, wider))

    def test_rwo_requires_evidence_and_pins_every_store_consumer(self):
        self.pristine_only()
        with tempfile.TemporaryDirectory() as directory:
            evidence = rwo_evidence(directory)
            tree = copy_tree(directory)
            values = fixture_values("nchat-dev") | {"STORAGE_CLASS": "local-path", "STORAGE_ACCESS_MODE": "ReadWriteOnce",
                                                    "STORAGE_EVIDENCE_SHA256": evidence["sha256"]}
            prepare_overlays(tree, "nchat-dev", values, evidence)
            check_prepared_overlays(tree, "nchat-dev", evidence)
            docs = render(tree, DEV)
        scanner = [resource(docs, "Deployment", SCAN_WORKER)]
        with self.assertRaisesRegex(AssertionError, "same-node evidence"):
            verify_overlay(self, docs, scanner, subtests=False)
        for name, kind in ((SCANNER, "Deployment"), (UPDATER, "CronJob"), (REGISTRAR, "CronJob")):
            obj = resource(docs, kind, name)
            spec = (obj["spec"]["jobTemplate"] if kind == "CronJob" else obj)["spec"]["template"]["spec"]
            self.assertEqual(spec["nodeSelector"], {"kubernetes.io/hostname": "vm-dev-01"}, name)
        moved = changed(docs, "CronJob", REGISTRAR, lambda d: d["spec"]["jobTemplate"]["spec"]["template"]["spec"]
                        .update(nodeSelector={"kubernetes.io/hostname": "vm-other"}))
        with self.assertRaisesRegex(AssertionError, "same node"):
            verify_overlay(self, moved, scanner, subtests=False, evidence=evidence)

    def test_gitops_export_preserves_the_flat_tree_and_passes_the_contract(self):
        self.pristine_only()
        for ns in ("nchat-dev", "nchat-prod"):
            with self.subTest(ns=ns):
                prepared = prepare_gitops(self.flat[ns], ns, fixture_values(ns), candidates=self.tree / "candidates")
                output = self.workdir / f"out-{ns}"
                write_gitops(self.flat[ns], output, prepared)
                listed = yaml.safe_load((output / "kustomization.yaml").read_text())["resources"]
                self.assertEqual(sorted(p.name for p in output.iterdir()), sorted(listed + ["kustomization.yaml"]))
                for name in prepared[1]:
                    if prepared[1][name] == prepared[2].get(name):
                        self.assertEqual((output / name).read_bytes(), (self.flat[ns] / name).read_bytes())
                self.assertIn("deployment-file-scan-worker.yaml", prepared[3])
                self.assertIn(f"resourcequota-{ns}-quota.yaml", prepared[3])
                rendered = render_flat(output)
                self.assertFalse(any(d["kind"] == "Secret" for d in rendered))

    def test_trust_bundle_is_the_pinned_ca_only(self):
        with tempfile.TemporaryDirectory() as directory:
            key = Path(directory) / "key.pem"
            cert = Path(directory) / "cert.pem"
            subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
                            "-nodes", "-keyout", key, "-out", cert, "-subj", "/CN=NIC-LABS Internal CA",
                            "-days", "1"], check=True, capture_output=True)
            with self.assertRaisesRegex(ValueError, "pinned NIC-LABS"):
                load_trust_ca(cert)
            cert.write_text(cert.read_text() * 2)
            with self.assertRaisesRegex(ValueError, "pinned NIC-LABS"):
                load_trust_ca(cert)
        maps = trust_configmaps("PEM", "nchat-dev")
        self.assertEqual([m["metadata"]["name"] for m in maps],
                         ["nchat-receipt-postgres-trust", "nchat-filer-trust", "nchat-clamav-mirror-trust"])


def render_flat(directory):
    return [doc for doc in yaml.safe_load_all(subprocess.check_output(["kustomize", "build", directory], text=True))
            if doc]


if __name__ == "__main__":
    unittest.main(verbosity=2)
