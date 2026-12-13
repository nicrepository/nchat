#!/usr/bin/env python3
"""Local self-test of the dormant nchat-dev signature render (no cluster access)."""
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from argparse import Namespace
from pathlib import Path

import yaml

SCRIPT = Path(__file__).with_name("render-clamav-signatures.py")
SPEC = importlib.util.spec_from_file_location("render_clamav_signatures", SCRIPT)
RENDER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(RENDER)


def arguments(**overrides):
    values = dict(helper_image="ghcr.io/nicrepository/nchat/clamav-signatures@sha256:" + "b" * 64,
                  storage_class="nfs-rwx", approval="SEC-1244", max_age=172800,
                  mirror="https://mirror.nic-labs.com/clamav", mirror_cidr="192.168.65.20/32",
                  scanner_guardian_san="scan-guardian.nchat-dev.k3s.nic-labs.com",
                  receipt_kid="dev-1", receipt_epoch=1, storage_evidence=None)
    return Namespace(**(values | overrides))


def evidence(directory):
    path = Path(directory) / "evidence.json"
    path.write_text(json.dumps({
        "schema": "nchat.io/clamav-signature-storage-qualification/v1", "environment": "nchat-dev",
        "node": "vm-dev-01", "storageClass": "local-path", "accessMode": "ReadWriteOnce", "filesystem": "ext4",
        "uid": 100, "gid": 101, "fsGroup": 101,
        "pods": {"writer": "updater", "readers": ["guardian"], "sameNode": True, "concurrentMount": True},
        "checks": dict.fromkeys(("locking", "visibility", "atomicRename", "fsync", "recovery", "permissions"),
                                "passed"),
        "executedAt": "2026-11-30T18:00:00Z", "operator": "TEST-ONLY", "logSha256": "c" * 64}))
    return path


class RenderInputsTest(unittest.TestCase):
    def test_rwx_inputs_need_an_rwx_class(self):
        self.assertEqual(RENDER.approved_inputs(arguments())[0]["STORAGE_ACCESS_MODE"], "ReadWriteMany")
        with self.assertRaisesRegex(ValueError, "RWO"):
            RENDER.approved_inputs(arguments(storage_class="local-path"))

    def test_reject_malformed_inputs(self):
        for overrides in ({"storage_class": "Bad Class"}, {"helper_image": "clamav-signatures:latest"},
                          {"max_age": 0}, {"mirror": "http://mirror"}, {"mirror_cidr": "10.0.0.0/24"},
                          {"receipt_epoch": 0}):
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                RENDER.approved_inputs(arguments(**overrides))

    def test_peer_name_must_be_the_internal_dev_identity(self):
        for name in ("scan-guardian.nchat-dev.svc", "scan-guardian.nchat-prod.k3s.nic-labs.com"):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "scanner DNS SAN"):
                RENDER.approved_inputs(arguments(scanner_guardian_san=name))

    def test_rwo_render_pins_the_store_consumers(self):
        with tempfile.TemporaryDirectory() as directory:
            args = arguments(storage_class="local-path", storage_evidence=evidence(directory))
            result = subprocess.run([sys.executable, str(SCRIPT), *flags(args)], capture_output=True, text=True)
        if not (SCRIPT.parents[2] / "infra/k8s/candidates/clamav-signatures/registrar.yaml.in").exists():
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("registrar.yaml.in is missing", result.stderr)
            return
        self.assertEqual(result.returncode, 0, result.stderr)
        output = result.stdout
        docs = [doc for doc in yaml.safe_load_all(output) if doc]
        claim = next(d for d in docs if d["kind"] == "PersistentVolumeClaim")
        self.assertEqual(claim["spec"]["accessModes"], ["ReadWriteOnce"])
        for doc in docs:
            if doc["kind"] in {"Deployment", "CronJob"}:
                spec = (doc["spec"]["jobTemplate"] if doc["kind"] == "CronJob" else doc)["spec"]["template"]["spec"]
                self.assertEqual(spec["nodeSelector"], {"kubernetes.io/hostname": "vm-dev-01"})
                self.assertIn(doc["spec"].get("replicas", doc["spec"].get("suspend")), (0, True))


def flags(args):
    result = []
    for key, value in vars(args).items():
        if value is not None:
            result += ["--" + key.replace("_", "-"), str(value)]
    return result


if __name__ == "__main__":
    unittest.main()
