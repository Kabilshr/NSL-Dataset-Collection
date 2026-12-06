"""Protocol-level tests: request validation, health, and failure codes."""

from __future__ import annotations

import platform

import pytest

import features as fx
from conftest import extract_request, run_worker


def test_health_succeeds_without_models():
    code, response, stderr = run_worker({"protocolVersion": "1.0", "jobId": "health-1", "kind": "health"})
    assert code == 0, stderr
    assert response is not None, stderr
    assert response["protocolVersion"] == "1.0"
    assert response["jobId"] == "health-1"
    assert response["ok"] is True
    result = response["result"]
    assert result["kind"] == "health"
    health = result["health"]
    assert health["pythonVersion"] == platform.python_version()
    assert health["pythonVersion"].startswith("3.11")
    assert isinstance(health["missingModels"], list)
    assert set(health["missingModels"]) <= set(fx.MODEL_FILES.values())
    if fx.mediapipe_version() is not None:
        assert health["mediapipeVersion"] == fx.mediapipe_version()


def test_stdout_carries_exactly_one_json_object():
    code, response, _stderr = run_worker({"protocolVersion": "1.0", "jobId": "h", "kind": "health"})
    assert code == 0
    assert isinstance(response, dict)


@pytest.mark.parametrize(
    "payload,expected_code",
    [
        ("", "bad_request"),
        ("{not json", "bad_request"),
        ("[]", "bad_request"),
        ('{"protocolVersion":"1.0"}', "bad_request"),
    ],
)
def test_malformed_requests_are_rejected(payload, expected_code):
    code, response, stderr = run_worker(payload)
    assert code == 0, stderr
    assert response is not None
    assert response["ok"] is False
    assert response["error"]["code"] == expected_code
    assert response["jobId"] == "unknown"


def test_unsupported_protocol_version():
    code, response, _ = run_worker({"protocolVersion": "2.0", "jobId": "job-2", "kind": "health"})
    assert code == 0
    assert response["ok"] is False
    assert response["error"]["code"] == "unsupported_protocol"
    assert response["jobId"] == "job-2"


def test_unknown_kind_rejected():
    code, response, _ = run_worker({"protocolVersion": "1.0", "jobId": "job-3", "kind": "delete_everything"})
    assert code == 0
    assert response["ok"] is False
    assert response["error"]["code"] == "bad_request"


def test_extract_requires_input(tmp_path):
    request = {"protocolVersion": "1.0", "jobId": "job-4", "kind": "extract_features"}
    code, response, _ = run_worker(request)
    assert code == 0
    assert response["ok"] is False
    assert response["error"]["code"] == "bad_request"


def test_extract_rejects_relative_paths(tmp_path):
    request = {
        "protocolVersion": "1.0",
        "jobId": "job-5",
        "kind": "extract_features",
        "input": {"videoPath": "relative.webm", "startMs": 0, "endMs": 1000},
        "output": {"featuresPath": str(tmp_path / "out.jsonl")},
    }
    code, response, _ = run_worker(request)
    assert code == 0
    assert response["ok"] is False
    assert response["error"]["code"] == "bad_request"


def test_extract_reports_missing_video(tmp_path):
    request = extract_request(tmp_path / "absent.webm", tmp_path / "out.jsonl")
    code, response, _ = run_worker(request)
    assert code == 0
    assert response["ok"] is False
    assert response["error"]["code"] == "video_missing"


def test_invalid_range_rejected(tmp_path):
    video = tmp_path / "clip.webm"
    video.write_bytes(b"\x00")
    request = extract_request(video, tmp_path / "out.jsonl", start_ms=2000, end_ms=1000)
    code, response, _ = run_worker(request)
    assert code == 0
    assert response["ok"] is False
    assert response["error"]["code"] == "invalid_range"


def test_missing_models_fail_with_models_missing(tmp_path):
    if fx.mediapipe_version() is None:
        pytest.skip("mediapipe is not importable; cannot exercise the model load path")
    video = tmp_path / "clip.webm"
    video.write_bytes(b"\x00")
    empty_models = tmp_path / "models"
    empty_models.mkdir()
    request = extract_request(video, tmp_path / "out.jsonl", includeFace=False, includePose=False)
    code, response, stderr = run_worker(request, env={"NSL_VISION_MODELS_DIR": str(empty_models)})
    assert code == 0, stderr
    assert response["ok"] is False
    assert response["error"]["code"] == "models_missing"
    assert "hand_landmarker.task" in response["error"]["detail"]["missing"]
    assert not (tmp_path / "out.jsonl").exists()


def test_request_size_is_bounded():
    oversized = "x" * ((1 << 20) + 16)
    code, response, _ = run_worker(oversized)
    assert code == 0
    assert response["ok"] is False
    assert response["error"]["code"] == "bad_request"
