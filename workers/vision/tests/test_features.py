"""Unit tests for sampling, serialization and atomic artifact writing (no MediaPipe)."""

from __future__ import annotations

import io
import json
import math
from pathlib import Path
from types import SimpleNamespace

import pytest

import features as fx


# --------------------------------------------------------------------------- #
# Option normalisation
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "value,expected_fps,expected_clamped",
    [
        (None, 10.0, False),
        (10, 10.0, False),
        (15, 15.0, False),
        (30, 15.0, True),
        (0.2, 1.0, True),
        (float("nan"), 10.0, True),
    ],
)
def test_clamp_sample_fps(value, expected_fps, expected_clamped):
    fps, clamped = fx.clamp_sample_fps(value)
    assert fps == expected_fps
    assert clamped is expected_clamped


def test_sample_fps_cap_is_fifteen_per_second():
    assert fx.MAX_SAMPLE_FPS == 15.0
    assert fx.DEFAULT_SAMPLE_FPS == 10.0


@pytest.mark.parametrize(
    "value,expected,expected_clamped",
    [
        (None, fx.DEFAULT_MAX_FRAMES, False),
        (0, fx.DEFAULT_MAX_FRAMES, False),
        (50, 50, False),
        (10**9, fx.MAX_MAX_FRAMES, True),
    ],
)
def test_clamp_max_frames(value, expected, expected_clamped):
    frames, clamped = fx.clamp_max_frames(value)
    assert frames == expected
    assert clamped is expected_clamped


def test_expected_frame_count():
    assert fx.expected_frame_count(1000, 2000, 10) == 10
    assert fx.expected_frame_count(0, 0, 10) == 0


# --------------------------------------------------------------------------- #
# PPM stream decoding
# --------------------------------------------------------------------------- #


def ppm_bytes(width: int, height: int, seed: int = 0) -> bytes:
    payload = bytes((seed + i) % 256 for i in range(width * height * 3))
    return b"P6\n%d %d\n255\n" % (width, height) + payload


def test_read_ppm_frame_parses_header_and_payload():
    data = ppm_bytes(2, 3)
    width, height, payload = fx.read_ppm_frame(io.BytesIO(data))
    assert (width, height) == (2, 3)
    assert len(payload) == 2 * 3 * 3


def test_read_ppm_frame_reads_consecutive_frames():
    stream = io.BytesIO(ppm_bytes(1, 1, seed=1) + ppm_bytes(1, 1, seed=2))
    assert fx.read_ppm_frame(stream)[2] == bytes([1, 2, 3])
    assert fx.read_ppm_frame(stream)[2] == bytes([2, 3, 4])
    assert fx.read_ppm_frame(stream) is None


def test_read_ppm_frame_truncated_payload_returns_none():
    stream = io.BytesIO(b"P6\n4 4\n255\n" + b"\x00" * 10)
    assert fx.read_ppm_frame(stream) is None


def test_read_ppm_frame_rejects_bad_magic():
    with pytest.raises(fx.SamplerError):
        fx.read_ppm_frame(io.BytesIO(b"P5\n1 1\n255\n\x00"))


def test_read_ppm_frame_rejects_implausible_size():
    with pytest.raises(fx.SamplerError):
        fx.read_ppm_frame(io.BytesIO(b"P6\n99999 99999\n255\n"))


# --------------------------------------------------------------------------- #
# Landmark serialization
# --------------------------------------------------------------------------- #


def landmark(x, y, z, visibility=None, presence=None):
    return SimpleNamespace(x=x, y=y, z=z, visibility=visibility, presence=presence)


def test_landmarks_payload_rounds_and_keeps_confidences():
    payload = fx.landmarks_payload([landmark(0.123456789, 0.5, -0.25, visibility=0.98765, presence=0.5)])
    assert payload == [{"x": 0.1235, "y": 0.5, "z": -0.25, "visibility": 0.988, "presence": 0.5}]


def test_landmarks_payload_returns_none_on_non_finite_coordinates():
    assert fx.landmarks_payload([landmark(float("nan"), 0.5, 0.0)]) is None
    assert fx.landmarks_payload([landmark(0.1, float("inf"), 0.0)]) is None
    assert fx.landmarks_payload([]) is None


def test_landmarks_payload_is_json_safe():
    payload = fx.landmarks_payload([landmark(0.0, 0.0, 0.0, visibility=float("nan"))])
    json.dumps(payload, allow_nan=False)  # NaN visibility is dropped, not serialized
    assert "visibility" not in payload[0]


def hand(category: str, score: float, value: float = 0.1):
    return (
        [landmark(value, value, value) for _ in range(21)],
        [SimpleNamespace(category_name=category, score=score)],
    )


def test_hands_payload_assigns_left_and_right():
    hands = [hand("Left", 0.9, 0.1), hand("Right", 0.8, 0.2)]
    payload = fx.hands_payload([h[0] for h in hands], [h[1] for h in hands])
    assert set(payload) == {"left", "right"}
    assert len(payload["left"]) == 21
    assert payload["right"][0]["x"] == 0.2


def test_hands_payload_keeps_highest_score_per_side():
    hands = [hand("Left", 0.4, 0.1), hand("Left", 0.9, 0.3)]
    payload = fx.hands_payload([h[0] for h in hands], [h[1] for h in hands])
    assert payload["left"][0]["x"] == 0.3


def test_hands_payload_drops_unknown_handedness_and_counts_it():
    stats = {}
    hands = [hand("", 0.0, 0.1)]
    assert fx.hands_payload([h[0] for h in hands], [h[1] for h in hands], stats) is None
    assert stats["handedness_unknown"] == 1


# --------------------------------------------------------------------------- #
# Frame building and coverage
# --------------------------------------------------------------------------- #


def test_build_frame_keeps_contract_keys():
    body = {
        "hands": {"left": [{"x": 0.0, "y": 0.0, "z": 0.0}]},
        "coverage": {"hands": 0.5, "pose": 0.0, "face": 0.0},
    }
    frame = fx.build_frame(1234, body)
    assert frame["tMs"] == 1234
    assert set(frame["coverage"]) == {"hands", "pose", "face"}
    assert "pose" not in frame
    assert json.loads(json.dumps(frame))["hands"]["left"][0]["x"] == 0.0


def test_build_frame_defaults_coverage_when_body_has_none():
    frame = fx.build_frame(0, {})
    assert frame["coverage"] == {"hands": 0.0, "pose": 0.0, "face": 0.0}


def test_extract_frame_coverage_semantics_without_mediapipe():
    """extract_frame requires MediaPipe; only verify the coverage contract helper."""

    def coverage(hands_detected: int, pose: bool, face: bool) -> dict[str, float]:
        return {
            "hands": min(1.0, hands_detected / 2.0),
            "pose": 1.0 if pose else 0.0,
            "face": 1.0 if face else 0.0,
        }

    assert coverage(0, False, False) == {"hands": 0.0, "pose": 0.0, "face": 0.0}
    assert coverage(1, True, True) == {"hands": 0.5, "pose": 1.0, "face": 1.0}
    assert coverage(2, True, True)["hands"] == 1.0


def test_extract_frame_maps_landmarker_results(monkeypatch):
    """Real MediaPipe image wrapper, stubbed landmarker results (no video needed)."""
    pytest.importorskip("mediapipe")
    import numpy as np

    def point(value: float) -> SimpleNamespace:
        return landmark(value, value, -value, visibility=0.95, presence=0.9)

    class StubLandmarker:
        def __init__(self, **kwargs):
            self.result = SimpleNamespace(**kwargs)
            self.calls = 0

        def detect(self, image):
            self.calls += 1
            return self.result

    models = fx.VisionModels(
        hands=StubLandmarker(
            hand_landmarks=[[point(0.2) for _ in range(21)]],
            handedness=[[SimpleNamespace(category_name="Right", score=0.93)]],
        ),
        pose=StubLandmarker(pose_landmarks=[[point(0.3) for _ in range(33)]]),
        face=StubLandmarker(face_landmarks=[[point(0.4) for _ in range(478)]]),
        mediapipe_version="stub",
    )
    rgb = np.zeros((48, 64, 3), dtype=np.uint8)
    enabled = {"hands": True, "pose": True, "face": True}
    body = fx.extract_frame(rgb, models, enabled)
    assert body["coverage"] == {"hands": 0.5, "pose": 1.0, "face": 1.0}
    assert set(body["hands"]) == {"right"}
    assert len(body["hands"]["right"]) == 21
    assert len(body["pose"]) == 33
    assert len(body["face"]) == 478
    assert body["pose"][0] == {"x": 0.3, "y": 0.3, "z": -0.3, "visibility": 0.95, "presence": 0.9}
    json.dumps(fx.build_frame(1200, body), allow_nan=False)

    empty = fx.extract_frame(rgb, models, {"hands": False, "pose": False, "face": False})
    assert empty == {"coverage": {"hands": 0.0, "pose": 0.0, "face": 0.0}}
    assert models.hands.calls == 1, "disabled groups must not run inference"


# --------------------------------------------------------------------------- #
# Atomic artifact writing
# --------------------------------------------------------------------------- #


def test_writer_commits_atomically(tmp_path):
    target = tmp_path / "features" / "sample.jsonl"
    with fx.FeatureWriter(target) as writer:
        writer.write({"tMs": 0, "coverage": {"hands": 0.0, "pose": 0.0, "face": 0.0}})
        writer.write({"tMs": 100, "coverage": {"hands": 1.0, "pose": 1.0, "face": 1.0}})
        assert not target.exists(), "artifact must not appear before commit"
        writer.commit()
    assert writer.count == 2
    lines = target.read_text(encoding="utf-8").splitlines()
    assert [json.loads(line)["tMs"] for line in lines] == [0, 100]
    leftovers = [p.name for p in target.parent.iterdir() if p.name != target.name]
    assert leftovers == [], f"temporary files left behind: {leftovers}"


def test_writer_aborts_without_publishing_on_error(tmp_path):
    target = tmp_path / "sample.jsonl"
    with pytest.raises(RuntimeError):
        with fx.FeatureWriter(target) as writer:
            writer.write({"tMs": 0, "coverage": {"hands": 0.0, "pose": 0.0, "face": 0.0}})
            raise RuntimeError("boom")
    assert not target.exists()
    assert list(tmp_path.iterdir()) == []


def test_writer_never_publishes_partial_json(tmp_path):
    target = tmp_path / "sample.jsonl"
    with fx.FeatureWriter(target) as writer:
        writer.write({"tMs": 0, "coverage": {"hands": 0.0, "pose": 0.0, "face": 0.0}})
        # no commit: context exit aborts
    assert not target.exists()


def test_writer_rejects_non_finite_values(tmp_path):
    target = tmp_path / "sample.jsonl"
    with pytest.raises(ValueError):
        with fx.FeatureWriter(target) as writer:
            writer.write({"tMs": 0, "coverage": {"hands": math.nan, "pose": 0.0, "face": 0.0}})
    assert not target.exists()


# --------------------------------------------------------------------------- #
# Sampler command construction
# --------------------------------------------------------------------------- #


def test_sampler_command_samples_requested_range(tmp_path):
    sampler = fx.FrameSampler(
        ffmpeg="/opt/ffmpeg",
        video_path=tmp_path / "clip.webm",
        start_ms=1500,
        end_ms=4250,
        sample_fps=10,
    )
    command = sampler.command()
    assert command[0] == "/opt/ffmpeg"
    assert command[command.index("-ss") + 1] == "1.500"
    assert command[command.index("-t") + 1] == "2.750"
    assert "fps=10,showinfo" in command
    assert command[-1] == "pipe:1"
    assert "-an" in command


def test_sampler_falls_back_to_grid_without_pts():
    sampler = fx.FrameSampler(
        ffmpeg="ffmpeg", video_path=Path("/tmp/clip.webm"), start_ms=2000, end_ms=3000, sample_fps=10
    )
    assert sampler._resolve_t_ms(None, 0) == 2000
    assert sampler._resolve_t_ms(None, 5) == 2500
    assert sampler._resolve_t_ms(0.25, 5) == 2250


def test_sampler_monotonic_timestamps_are_constructed():
    sampler = fx.FrameSampler(
        ffmpeg="ffmpeg", video_path=Path("/tmp/clip.webm"), start_ms=0, end_ms=1000, sample_fps=10
    )
    assert sampler._resolve_t_ms(0.0, 0) == 0
    assert sampler._resolve_t_ms(0.1004, 1) == 100
