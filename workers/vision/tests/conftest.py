"""Shared helpers for the vision worker tests.

Tests either exercise pure functions in-process or run ``worker.py`` exactly like
the Go service does: one JSON request on stdin, one JSON response on stdout.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any, Optional

import pytest

import features as fx

ROOT = Path(__file__).resolve().parents[1]


def run_worker(
    request: dict[str, Any] | str,
    timeout: float = 240.0,
    env: Optional[dict[str, str]] = None,
) -> tuple[int, Optional[dict[str, Any]], str]:
    """Execute worker.py with one request; return (returncode, parsed JSON, stderr)."""
    payload = request if isinstance(request, str) else json.dumps(request)
    child_env = dict(os.environ)
    if env:
        child_env.update(env)
    proc = subprocess.run(
        [sys.executable, "worker.py"],
        input=payload.encode("utf-8"),
        cwd=str(ROOT),
        env=child_env,
        capture_output=True,
        timeout=timeout,
    )
    stderr = proc.stderr.decode("utf-8", "replace")
    stdout = proc.stdout.decode("utf-8", "replace").strip()
    parsed: Optional[dict[str, Any]] = None
    if stdout:
        try:
            parsed = json.loads(stdout)
        except json.JSONDecodeError:
            parsed = None
    return proc.returncode, parsed, stderr


def extract_request(video: Path, features_path: Path, start_ms: int = 0, end_ms: int = 1000, **options: Any) -> dict[str, Any]:
    request: dict[str, Any] = {
        "protocolVersion": "1.0",
        "jobId": "test-job",
        "kind": "extract_features",
        "input": {"videoPath": str(video), "startMs": start_ms, "endMs": end_ms},
        "output": {"featuresPath": str(features_path)},
    }
    if options:
        request["options"] = options
    return request


@pytest.fixture(scope="session")
def ffmpeg() -> str:
    path = fx.find_ffmpeg()
    if not path:
        pytest.skip("ffmpeg not available (PATH or .tools/ffmpeg/ffmpeg); set NSL_FFMPEG to enable")
    return path


@pytest.fixture(scope="session")
def models() -> Path:
    directory = fx.models_dir()
    missing = fx.missing_models(directory, fx.ALL_GROUPS)
    if missing:
        pytest.skip(
            "MediaPipe model bundles missing in "
            f"{directory}: {', '.join(missing)}; run `uv run python fetch_models.py`"
        )
    if fx.mediapipe_version() is None:
        pytest.skip("mediapipe is not importable in this environment; run `uv sync`")
    return directory


def make_clip(ffmpeg: str, path: Path, seconds: float = 1.0, size: str = "320x240", rate: int = 30) -> Path:
    cmd = [
        ffmpeg,
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        f"testsrc=size={size}:rate={rate}:duration={seconds}",
        "-an",
        "-c:v",
        "libvpx-vp9",
        "-b:v",
        "200k",
        "-pix_fmt",
        "yuv420p",
        str(path),
    ]
    proc = subprocess.run(cmd, capture_output=True, timeout=120)
    if proc.returncode != 0:
        stderr = proc.stderr.decode("utf-8", "replace").strip()
        pytest.skip(f"ffmpeg could not build the synthetic clip: {stderr[-400:]}")
    return path
