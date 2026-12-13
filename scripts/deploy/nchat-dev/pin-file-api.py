"""Pin the API image in place, retaining the surrounding GitOps YAML bytes."""

import re
import sys
from pathlib import Path

import yaml

DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
IMAGE = "ghcr.io/nicrepository/nchat/file-service@"


def field(node, *path):
    for key in path:
        children = node.value if isinstance(node, yaml.MappingNode) else []
        matches = [value for name, value in children if name.value == key]
        if len(matches) > 1:
            raise ValueError(f"ambiguous YAML mapping key {key}")
        node = matches[0] if matches else None
    return node


def scalar(node):
    return node.value if isinstance(node, yaml.ScalarNode) else None


def targets(folder):
    manifests = sorted([*folder.glob("*.yaml"), *folder.glob("*.yml")])
    for manifest in manifests:
        if manifest.is_symlink():
            raise ValueError(f"runtime manifest is a symlink: {manifest.name}")
        source = manifest.read_bytes().decode("utf-8")
        try:
            for doc in yaml.compose_all(source, Loader=yaml.SafeLoader):
                identity = tuple(scalar(field(doc, *path)) for path in (
                    ("apiVersion",), ("kind",), ("metadata", "namespace"), ("metadata", "name"),
                ))
                if identity == ("apps/v1", "Deployment", "nchat-dev", "file-service"):
                    yield manifest, source, doc
        except yaml.YAMLError:
            raise ValueError(f"invalid runtime YAML: {manifest.name}") from None


def image_node(source, doc):
    # An alias can make an edit to the API scalar affect another container.
    document = source[doc.start_mark.index:doc.end_mark.index]
    if any(getattr(event, "anchor", None) for event in yaml.parse(document, Loader=yaml.SafeLoader)):
        raise ValueError("file-service Deployment uses YAML anchors or aliases")
    containers = field(doc, "spec", "template", "spec", "containers")
    children = containers.value if isinstance(containers, yaml.SequenceNode) else []
    matches = [child for child in children if scalar(field(child, "name")) == "file-service"]
    if len(matches) != 1:
        raise ValueError(f"expected one file-service API container, found {len(matches)}")
    return field(matches[0], "image")


def pin_file_api(folder, digest):
    if not DIGEST.fullmatch(digest):
        raise ValueError("invalid file-service image digest")
    selected = list(targets(folder))
    if len(selected) != 1:
        raise ValueError(f"expected one nchat-dev Deployment/file-service, found {len(selected)}")
    manifest, source, doc = selected[0]
    node = image_node(source, doc)
    value = scalar(node) or ""
    if not value.startswith(IMAGE) or not DIGEST.fullmatch(value.removeprefix(IMAGE)):
        raise ValueError("file-service API image is not pinned to its expected repository by digest")
    start, end = node.start_mark.index, node.end_mark.index
    quote = node.style or ""
    if quote not in {"", "'", '"'} or source[start:end] != quote + value + quote:
        raise ValueError("file-service API image requires an explicit scalar")
    manifest.write_bytes((source[:start] + quote + IMAGE + digest + quote + source[end:]).encode("utf-8"))


if __name__ == "__main__":
    try:
        folder, digest = sys.argv[1:]
        pin_file_api(Path(folder), digest)
    except (OSError, ValueError, yaml.YAMLError) as err:
        print(f"file-service pin failed: {err if isinstance(err, ValueError) else 'invalid manifest'}", file=sys.stderr)
        raise SystemExit(1) from None
