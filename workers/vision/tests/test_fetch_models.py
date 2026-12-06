"""Offline tests for fetch_models.py (no network access required)."""

from __future__ import annotations

import hashlib
import os
import subprocess
import sys
from pathlib import Path

import features as fx
import fetch_models

ROOT = Path(__file__).resolve().parents[1]


def test_specs_match_worker_model_files():
    assert {spec.group: spec.filename for spec in fetch_models.SPECS} == fx.MODEL_FILES
    for spec in fetch_models.SPECS:
        assert spec.url.startswith("https://storage.googleapis.com/mediapipe-models/")
        assert spec.url.endswith(spec.filename)
        assert spec.description


def run_fetch(*args: str, env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "fetch_models.py", *args],
        cwd=str(ROOT),
        env=env,
        capture_output=True,
        timeout=120,
    )


def test_check_reports_missing_models(tmp_path):
    models_dir = tmp_path / "models"
    models_dir.mkdir()
    proc = run_fetch("--check", env={**os.environ, "NSL_VISION_MODELS_DIR": str(models_dir)})
    assert proc.returncode == 1
    stdout = proc.stdout.decode()
    for name in fx.MODEL_FILES.values():
        assert name in stdout


def test_verify_rejects_empty_directory(tmp_path):
    models_dir = tmp_path / "models"
    models_dir.mkdir()
    proc = run_fetch("--verify", "--models-dir", str(models_dir), env=dict(os.environ))
    assert proc.returncode == 1
    assert "missing" in proc.stdout.decode()


def test_writer_is_atomic_for_checksums(tmp_path):
    directory = tmp_path / "models"
    directory.mkdir()
    fetch_models.save_checksums(directory, {"hand_landmarker.task": {"bytes": 1, "sha256": "abc"}})
    data = fetch_models.load_checksums(directory)
    assert data["hand_landmarker.task"]["sha256"] == "abc"
    leftovers = [p.name for p in directory.iterdir() if p.name.startswith(".")]
    assert leftovers == []


def test_sha256_of_file(tmp_path):
    path = tmp_path / "blob"
    path.write_bytes(b"nsl")
    assert fetch_models.sha256_of(path) == hashlib.sha256(b"nsl").hexdigest()
