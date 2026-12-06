"""Synthetic-video tests: real FFmpeg decode, then the full worker when models exist."""

from __future__ import annotations

import json
import math

import pytest

import features as fx
from conftest import extract_request, make_clip, run_worker


def test_sampler_streams_pts_timestamps(ffmpeg, tmp_path):
    """Decode path only: 1 s lavfi clip -> ~10 frames with monotonic, real timestamps."""
    clip = make_clip(ffmpeg, tmp_path / "clip.webm", seconds=1.0)
    sampler = fx.FrameSampler(
        ffmpeg=ffmpeg,
        video_path=clip,
        start_ms=0,
        end_ms=1000,
        sample_fps=10,
        max_frames=500,
    )
    frames = list(sampler.frames())
    assert 8 <= len(frames) <= 12, [frame.t_ms for frame in frames]
    timestamps = [frame.t_ms for frame in frames]
    assert timestamps == sorted(timestamps)
    assert len(set(timestamps)) == len(timestamps), "timestamps must be strictly increasing"
    assert all(0 <= t <= 1000 for t in timestamps), timestamps
    assert 0 <= timestamps[0] <= 50
    # a 1.000 s clip at 30 fps holds frames 0.000-0.967 s, so the last grid sample is 900 ms
    assert 850 <= timestamps[-1] <= 1000
    assert "pts_unavailable_using_grid" not in sampler.warnings, sampler.stderr_tail[-5:]
    for frame in frames:
        assert frame.rgb.shape == (240, 320, 3)
        assert frame.rgb.dtype.name == "uint8"
    assert all(abs(t - i * 100) <= 45 for i, t in enumerate(timestamps))


def test_sampler_reports_empty_range(ffmpeg, tmp_path):
    clip = make_clip(ffmpeg, tmp_path / "clip.webm", seconds=1.0)
    sampler = fx.FrameSampler(ffmpeg=ffmpeg, video_path=clip, start_ms=20000, end_ms=21000, sample_fps=10)
    with pytest.raises(fx.SamplerError) as excinfo:
        list(sampler.frames())
    assert excinfo.value.kind == "empty"


def test_sampler_honours_max_frames(ffmpeg, tmp_path):
    clip = make_clip(ffmpeg, tmp_path / "clip.webm", seconds=1.0)
    sampler = fx.FrameSampler(
        ffmpeg=ffmpeg, video_path=clip, start_ms=0, end_ms=1000, sample_fps=10, max_frames=3
    )
    frames = list(sampler.frames())
    assert len(frames) == 3
    assert sampler.truncated is True


def test_worker_extracts_synthetic_clip(ffmpeg, models, tmp_path):
    clip = make_clip(ffmpeg, tmp_path / "clip.webm", seconds=1.0)
    target = tmp_path / "features" / "job.jsonl"
    target.parent.mkdir()

    code, response, stderr = run_worker(extract_request(clip, target, 0, 1000))
    assert code == 0, stderr
    assert response is not None, stderr
    assert response["ok"] is True, response
    result = response["result"]
    assert result["kind"] == "extract_features"
    assert result["featuresPath"] == str(target)
    assert result["frameCount"] == len(target.read_text(encoding="utf-8").splitlines())
    assert 8 <= result["frameCount"] <= 12

    meta = result["meta"]
    assert meta["formatVersion"] == fx.FEATURES_FORMAT_VERSION
    assert meta["sourcePath"] == str(clip)
    assert meta["startMs"] == 0 and meta["endMs"] == 1000
    assert meta["sampleFps"] == 10.0
    assert meta["frameCount"] == result["frameCount"]
    assert meta["model"] == "mediapipe-tasks"
    assert meta["modelVersion"].startswith("mediapipe-")
    assert meta["createdAtMs"] > 0

    frames = [json.loads(line) for line in target.read_text(encoding="utf-8").splitlines()]
    timestamps = [frame["tMs"] for frame in frames]
    assert timestamps == sorted(timestamps)
    assert len(set(timestamps)) == len(timestamps)
    assert all(0 <= t <= 1000 for t in timestamps)
    for frame in frames:
        assert set(frame["coverage"]) == {"hands", "pose", "face"}
        for value in frame["coverage"].values():
            assert 0.0 <= value <= 1.0
        for group in ("hands", "pose", "face"):
            if group not in frame:
                assert frame["coverage"][group] == 0.0
        if "pose" in frame:
            assert len(frame["pose"]) == 33
        if "face" in frame:
            assert len(frame["face"]) == 478
        if "hands" in frame:
            for side in frame["hands"]:
                assert side in ("left", "right")
                assert len(frame["hands"][side]) == 21
        for group in ("pose", "face"):
            for point in frame.get(group, []):
                assert math.isfinite(point["x"]) and math.isfinite(point["y"]) and math.isfinite(point["z"])
                assert -1.0 <= point["x"] <= 2.0
                assert -1.0 <= point["y"] <= 2.0
                assert abs(point["z"]) <= 10.0

    leftovers = [p.name for p in target.parent.iterdir() if p.name != target.name]
    assert leftovers == [], f"temporary files left behind: {leftovers}"


def test_worker_clamps_sample_fps_and_records_it(ffmpeg, models, tmp_path):
    clip = make_clip(ffmpeg, tmp_path / "clip.webm", seconds=1.0)
    target = tmp_path / "out.jsonl"
    code, response, stderr = run_worker(extract_request(clip, target, 0, 1000, sampleFps=60, maxFrames=5))
    assert code == 0, stderr
    assert response["ok"] is True, response
    meta = response["result"]["meta"]
    assert meta["sampleFps"] == 15.0
    assert "clamped" in meta["notes"]
    assert response["result"]["frameCount"] <= 5


def test_worker_rejects_all_groups_disabled(ffmpeg, tmp_path):
    clip = make_clip(ffmpeg, tmp_path / "clip.webm", seconds=0.5)
    request = extract_request(
        clip, tmp_path / "out.jsonl", 0, 500, includeHands=False, includePose=False, includeFace=False
    )
    code, response, _ = run_worker(request)
    assert code == 0
    assert response["ok"] is False
    assert response["error"]["code"] == "bad_request"


def test_worker_reports_decode_failed_for_undecodable_file(ffmpeg, models, tmp_path):
    broken = tmp_path / "broken.webm"
    broken.write_bytes(b"this is not a video container" * 200)
    target = tmp_path / "out.jsonl"
    code, response, stderr = run_worker(extract_request(broken, target, 0, 1000))
    assert code == 0, stderr
    assert response["ok"] is False, response
    assert response["error"]["code"] == "decode_failed"
    assert not target.exists()
    assert [p.name for p in tmp_path.iterdir() if p.name.startswith(".")] == []
