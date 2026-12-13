"""Render a dormant nchat-dev candidate, never apply it or change the live overlay."""
import argparse
import ipaddress
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/ci"))
from guardian_rollout import finalize_file  # noqa: E402
from test_clamav_guardian_contract import load_storage_evidence  # noqa: E402


def storage_inputs(args):
    """RWX by default; RWO only with a validated same-node qualification record."""
    if args.storage_evidence is None:
        if args.storage_class == "local-path":
            raise ValueError("local-path is RWO: pass its same-node qualification record (--storage-evidence)")
        return {"STORAGE_ACCESS_MODE": "ReadWriteMany", "STORAGE_EVIDENCE_SHA256": "none"}, None
    evidence = load_storage_evidence(args.storage_evidence, "nchat-dev", args.storage_class)
    return {"STORAGE_ACCESS_MODE": "ReadWriteOnce", "STORAGE_EVIDENCE_SHA256": evidence["sha256"]}, evidence["node"]


def approved_inputs(args):
    if not re.fullmatch(r"[a-z0-9./_-]+@sha256:[a-f0-9]{64}", args.helper_image):
        raise ValueError("a reviewed helper registry digest is required")
    if not re.fullmatch(r"[a-z0-9.-]+", args.storage_class):
        raise ValueError("an explicit StorageClass is required")
    if not 0 < args.max_age <= 31536000 or not re.fullmatch(r"[A-Za-z0-9_/#.-]+", args.approval):
        raise ValueError("explicit age and approved policy reference required")
    if not re.fullmatch(r"https://[A-Za-z0-9.-]+(?::443)?(?:/[A-Za-z0-9_/-]*)?", args.mirror):
        raise ValueError("an approved private HTTPS mirror on 443 is required")
    network = ipaddress.ip_network(args.mirror_cidr, strict=True)
    if network.num_addresses != 1:
        raise ValueError("one approved mirror IP (/32 or /128) is required")
    if args.scanner_guardian_san != "scan-guardian.nchat-dev.k3s.nic-labs.com":
        raise ValueError("an exact dev scanner DNS SAN is required")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", args.receipt_kid) or args.receipt_epoch < 1:
        raise ValueError("a provisioned receipt key ID and positive policy epoch are required")
    storage, node = storage_inputs(args)
    return {"HELPER_IMAGE": args.helper_image, "STORAGE_CLASS": args.storage_class,
            "MAX_AGE": str(args.max_age), "APPROVAL": args.approval,
            "MIRROR": args.mirror, "MIRROR_CIDR": str(network),
            "SCANNER_GUARDIAN_SAN": args.scanner_guardian_san, "RECEIPT_KID": args.receipt_kid,
            "RECEIPT_EPOCH": str(args.receipt_epoch), **storage}, node


def render(args):
    values, node = approved_inputs(args)
    with tempfile.TemporaryDirectory(prefix="nchat-signatures-render-") as directory:
        tree = Path(directory)
        shutil.copytree(ROOT / "infra/k8s/base/services/clamav", tree / "base/services/clamav")
        candidate = tree / "candidates/clamav-signatures"
        candidate.mkdir(parents=True)
        unit = ("kustomization", "consumer-patch", "network-policy", "service-patch", "storage", "updater",
                "registrar")
        for name in unit:
            source = ROOT / "infra/k8s/candidates/clamav-signatures" / (name + ".yaml.in")
            if not source.is_file():
                raise ValueError(f"candidate {source.name} is missing; the unit is incomplete without it")
            text = source.read_text()
            for placeholder, value in values.items():
                text = text.replace("__" + placeholder + "__", value)
            if re.search(r"__[A-Z0-9_]+__", text):
                raise ValueError(f"unresolved configuration in {source.name}")
            target = candidate / source.name.removesuffix(".in")
            target.write_text(text)
            if name != "kustomization":
                finalize_file(target, "nchat-dev", node, active=False)
        subprocess.run(["kustomize", "build", str(candidate)], check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("helper-image", "storage-class", "approval", "mirror", "mirror-cidr", "scanner-guardian-san", "receipt-kid"):
        parser.add_argument("--" + option, required=True)
    parser.add_argument("--max-age", required=True, type=int)
    parser.add_argument("--receipt-epoch", required=True, type=int)
    parser.add_argument("--storage-evidence", type=Path)
    render(parser.parse_args())
