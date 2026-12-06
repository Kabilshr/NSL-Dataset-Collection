#!/usr/bin/env python3
"""Fetch the official MediaPipe Tasks model bundles used by the vision worker.

The assets are Google-published, versioned bundles served from
``storage.googleapis.com/mediapipe-models`` and cached in ``models/`` (gitignored,
never committed). Each bundle is a few megabytes; this script downloads only what
is missing and writes a ``checksums.json`` so later runs can be verified offline.

Usage:
    uv run python fetch_models.py            # download missing bundles
    uv run python fetch_models.py --check    # report missing bundles, exit 1 if any
    uv run python fetch_models.py --only hands --only face
    uv run python fetch_models.py --force    # re-download even if present
    uv run python fetch_models.py --verify   # compare sizes/SHA-256 with checksums.json

The model directory can be redirected with ``NSL_VISION_MODELS_DIR``. No system
installation is performed and nothing outside the model directory is touched.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import tempfile
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path

import features as fx

CHUNK = 1 << 20
TIMEOUT_SECONDS = 120
CHECKSUMS_NAME = "checksums.json"


@dataclass(frozen=True)
class ModelSpec:
    group: str
    filename: str
    url: str
    description: str


BASE = "https://storage.googleapis.com/mediapipe-models"

SPECS: tuple[ModelSpec, ...] = (
    ModelSpec(
        group="hands",
        filename="hand_landmarker.task",
        url=f"{BASE}/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
        description="HandLandmarker, 21 landmarks, float16 v1",
    ),
    ModelSpec(
        group="pose",
        filename="pose_landmarker_lite.task",
        url=f"{BASE}/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task",
        description="PoseLandmarker lite, 33 landmarks, float16 v1",
    ),
    ModelSpec(
        group="face",
        filename="face_landmarker.task",
        url=f"{BASE}/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
        description="FaceLandmarker, 478 landmarks, float16 v1",
    ),
)

SPECS_BY_GROUP = {spec.group: spec for spec in SPECS}


def log(message: str) -> None:
    print(f"fetch-models: {message}", file=sys.stderr, flush=True)


def checksums_path(directory: Path) -> Path:
    return directory / CHECKSUMS_NAME


def load_checksums(directory: Path) -> dict[str, dict[str, object]]:
    path = checksums_path(directory)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def save_checksums(directory: Path, data: dict[str, dict[str, object]]) -> None:
    path = checksums_path(directory)
    tmp = path.parent / f".{path.name}.tmp-{os.getpid()}"
    tmp.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(CHUNK), b""):
            digest.update(block)
    return digest.hexdigest()


def download(spec: ModelSpec, directory: Path) -> dict[str, object]:
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / spec.filename
    log(f"downloading {spec.filename} <- {spec.url}")
    request = urllib.request.Request(spec.url, headers={"User-Agent": "nsl-vision-worker/0.1"})
    digest = hashlib.sha256()
    size = 0
    fd, tmp_name = tempfile.mkstemp(prefix=f".{spec.filename}.tmp-", dir=str(directory))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as out, urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            status = getattr(response, "status", 200)
            if status != 200:
                raise RuntimeError(f"unexpected HTTP status {status} for {spec.url}")
            for block in iter(lambda: response.read(CHUNK), b""):
                out.write(block)
                digest.update(block)
                size += len(block)
        if size == 0:
            raise RuntimeError(f"downloaded 0 bytes from {spec.url}")
        os.replace(tmp_path, target)
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, RuntimeError) as exc:
        tmp_path.unlink(missing_ok=True)
        raise RuntimeError(f"download failed for {spec.url}: {exc}") from exc
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise
    log(f"wrote {target} ({size} bytes, sha256 {digest.hexdigest()})")
    return {"url": spec.url, "bytes": size, "sha256": digest.hexdigest()}


def verify_directory(directory: Path) -> list[str]:
    problems: list[str] = []
    recorded = load_checksums(directory)
    for spec in SPECS:
        path = directory / spec.filename
        if not path.is_file():
            problems.append(f"{spec.filename}: missing")
            continue
        entry = recorded.get(spec.filename)
        if not isinstance(entry, dict):
            problems.append(f"{spec.filename}: present but not recorded in {CHECKSUMS_NAME}")
            continue
        if entry.get("bytes") != path.stat().st_size:
            problems.append(f"{spec.filename}: size {path.stat().st_size} != recorded {entry.get('bytes')}")
            continue
        if entry.get("sha256") != sha256_of(path):
            problems.append(f"{spec.filename}: sha256 does not match {CHECKSUMS_NAME}")
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Fetch MediaPipe Tasks model bundles for the vision worker.")
    parser.add_argument("--models-dir", default=None, help="override the model directory (default: NSL_VISION_MODELS_DIR or ./models)")
    parser.add_argument("--check", action="store_true", help="report missing bundles and exit 1 if any are missing")
    parser.add_argument("--force", action="store_true", help="re-download bundles even when already present")
    parser.add_argument("--verify", action="store_true", help="verify sizes and SHA-256 against checksums.json")
    parser.add_argument("--only", action="append", choices=sorted(SPECS_BY_GROUP), help="restrict to one group; repeatable")
    args = parser.parse_args(argv)

    directory = Path(args.models_dir).expanduser() if args.models_dir else fx.models_dir()

    if args.check:
        absent = [spec.filename for spec in SPECS if not (directory / spec.filename).is_file()]
        if absent:
            print(f"missing in {directory}: {', '.join(absent)}", file=sys.stdout)
            return 1
        print(f"all {len(SPECS)} model bundles present in {directory}")
        return 0

    if args.verify:
        problems = verify_directory(directory)
        if problems:
            for problem in problems:
                print(problem, file=sys.stdout)
            return 1
        print(f"verified {len(SPECS)} model bundles in {directory}")
        return 0

    wanted = [SPECS_BY_GROUP[group] for group in args.only] if args.only else list(SPECS)
    recorded = load_checksums(directory)
    failures: list[str] = []
    for spec in wanted:
        target = directory / spec.filename
        if target.is_file() and target.stat().st_size > 0 and not args.force:
            log(f"present, skipping {spec.filename} ({target.stat().st_size} bytes)")
            continue
        try:
            recorded[spec.filename] = download(spec, directory)
        except RuntimeError as exc:
            failures.append(str(exc))
            log(str(exc))
    if recorded:
        save_checksums(directory, recorded)
    if failures:
        log(f"{len(failures)} of {len(wanted)} downloads failed")
        return 1
    log(f"model bundles ready in {directory}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
