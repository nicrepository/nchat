"""Unit tests for #1244 P0-E/F/G/I: RWO evidence, PostgreSQL egress, capacity and GitOps export."""

import hashlib
import json
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path

import yaml
from argparse import Namespace
from unittest.mock import patch

import guardian_rollout
from guardian_rollout import (
    activate,
    check_output_location,
    check_prepared_gitops,
    inherit_host_aliases,
    load_evidence,
    load_trust_ca,
    materialize,
    compose_postgres,
    load_profile,
    pin_claim_consumers,
    read_gitops_dir,
    require_internal_san,
    split_render,
    verify_gitops_preservation,
    write_gitops,
)
from test_clamav_guardian_contract import (
    CLAIM,
    COMPONENT,
    LOG_BYTES,
    PROD_POSTGRES_CIDR,
    QUALIFICATION_ANNOTATION,
    SNAPSHOT_MIN_BYTES,
    SNAPSHOT_REQUEST_MIN_BYTES,
    SNAPSHOT_TMP_MIN_BYTES,
    ephemeral_peak,
    load_storage_evidence,
    pod_ephemeral,
    postgres_rule,
    san,
    verify_capacity_source_contract,
    verify_disk_headroom,
    verify_secure_chain,
    verify_snapshot_quota,
    verify_rwo_premises,
    verify_seaweed_exposure,
    verify_snapshot_budget,
)

MI = 1024**2
NODE = "vm-dev-01"


def evidence_record(**overrides):
    record = {
        "schema": "nchat.io/clamav-signature-storage-qualification/v1",
        "environment": "nchat-dev",
        "node": NODE,
        "storageClass": "local-path",
        "accessMode": "ReadWriteOnce",
        "filesystem": "ext4",
        "uid": 100,
        "gid": 101,
        "fsGroup": 101,
        "pods": {"writer": "updater", "readers": ["guardian"], "sameNode": True, "concurrentMount": True},
        "checks": dict.fromkeys(
            ("locking", "visibility", "atomicRename", "fsync", "recovery", "permissions"), "passed"),
        "executedAt": "2026-11-30T18:00:00Z",
        "operator": "operation-1",
        "logSha256": "c" * 64,
    }
    record.update(overrides)
    return record


def write_evidence(directory, record):
    path = Path(directory) / "evidence.json"
    path.write_text(json.dumps(record))
    return path, hashlib.sha256(path.read_bytes()).hexdigest()


def workload(kind, name, component, spec=None, labels=None):
    template = {"metadata": {"labels": {COMPONENT: component, **(labels or {})}},
                "spec": spec or {"containers": [{"name": "c"}]}}
    body = {"replicas": 1, "template": template}
    if kind == "CronJob":
        body = {"jobTemplate": {"spec": {"template": template}}}
    return {"kind": kind, "metadata": {"name": name, "namespace": "nchat-dev"}, "spec": body}


def claim_volume(read_only=False):
    return {"name": "signatures", "persistentVolumeClaim": {"claimName": CLAIM, "readOnly": read_only}}


def pvc(mode="ReadWriteOnce", digest="none"):
    return {"kind": "PersistentVolumeClaim",
            "metadata": {"name": CLAIM, "namespace": "nchat-dev",
                         "annotations": {QUALIFICATION_ANNOTATION: digest}},
            "spec": {"accessModes": [mode], "storageClassName": "local-path",
                     "resources": {"requests": {"storage": "8Gi"}}}}


def config_map():
    return {"kind": "ConfigMap", "metadata": {"name": "nchat-config", "namespace": "nchat-dev"}, "data": {}}


def network_policy(name, selector, ingress=None, egress=None):
    spec = {"podSelector": {"matchLabels": {COMPONENT: selector}}, "policyTypes": []}
    if ingress is not None:
        spec["policyTypes"].append("Ingress")
        spec["ingress"] = ingress
    if egress is not None:
        spec["policyTypes"].append("Egress")
        spec["egress"] = egress
    return {"kind": "NetworkPolicy", "metadata": {"name": name, "namespace": "nchat-dev"}, "spec": spec}


def peer(component):
    return {"podSelector": {"matchLabels": {COMPONENT: component}}}


def tcp(port):
    return [{"port": port, "protocol": "TCP"}]


class StorageEvidenceTest(unittest.TestCase):
    def test_valid_evidence_reports_its_digest(self):
        with tempfile.TemporaryDirectory() as directory:
            path, digest = write_evidence(directory, evidence_record())
            evidence = load_storage_evidence(path, "nchat-dev", "local-path")
        self.assertEqual(evidence["sha256"], digest)
        self.assertEqual(evidence["node"], NODE)

    def test_reject_incomplete_or_unsafe_evidence(self):
        cases = {
            "schema": evidence_record(schema="v0"),
            "failed check": evidence_record(checks={**evidence_record()["checks"], "fsync": "failed"}),
            "missing check": evidence_record(checks={"locking": "passed"}),
            "rwop": evidence_record(accessMode="ReadWriteOncePod"),
            "rwx": evidence_record(accessMode="ReadWriteMany"),
            "uid": evidence_record(uid=0),
            "gid": evidence_record(gid=0),
            "other node": evidence_record(pods={**evidence_record()["pods"], "sameNode": False}),
            "no concurrent mount": evidence_record(pods={**evidence_record()["pods"], "concurrentMount": False}),
            "environment": evidence_record(environment="nchat-prod"),
            "storage class": evidence_record(storageClass="nfs"),
            "node name": evidence_record(node="Bad_Node"),
            "future": evidence_record(executedAt="2999-01-01T00:00:00Z"),
            "timestamp": evidence_record(executedAt="yesterday"),
            "log digest": evidence_record(logSha256="short"),
            "extra field": evidence_record(override=True),
            "boolean uid": evidence_record(uid=True),
        }
        for label, record in cases.items():
            with self.subTest(case=label), tempfile.TemporaryDirectory() as directory:
                path, _ = write_evidence(directory, record)
                with self.assertRaises(ValueError):
                    load_storage_evidence(path, "nchat-dev", "local-path")

    def test_reject_evidence_that_is_not_a_regular_file(self):
        with tempfile.TemporaryDirectory() as directory:
            path, _ = write_evidence(directory, evidence_record())
            link = Path(directory) / "link.json"
            link.symlink_to(path)
            with self.assertRaises(ValueError):
                load_storage_evidence(link, "nchat-dev", "local-path")
            (Path(directory) / "list.json").write_text("[]")
            with self.assertRaises(ValueError):
                load_storage_evidence(Path(directory) / "list.json", "nchat-dev", "local-path")


class ReadWriteOnceTest(unittest.TestCase):
    def setUp(self):
        self.evidence = {**evidence_record(), "sha256": "d" * 64}
        guardian = workload("Deployment", "clamav", "clamav", {"containers": [{"name": "clamav"}],
                                                               "volumes": [claim_volume(True)]})
        updater = workload("CronJob", "clamav-signature-updater", "clamav-updater",
                           {"containers": [{"name": "freshclam"}], "volumes": [claim_volume()]})
        registrar = workload("CronJob", "clamav-signature-registrar", "clamav-signature-registrar",
                             {"containers": [{"name": "registrar"}], "volumes": [claim_volume(True)]})
        self.docs = [config_map(), pvc(digest="d" * 64), guardian, updater, registrar]
        pin_claim_consumers(self.docs, NODE)

    def test_pinned_consumers_with_evidence_are_accepted(self):
        verify_rwo_premises(self.docs, self.evidence)
        for doc in self.docs[2:]:
            spec = doc["spec"].get("jobTemplate", doc)["spec"]["template"]["spec"]
            self.assertEqual(spec["nodeSelector"], {"kubernetes.io/hostname": NODE})

    def test_reject_rwo_without_evidence(self):
        with self.assertRaisesRegex(AssertionError, "requires qualified same-node evidence"):
            verify_rwo_premises(self.docs, None)

    def test_reject_unpinned_or_divergent_consumer(self):
        for mutate in (
            lambda spec: spec.pop("nodeSelector"),
            lambda spec: spec.update(nodeSelector={"kubernetes.io/hostname": "vm-other"}),
            lambda spec: spec.update(nodeName="vm-other"),
            lambda spec: spec.update(affinity={"nodeAffinity": {}}),
        ):
            docs = deepcopy(self.docs)
            mutate(docs[4]["spec"]["jobTemplate"]["spec"]["template"]["spec"])
            with self.subTest(mutation=mutate), self.assertRaisesRegex(AssertionError, "same node"):
                verify_rwo_premises(docs, self.evidence)

    def test_reject_evidence_drift_and_rwop(self):
        cases = (
            (lambda d: d[1]["metadata"]["annotations"].update({QUALIFICATION_ANNOTATION: "e" * 64}), "evidence digest"),
            (lambda d: d[1]["spec"].update(accessModes=["ReadWriteOncePod"]), "ReadWriteOncePod"),
            (lambda d: d[1]["spec"].update(storageClassName="other"), "qualified StorageClass"),
            (lambda d: d[1]["metadata"].update(namespace="nchat-prod"), "qualified namespace"),
        )
        for mutate, reason in cases:
            docs = deepcopy(self.docs)
            mutate(docs)
            with self.subTest(reason=reason), self.assertRaisesRegex(AssertionError, reason):
                verify_rwo_premises(docs, self.evidence)

    def test_rwx_consumers_are_left_unpinned(self):
        docs = deepcopy(self.docs)
        for doc in docs[2:]:
            doc["spec"].get("jobTemplate", doc)["spec"]["template"]["spec"].pop("nodeSelector")
        pin_claim_consumers(docs, None)
        self.assertNotIn("nodeSelector", docs[2]["spec"]["template"]["spec"])


class PostgresCompositionTest(unittest.TestCase):
    def docs(self):
        return [
            network_policy("worker", "file-scan-worker", egress=[{"to": [peer("postgres")], "ports": tcp(5432)},
                                                                 {"to": [peer("valkey")], "ports": tcp(6379)}]),
            network_policy("postgres-ingress", "postgres", ingress=[{"from": [peer("file-scan-worker")],
                                                                     "ports": tcp(5432)}]),
            {"kind": "ConfigMap", "metadata": {"name": "other"}},
        ]

    def test_dev_keeps_the_in_cluster_selector(self):
        self.assertEqual(compose_postgres(self.docs(), "nchat-dev"), self.docs())
        self.assertEqual(postgres_rule("nchat-dev"), {"to": [peer("postgres")], "ports": tcp(5432)})

    def test_prod_uses_only_the_external_vm(self):
        docs = compose_postgres(self.docs(), "nchat-prod")
        self.assertEqual([d["metadata"]["name"] for d in docs], ["worker", "other"])
        egress = docs[0]["spec"]["egress"]
        self.assertEqual(egress[0], {"to": [{"ipBlock": {"cidr": PROD_POSTGRES_CIDR}}], "ports": tcp(5432)})
        self.assertEqual(egress[0], postgres_rule("nchat-prod"))
        self.assertEqual(egress[1]["to"], [peer("valkey")])

    def test_prod_refuses_a_postgres_selector_on_another_port(self):
        docs = self.docs()
        docs[0]["spec"]["egress"][0]["ports"] = tcp(5433)
        with self.assertRaisesRegex(ValueError, "PostgreSQL egress"):
            compose_postgres(docs, "nchat-prod")


class SeaweedExposureTest(unittest.TestCase):
    def docs(self, *rules):
        return [config_map(), network_policy("deny", "seaweedfs", ingress=[]),
                network_policy("allow", "seaweedfs", ingress=list(rules))]

    def test_clients_reach_only_the_filer_and_seaweedfs_keeps_self_access(self):
        verify_seaweed_exposure(self.docs(
            {"from": [peer("file"), peer("file-scan-worker")], "ports": tcp(8888)},
            {"from": [peer("seaweedfs")], "ports": tcp(8080)},
        ))

    def test_reject_internal_ports_or_wide_sources(self):
        for port in (9333, 8080, 18888, 19333, 18080):
            with self.subTest(port=port), self.assertRaisesRegex(AssertionError, "only the Filer"):
                verify_seaweed_exposure(self.docs({"from": [peer("file")], "ports": tcp(port)}))
        for rule in ({"ports": tcp(8888)}, {"from": [peer("file")]},
                     {"from": [{"namespaceSelector": {}}], "ports": tcp(8888)},
                     {"from": [{"ipBlock": {"cidr": "10.42.0.0/16"}}], "ports": tcp(8888)},
                     {"from": [peer("file")], "ports": [{"port": 8888, "endPort": 9333, "protocol": "TCP"}]}):
            with self.subTest(rule=rule), self.assertRaisesRegex(AssertionError, "only the Filer"):
                verify_seaweed_exposure(self.docs(rule))

    def test_require_an_isolating_policy(self):
        with self.assertRaisesRegex(AssertionError, "isolate seaweedfs"):
            verify_seaweed_exposure([config_map()])


class CapacityTest(unittest.TestCase):
    def test_snapshot_floor_follows_the_ncf1_formula(self):
        self.assertEqual(SNAPSHOT_MIN_BYTES, 2_148_008_048)
        self.assertEqual(SNAPSHOT_TMP_MIN_BYTES, -(-(SNAPSHOT_MIN_BYTES + 50 * MI) * 105 // 100))
        self.assertEqual(SNAPSHOT_REQUEST_MIN_BYTES, SNAPSHOT_TMP_MIN_BYTES + LOG_BYTES)
        verify_capacity_source_contract()

    @staticmethod
    def holder(tmp, request, limit):
        container = {"name": "file-service",
                     "resources": {"requests": {"ephemeral-storage": request}, "limits": {"ephemeral-storage": limit}}}
        return workload("Deployment", "file-service", "file", {
            "containers": [container], "volumes": [{"name": "tmp", "emptyDir": {"sizeLimit": tmp or "2204Mi"}}]})

    def test_snapshot_budget_needs_spool_margin_and_logs(self):
        good = self.holder("2204Mi", "2234Mi", "2304Mi")
        verify_snapshot_budget(good, good["spec"]["template"]["spec"]["containers"][0])
        for tmp, request, limit in (("2049Mi", "2234Mi", "2304Mi"), ("2204Mi", "2210Mi", "2304Mi"),
                                    ("2204Mi", "2234Mi", "2233Mi")):
            bad = self.holder(tmp, request, limit)
            with self.subTest(tmp=tmp, request=request, limit=limit), \
                    self.assertRaisesRegex(AssertionError, "four maximum NCF1"):
                verify_snapshot_budget(bad, bad["spec"]["template"]["spec"]["containers"][0])

    def test_pod_budget_counts_init_as_max_and_applies_defaults(self):
        spec = {"initContainers": [{"name": "i", "resources": {"requests": {"ephemeral-storage": "100Mi"}}}],
                "containers": [{"name": "a", "resources": {"requests": {"ephemeral-storage": "30Mi"},
                                                           "limits": {"ephemeral-storage": "1Gi"}}},
                               {"name": "b"},
                               {"name": "c", "resources": {"limits": {"ephemeral-storage": "40Mi"}}}]}
        request, limit = pod_ephemeral(workload("Deployment", "x", "x", spec), {"request": 8 * MI, "limit": 256 * MI})
        self.assertEqual(request, 100 * MI)
        self.assertEqual(limit, 1024 * MI + 256 * MI + 40 * MI)
        self.assertEqual(pod_ephemeral(workload("Deployment", "y", "y"), {}), (0, None))

    def test_blue_green_doubles_the_single_slot_and_adds_surges(self):
        def deployment(name, slot=None, replicas=2, strategy=None):
            spec = {"containers": [{"name": "c", "resources": {"requests": {"ephemeral-storage": "100Mi"},
                                                               "limits": {"ephemeral-storage": "200Mi"}}}]}
            doc = workload("Deployment", name, name, spec, {"nchat.io/release-slot": slot} if slot else None)
            doc["spec"]["replicas"] = replicas
            doc["spec"]["strategy"] = strategy or {"type": "RollingUpdate", "rollingUpdate": {"maxSurge": 1}}
            return doc
        workloads = [deployment("api-green", "green"), deployment("chat-green", "green"),
                     deployment("guardian", replicas=1, strategy={"type": "Recreate"}),
                     deployment("preview", replicas=1),
                     workload("CronJob", "updater", "updater", {"containers": [{"name": "c"}]})]
        requests, limits = ephemeral_peak(workloads, {"request": 10 * MI, "limit": 50 * MI})
        # 2 slotted x 2 replicas x 2 colors + guardian + preview + cronjob, then preview surge and the
        # surge of the one color that rolls.
        self.assertEqual(requests, (8 * 100 + 100 + 100 + 10 + 100 + 200) * MI)
        self.assertEqual(limits, (8 * 200 + 200 + 200 + 50 + 200 + 400) * MI)
        both = workloads + [deployment("api-blue", "blue"), deployment("chat-blue", "blue")]
        self.assertEqual(ephemeral_peak(both, {"request": 10 * MI, "limit": 50 * MI})[0], requests)
        self.assertIsNone(ephemeral_peak([workload("Deployment", "z", "z")], {})[1])


class DiskHeadroomTest(unittest.TestCase):
    def pod(self, limit, size="64Mi"):
        container = {"name": "c", "resources": {"limits": {"ephemeral-storage": limit}}}
        return workload("Deployment", "file-scan-worker", "file-scan-worker", {
            "containers": [container], "volumes": [{"name": "tmp", "emptyDir": {"sizeLimit": size}},
                                                   {"name": "ram", "emptyDir": {"medium": "Memory"}}]})

    def test_limit_must_cover_disk_backed_scratch_and_logs(self):
        verify_disk_headroom(self.pod("128Mi"))
        with self.assertRaisesRegex(AssertionError, "below its own scratch"):
            verify_disk_headroom(self.pod("80Mi"))
        with self.assertRaisesRegex(AssertionError, "unbounded emptyDir"):
            verify_disk_headroom(self.pod("128Mi", size=None))


class QuotaShapeTest(unittest.TestCase):
    def docs(self, hard, defaults):
        holder = CapacityTest.holder("2204Mi", "2234Mi", "2304Mi")
        return [config_map(), holder,
                {"kind": "ResourceQuota", "metadata": {"name": "nchat-dev-quota", "namespace": "nchat-dev"},
                 "spec": {"hard": hard}},
                {"kind": "LimitRange", "metadata": {"name": "d", "namespace": "nchat-dev"},
                 "spec": {"limits": [{"type": "Container", **defaults}]}}]

    def test_requests_only_quota_needs_only_a_default_request(self):
        docs = self.docs({"requests.ephemeral-storage": "8Gi"}, {"defaultRequest": {"ephemeral-storage": "32Mi"}})
        verify_snapshot_quota(docs, [docs[1]])
        with self.assertRaisesRegex(AssertionError, "default ephemeral-storage"):
            docs = self.docs({"requests.ephemeral-storage": "8Gi"}, {})
            verify_snapshot_quota(docs, [docs[1]])

    def test_limits_quota_needs_a_default_limit(self):
        docs = self.docs({"requests.ephemeral-storage": "8Gi", "limits.ephemeral-storage": "8Gi"},
                         {"defaultRequest": {"ephemeral-storage": "32Mi"}})
        with self.assertRaisesRegex(AssertionError, "default ephemeral-storage"):
            verify_snapshot_quota(docs, [docs[1]])


class PatchDirectiveTest(unittest.TestCase):
    def test_leaked_strategic_merge_directive_is_refused(self):
        api = workload("Deployment", "file-service", "file",
                       {"containers": [{"name": "c", "envFrom": [{"$patch": "replace"}]}]})
        with self.assertRaisesRegex(AssertionError, "strategic-merge directive leaked"):
            verify_secure_chain([config_map()], [api])


class IdentityTest(unittest.TestCase):
    def test_sans_live_under_the_internal_zone(self):
        self.assertEqual(san("guardian", "nchat-prod"), "guardian.nchat-prod.k3s.nic-labs.com")
        require_internal_san("seaweedfs.nchat-dev.k3s.nic-labs.com")
        for name in ("clamav.nchat-dev.svc", "guardian.example.com", "nic-labs.com.evil.org", "*.nic-labs.com"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                require_internal_san(name)

    def test_profile_derives_every_peer_name(self):
        values = {
            "HELPER_IMAGE": "ghcr.io/nicrepository/nchat/clamav-signatures@sha256:" + "a" * 64,
            "FILE_IMAGE": "ghcr.io/nicrepository/nchat/file-service@sha256:" + "a" * 64,
            "SOURCE_SHA": "a" * 40, "STORAGE_CLASS": "local-path", "STORAGE_ACCESS_MODE": "ReadWriteOnce",
            "STORAGE_EVIDENCE_SHA256": "b" * 64, "APPROVAL": "SEC-1244", "MAX_AGE": "172800",
            "MIRROR": "https://mirror.nic-labs.com/clamav", "MIRROR_CIDR": "192.168.65.20/32",
            "RECEIPT_KID": "dev-1", "RECEIPT_EPOCH": "1", "SNAPSHOT_TMP": "2204Mi",
            "SNAPSHOT_DISK_REQUESTS": "2234Mi", "SNAPSHOT_DISK_LIMITS": "2304Mi", "EPHEMERAL_QUOTA": "16Gi",
            "EPHEMERAL_LIMIT_QUOTA": "24Gi", "EPHEMERAL_DEFAULT_REQUEST": "32Mi", "EPHEMERAL_DEFAULT_LIMIT": "256Mi",
            "VERIFIER_CPU_REQUEST": "50m", "VERIFIER_MEMORY_REQUEST": "64Mi", "VERIFIER_DISK_REQUEST": "16Mi",
            "VERIFIER_CPU_LIMIT": "250m", "VERIFIER_MEMORY_LIMIT": "128Mi", "VERIFIER_DISK_LIMIT": "64Mi",
        }
        with tempfile.TemporaryDirectory() as directory:
            profile = Path(directory) / "profile.json"
            profile.write_text(json.dumps(values))
            loaded = load_profile(profile, "nchat-dev")
            self.assertEqual(loaded["GUARDIAN_SAN"], "guardian.nchat-dev.k3s.nic-labs.com")
            self.assertEqual(loaded["SCANNER_GUARDIAN_SAN"], "scan-guardian.nchat-dev.k3s.nic-labs.com")
            self.assertEqual(loaded["VERIFIER_SAN"], "receipt-verifier.nchat-dev.k3s.nic-labs.com")
            self.assertEqual(loaded["SCANNER_VERIFIER_SAN"], "scan-verifier.nchat-dev.k3s.nic-labs.com")
            self.assertEqual(loaded["FILER_SAN"], "seaweedfs.nchat-dev.k3s.nic-labs.com")
            for overrides in ({"STORAGE_ACCESS_MODE": "ReadWriteOncePod"},
                              {"STORAGE_ACCESS_MODE": "ReadWriteMany"},
                              {"STORAGE_EVIDENCE_SHA256": "none"},
                              {"STORAGE_ACCESS_MODE": "ReadWriteMany", "STORAGE_CLASS": "nfs-rwx",
                               "STORAGE_EVIDENCE_SHA256": "b" * 64},
                              {"EPHEMERAL_DEFAULT_REQUEST": "512Mi", "EPHEMERAL_DEFAULT_LIMIT": "256Mi"},
                              {"EPHEMERAL_LIMIT_QUOTA": "none"}, {"EPHEMERAL_DEFAULT_LIMIT": "none"},
                              {"EPHEMERAL_QUOTA": "none"}):
                with self.subTest(overrides=overrides):
                    profile.write_text(json.dumps(values | overrides))
                    with self.assertRaises(ValueError):
                        load_profile(profile, "nchat-dev")
            profile.write_text(json.dumps(values | {"EPHEMERAL_LIMIT_QUOTA": "none", "EPHEMERAL_DEFAULT_LIMIT": "none"}))
            self.assertEqual(load_profile(profile, "nchat-dev")["EPHEMERAL_LIMIT_QUOTA"], "none")
            profile.write_text(json.dumps(values | {"STORAGE_ACCESS_MODE": "ReadWriteMany",
                                                    "STORAGE_CLASS": "nfs-rwx", "STORAGE_EVIDENCE_SHA256": "none"}))
            self.assertEqual(load_profile(profile, "nchat-dev")["STORAGE_ACCESS_MODE"], "ReadWriteMany")


class ActivationTest(unittest.TestCase):
    def test_activation_runs_guardian_updater_verifier_and_registrar(self):
        docs = [workload("Deployment", "clamav", "clamav"), workload("Deployment", "receipt-verifier", "receipt-verifier"),
                workload("CronJob", "clamav-signature-updater", "clamav-updater"),
                workload("CronJob", "clamav-signature-registrar", "clamav-signature-registrar")]
        for doc in docs:
            doc["spec"].update(replicas=0) if doc["kind"] == "Deployment" else doc["spec"].update(suspend=True)
        activate(docs)
        self.assertEqual([d["spec"].get("replicas", d["spec"].get("suspend")) for d in docs], [1, 1, False, False])


def gitops_tree(directory, extra=None):
    root = Path(directory) / "nchat-dev"
    root.mkdir()
    objects = {
        "configmap-nchat-config.yaml": config_map(),
        "sealedsecret-nchat-secrets.yaml": {"apiVersion": "bitnami.com/v1alpha1", "kind": "SealedSecret",
                                            "metadata": {"name": "nchat-secrets", "namespace": "nchat-dev"},
                                            "spec": {"encryptedData": {"KEY": "AgB..."}}},
        "statefulset-seaweedfs.yaml": {"kind": "StatefulSet", "metadata": {"name": "seaweedfs", "namespace": "nchat-dev"},
                                       "spec": {"serviceName": "seaweedfs", "selector": {"matchLabels": {"a": "b"}},
                                                "volumeClaimTemplates": [{"metadata": {"name": "data"},
                                                                          "spec": {"accessModes": ["ReadWriteOnce"]}}]}},
        "service-seaweedfs.yaml": {"kind": "Service", "metadata": {"name": "seaweedfs", "namespace": "nchat-dev"},
                                   "spec": {"selector": {COMPONENT: "seaweedfs"}}},
        **(extra or {}),
    }
    for name, doc in objects.items():
        (root / name).write_text(yaml.safe_dump(doc))
    (root / "kustomization.yaml").write_text(yaml.safe_dump({
        "apiVersion": "kustomize.config.k8s.io/v1beta1", "kind": "Kustomization", "resources": sorted(objects)}))
    return root


class GitOpsInputTest(unittest.TestCase):
    def test_reads_a_flat_listed_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            config, files = read_gitops_dir(gitops_tree(directory), "nchat-dev")
            self.assertEqual(len(config["resources"]), 4)
            self.assertEqual(files["service-seaweedfs.yaml"][0]["kind"], "Service")

    def test_rejects_symlinks_subdirectories_and_unlisted_or_foreign_input(self):
        def symlink(root):
            (root / "evil.yaml").symlink_to("/etc/hostname")
        def subdir(root):
            (root / "nested").mkdir()
        def unlisted(root):
            (root / "extra.yaml").write_text("kind: ConfigMap")
        def traversal(root):
            config = yaml.safe_load((root / "kustomization.yaml").read_text())
            config["resources"].append("../k3s-producao/nchat-prod")
            (root / "kustomization.yaml").write_text(yaml.safe_dump(config))
        def patches(root):
            config = yaml.safe_load((root / "kustomization.yaml").read_text())
            config["patches"] = [{"path": "x.yaml"}]
            (root / "kustomization.yaml").write_text(yaml.safe_dump(config))
        def foreign(root):
            (root / "service-seaweedfs.yaml").write_text(yaml.safe_dump(
                {"kind": "Service", "metadata": {"name": "seaweedfs", "namespace": "kube-system"}}))
        def secret(root):
            (root / "service-seaweedfs.yaml").write_text(yaml.safe_dump(
                {"kind": "Secret", "metadata": {"name": "x", "namespace": "nchat-dev"}, "data": {"k": "dg=="}}))
        for mutate in (symlink, subdir, unlisted, traversal, patches, foreign, secret):
            with self.subTest(case=mutate.__name__), tempfile.TemporaryDirectory() as directory:
                root = gitops_tree(directory)
                mutate(root)
                with self.assertRaises(ValueError):
                    read_gitops_dir(root, "nchat-dev")
        with tempfile.TemporaryDirectory() as directory:
            link = Path(directory) / "link"
            link.symlink_to(gitops_tree(directory), target_is_directory=True)
            with self.assertRaises(ValueError):
                read_gitops_dir(link, "nchat-dev")


def find(docs, kind):
    return next(doc for doc in docs if doc["kind"] == kind)


class GitOpsPreservationTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        _, self.files = read_gitops_dir(gitops_tree(self.directory.name), "nchat-dev")
        self.base = [doc for docs in self.files.values() for doc in docs]

    def test_unchanged_render_keeps_every_object_and_names_new_files(self):
        added = network_policy("nchat-allow-file-scan-worker-egress", "file-scan-worker", egress=[])
        out = deepcopy(self.base) + [added]
        verify_gitops_preservation(self.base, out, set())
        files, new = split_render(out, self.files)
        self.assertEqual(new, ["networkpolicy-nchat-allow-file-scan-worker-egress.yaml"])
        self.assertEqual(set(files) - set(self.files), set(new))

    def test_refuse_prune_pvc_recreation_selector_change_and_clear_secret(self):
        def drop(docs):
            docs.pop(0)
        def vct(docs):
            find(docs, "StatefulSet")["spec"]["volumeClaimTemplates"][0]["spec"]["accessModes"] = ["ReadWriteMany"]
        def service(docs):
            find(docs, "Service")["spec"]["selector"] = {COMPONENT: "other"}
        def sealed(docs):
            find(docs, "SealedSecret")["spec"]["encryptedData"]["KEY"] = "changed"
        def clear(docs):
            docs.append({"kind": "Secret", "metadata": {"name": "nchat-file-db-scanner", "namespace": "nchat-dev"}})
        def namespace(docs):
            docs[0]["metadata"]["namespace"] = "nchat-prod"
        for mutate in (drop, vct, service, sealed, clear, namespace):
            out = deepcopy(self.base)
            mutate(out)
            with self.subTest(case=mutate.__name__), self.assertRaises(ValueError):
                verify_gitops_preservation(self.base, out, set())

    def test_retired_objects_must_be_listed_and_absent(self):
        out = [doc for doc in deepcopy(self.base) if doc["kind"] != "ConfigMap"]
        verify_gitops_preservation(self.base, out, {("ConfigMap", "nchat-config")})
        with self.assertRaises(ValueError):
            verify_gitops_preservation(self.base, deepcopy(self.base), {("ConfigMap", "nchat-config")})

    def test_refuse_file_name_collision(self):
        clash = deepcopy(self.files["service-seaweedfs.yaml"][0])
        clash["metadata"]["name"] = "renamed"
        files = {**self.files, "service-renamed.yaml": []}
        with self.assertRaises(ValueError):
            split_render(self.base + [clash], files)


class PreparerGuardsTest(unittest.TestCase):
    def test_materialize_refuses_missing_candidates_and_unknown_placeholders(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with self.assertRaisesRegex(ValueError, "is missing"):
                materialize(root, root, "registrar", {})
            (root / "registrar.yaml.in").write_text("image: __HELPER_IMAGE__ __NEW__")
            with self.assertRaisesRegex(ValueError, "unknown placeholder __NEW__"):
                materialize(root, root, "registrar", {"HELPER_IMAGE": "x"})

    def test_evidence_is_tied_to_the_access_mode_and_the_reviewed_digest(self):
        with tempfile.TemporaryDirectory() as directory:
            path, digest = write_evidence(directory, evidence_record())
            rwo = {"STORAGE_ACCESS_MODE": "ReadWriteOnce", "STORAGE_CLASS": "local-path",
                   "STORAGE_EVIDENCE_SHA256": digest}
            args = Namespace(environment="nchat-dev", storage_evidence=path)
            self.assertEqual(load_evidence(args, rwo)["node"], NODE)
            for values, evidence, reason in (
                (rwo | {"STORAGE_EVIDENCE_SHA256": "f" * 64}, path, "differs from the reviewed"),
                (rwo, None, "requires --storage-evidence"),
                ({"STORAGE_ACCESS_MODE": "ReadWriteMany"}, path, "must not carry"),
            ):
                with self.subTest(reason=reason), self.assertRaisesRegex(ValueError, reason):
                    load_evidence(Namespace(environment="nchat-dev", storage_evidence=evidence), values)
            self.assertIsNone(load_evidence(Namespace(environment="nchat-dev", storage_evidence=None),
                                            {"STORAGE_ACCESS_MODE": "ReadWriteMany"}))

    def test_output_must_be_new_and_outside_the_sources(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with self.assertRaisesRegex(ValueError, "new directory"):
                check_output_location(root, [])
            with self.assertRaisesRegex(ValueError, "outside the source"):
                check_output_location(root / "inside", [root])
            check_output_location(root / "elsewhere", [root / "gitops"])

    def test_trust_ca_must_be_a_regular_file(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "regular file"):
                load_trust_ca(Path(directory))

    def test_new_postgres_clients_inherit_the_api_host_aliases(self):
        aliases = [{"ip": "192.168.61.10", "hostnames": ["vm-pg-prod-01.nic-labs.com"]}]
        api = workload("Deployment", "file-service-green", "file", {"containers": [{"name": "c"}],
                                                                     "hostAliases": aliases})
        scanner = workload("Deployment", "file-scan-worker", "file-scan-worker", {"containers": [
            {"name": "c", "env": [{"name": "DATABASE_URL", "valueFrom": {"secretKeyRef": {
                "name": "nchat-file-db-scanner", "key": "DATABASE_URL"}}}]}]})
        other = workload("Deployment", "chat", "chat")
        files = {"deployment-file-service-green.yaml": [api]}
        inherit_host_aliases([api, scanner, other], files)
        self.assertEqual(scanner["spec"]["template"]["spec"]["hostAliases"], aliases)
        self.assertNotIn("hostAliases", other["spec"]["template"]["spec"])
        api["spec"]["template"]["spec"].pop("hostAliases")
        inherit_host_aliases([api, other], files)
        self.assertNotIn("hostAliases", other["spec"]["template"]["spec"])

    def test_prepared_gitops_needs_an_api_and_unslotted_guardian(self):
        with self.assertRaisesRegex(ValueError, "no file-service API"):
            check_prepared_gitops([config_map()], "nchat-dev", {}, None)
        api = workload("Deployment", "file-service", "file")
        guardian = workload("Deployment", "clamav", "clamav", labels={"nchat.io/release-slot": "green"})
        with patch("guardian_rollout.verify_overlay"), patch("guardian_rollout.verify_secure_chain"), \
                patch("guardian_rollout.verify_filer_backend"), patch("guardian_rollout.resource"), \
                self.assertRaisesRegex(ValueError, "must not join a release slot"):
            check_prepared_gitops([api, guardian], "nchat-dev", {"deployment-file-service.yaml": [api]}, None)

    def test_listed_entry_must_be_a_regular_file(self):
        with tempfile.TemporaryDirectory() as directory:
            root = gitops_tree(directory)
            (root / "configmap-nchat-config.yaml").unlink()
            (root / "configmap-nchat-config.yaml").mkdir()
            with self.assertRaisesRegex(ValueError, "not a regular file"):
                read_gitops_dir(root, "nchat-dev")

    def test_cli_writes_a_flat_tree_with_unchanged_files_copied_byte_for_byte(self):
        with tempfile.TemporaryDirectory() as directory:
            root = gitops_tree(directory)
            _, files = read_gitops_dir(root, "nchat-dev")
            base = [doc for docs in files.values() for doc in docs]
            added = network_policy("extra", "x", egress=[])
            placed, new = split_render(base + [added], files)
            output = Path(directory) / "out"
            write_gitops(root, output, (yaml.safe_load((root / "kustomization.yaml").read_text()), files,
                                        placed, new, []))
            listed = yaml.safe_load((output / "kustomization.yaml").read_text())["resources"]
            self.assertEqual(listed, sorted(listed))
            self.assertIn("networkpolicy-extra.yaml", listed)
            self.assertEqual((output / "service-seaweedfs.yaml").read_bytes(),
                             (root / "service-seaweedfs.yaml").read_bytes())

    def test_main_reports_refusals_on_one_line(self):
        with tempfile.TemporaryDirectory() as directory:
            argv = ["guardian_rollout.py", "--environment", "nchat-dev", "--profile",
                    str(Path(directory) / "missing.json"), "--output", str(Path(directory) / "o"),
                    "--gitops-dir", directory]
            with patch("sys.argv", argv), self.assertRaises(SystemExit) as exit_code, \
                    patch("sys.stderr"):
                guardian_rollout.main()
            self.assertEqual(exit_code.exception.code, 1)
            with patch("sys.argv", argv[:7]), self.assertRaises(SystemExit) as exit_code, patch("sys.stderr"):
                guardian_rollout.main()
            self.assertEqual(exit_code.exception.code, 2)

    def test_run_dispatches_to_the_gitops_export_after_the_registry_check(self):
        args = Namespace(profile=Path("p"), environment="nchat-dev", gitops_dir=Path("g"))
        values = {"HELPER_IMAGE": "h", "FILE_IMAGE": "f", "SOURCE_SHA": "s", "STORAGE_ACCESS_MODE": "ReadWriteMany"}
        with patch("guardian_rollout.load_profile", return_value=values), \
                patch("guardian_rollout.load_evidence", return_value=None), \
                patch("guardian_rollout.verify_registry_image") as registry, \
                patch("guardian_rollout.build_gitops") as gitops, patch("guardian_rollout.build_rollout") as overlays:
            guardian_rollout.run(args)
            args.gitops_dir = None
            guardian_rollout.run(args)
        self.assertEqual(registry.call_count, 4)
        gitops.assert_called_once()
        overlays.assert_called_once()

    def test_build_gitops_loads_trust_and_writes(self):
        args = Namespace(output=Path("/nonexistent/out"), gitops_dir=Path("/nonexistent/g"),
                         trust_ca=Path("ca.pem"), environment="nchat-prod")
        with patch("guardian_rollout.load_trust_ca", return_value="PEM") as trust, \
                patch("guardian_rollout.prepare_gitops", return_value="prepared") as prepare, \
                patch("guardian_rollout.write_gitops") as write:
            guardian_rollout.build_gitops(args, {"v": 1}, None)
        trust.assert_called_once()
        self.assertEqual(prepare.call_args.args[4], "PEM")
        write.assert_called_once_with(args.gitops_dir, args.output, "prepared")


if __name__ == "__main__":
    unittest.main(verbosity=2)
