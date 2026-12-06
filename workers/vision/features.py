"""Frame sampling, decoding and MediaPipe landmark extraction for the vision worker.

Design constraints (see AGENTS.md, docs/RECORDING-PROTOCOL.md):

* One sampled frame is decoded, converted and serialized at a time, so memory
  stays bounded regardless of clip length. Nothing is buffered per session.
* Timestamps come from the source frame presentation time reported by FFmpeg's
  ``showinfo`` filter; if that is unavailable the worker falls back to a fixed
  sampling grid and records the difference in the artifact notes.
* The artifact is written to a temporary file in the destination directory and
  renamed on success, so a crash never leaves a partial feature file at the
  published path.
* This module is importable without MediaPipe installed (``mediapipe`` is
  imported lazily inside :func:`load_models`), so health checks and unit tests
  work on a machine that cannot install the wheel.
"""

from __future__ import annotations

import json
import math
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterator, Optional

import numpy as np

FEATURES_FORMAT_VERSION = "features-v1"

DEFAULT_SAMPLE_FPS = 10.0
MIN_SAMPLE_FPS = 1.0
MAX_SAMPLE_FPS = 15.0
DEFAULT_MAX_FRAMES = 20000
MAX_MAX_FRAMES = 100000

# Model bundles expected by the worker, keyed by the option group that needs them.
MODEL_FILES: dict[str, str] = {
    "hands": "hand_landmarker.task",
    "pose": "pose_landmarker_lite.task",
    "face": "face_landmarker.task",
}
ALL_GROUPS: tuple[str, ...] = ("hands", "pose", "face")

MAX_FRAME_WIDTH = 8192
MAX_FRAME_HEIGHT = 8192
MAX_FRAME_BYTES = 64 * 1024 * 1024

SHOWINFO_PTS_RE = re.compile(r"pts_time:\s*(-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)")

COORD_DECIMALS = 4
CONFIDENCE_DECIMALS = 3


class SamplerError(RuntimeError):
    """Raised when FFmpeg cannot deliver frames for the requested range."""

    def __init__(self, message: str, kind: str = "decode") -> None:
        super().__init__(message)
        self.kind = kind


# --------------------------------------------------------------------------- #
# Paths and environment
# --------------------------------------------------------------------------- #


def repo_root() -> Path:
    """Repository root: this file lives at ``workers/vision/features.py``."""
    return Path(__file__).resolve().parents[2]


def models_dir() -> Path:
    override = os.environ.get("NSL_VISION_MODELS_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    return Path(__file__).resolve().parent / "models"


def find_ffmpeg() -> Optional[str]:
    """Locate FFmpeg: explicit env, PATH, then the repo-local ``.tools`` download."""
    for key in ("NSL_FFMPEG", "FFMPEG_PATH"):
        candidate = os.environ.get(key, "").strip()
        if candidate and Path(candidate).is_file() and os.access(candidate, os.X_OK):
            return candidate
    on_path = shutil.which("ffmpeg")
    if on_path:
        return on_path
    local = repo_root() / ".tools" / "ffmpeg" / "ffmpeg"
    if local.is_file() and os.access(local, os.X_OK):
        return str(local)
    return None


# --------------------------------------------------------------------------- #
# Option normalisation
# --------------------------------------------------------------------------- #


def clamp_sample_fps(value: Optional[float], default: float = DEFAULT_SAMPLE_FPS) -> tuple[float, bool]:
    """Return (fps, was_clamped). Values outside [MIN, MAX] are clamped, never silent."""
    if value is None:
        return float(default), False
    fps = float(value)
    if not math.isfinite(fps):
        return float(default), True
    if fps < MIN_SAMPLE_FPS:
        return MIN_SAMPLE_FPS, True
    if fps > MAX_SAMPLE_FPS:
        return MAX_SAMPLE_FPS, True
    return round(fps, 3), False


def clamp_max_frames(value: Optional[int], default: int = DEFAULT_MAX_FRAMES) -> tuple[int, bool]:
    """Return (max_frames, was_clamped). Keeps one artifact bounded by default."""
    if value is None or int(value) <= 0:
        return int(default), False
    frames = int(value)
    if frames > MAX_MAX_FRAMES:
        return MAX_MAX_FRAMES, True
    return frames, False


def expected_frame_count(start_ms: int, end_ms: int, sample_fps: float) -> int:
    duration_ms = max(0, int(end_ms) - int(start_ms))
    return max(0, int(math.ceil(duration_ms / 1000.0 * sample_fps)))


def missing_models(directory: Path, groups: tuple[str, ...] | list[str]) -> list[str]:
    absent = []
    for group in groups:
        name = MODEL_FILES.get(group)
        if name is None:
            continue
        path = Path(directory) / name
        if not path.is_file() or path.stat().st_size == 0:
            absent.append(name)
    return absent


def mediapipe_version() -> Optional[str]:
    try:
        import mediapipe  # noqa: PLC0415 - optional dependency by design

        return str(getattr(mediapipe, "__version__", "unknown"))
    except Exception:
        return None


# --------------------------------------------------------------------------- #
# PPM stream decoding
# --------------------------------------------------------------------------- #


def _read_token(stream: Any) -> Optional[bytes]:
    token = bytearray()
    while True:
        char = stream.read(1)
        if not char:
            return bytes(token) if token else None
        if char in b" \t\r\n":
            if token:
                return bytes(token)
            continue
        token += char


def _read_exact(stream: Any, size: int) -> Optional[bytes]:
    buffer = bytearray()
    while len(buffer) < size:
        chunk = stream.read(size - len(buffer))
        if not chunk:
            return None
        buffer += chunk
    return bytes(buffer)


def read_ppm_frame(stream: Any) -> Optional[tuple[int, int, bytes]]:
    """Read one binary PPM (P6) frame. Returns None at a clean end of stream.

    PPM framing avoids needing ffprobe dimensions and stays valid if the source
    resolution changes mid-stream; dimensions are validated before allocation so
    a corrupt header cannot trigger a large allocation.
    """
    magic = _read_token(stream)
    if magic is None:
        return None
    if magic != b"P6":
        raise SamplerError(f"unexpected FFmpeg stream token {magic[:24]!r}; expected a PPM P6 frame")
    width_token = _read_token(stream)
    height_token = _read_token(stream)
    maxval_token = _read_token(stream)
    if width_token is None or height_token is None or maxval_token is None:
        return None
    try:
        width = int(width_token)
        height = int(height_token)
        maxval = int(maxval_token)
    except ValueError as exc:
        raise SamplerError(f"corrupt PPM header: {width_token!r} {height_token!r} {maxval_token!r}") from exc
    if maxval != 255:
        raise SamplerError(f"unsupported PPM maxval {maxval}; expected 8-bit RGB")
    if not (0 < width <= MAX_FRAME_WIDTH) or not (0 < height <= MAX_FRAME_HEIGHT):
        raise SamplerError(f"implausible frame size {width}x{height}")
    size = width * height * 3
    if size > MAX_FRAME_BYTES:
        raise SamplerError(f"frame payload {size} bytes exceeds the {MAX_FRAME_BYTES} byte cap")
    data = _read_exact(stream, size)
    if data is None:
        return None
    return width, height, data


@dataclass
class DecodedFrame:
    t_ms: int
    rgb: "np.ndarray"


@dataclass
class FrameSampler:
    """Streams sampled frames for ``[start_ms, end_ms]`` from a video file.

    Sampling is done by FFmpeg's ``fps`` filter, so only source frames near the
    grid are decoded into our pipeline; the reported ``t_ms`` is the actual
    presentation time of the selected source frame when FFmpeg reports it.
    """

    ffmpeg: str
    video_path: Path
    start_ms: int
    end_ms: int
    sample_fps: float = DEFAULT_SAMPLE_FPS
    max_frames: int = DEFAULT_MAX_FRAMES
    log: Optional[Callable[[str], None]] = None

    frame_count: int = 0
    truncated: bool = False
    warnings: list[str] = field(default_factory=list)
    stderr_tail: list[str] = field(default_factory=list)
    return_code: Optional[int] = None
    _last_t_ms: Optional[int] = None

    def _log(self, message: str) -> None:
        if self.log is not None:
            self.log(message)

    def command(self) -> list[str]:
        duration_ms = max(0, self.end_ms - self.start_ms)
        return [
            self.ffmpeg,
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "info",
            "-ss",
            f"{self.start_ms / 1000.0:.3f}",
            "-i",
            str(self.video_path),
            "-t",
            f"{duration_ms / 1000.0:.3f}",
            "-map",
            "0:v:0",
            "-an",
            "-sn",
            "-dn",
            "-vf",
            f"fps={self.sample_fps:g},showinfo",
            "-pix_fmt",
            "rgb24",
            "-c:v",
            "ppm",
            "-f",
            "image2pipe",
            "pipe:1",
        ]

    def _resolve_t_ms(self, pts: Optional[float], index: int) -> int:
        if pts is None:
            return int(round(self.start_ms + index * 1000.0 / self.sample_fps))
        return int(round(self.start_ms + pts * 1000.0))

    def frames(self) -> Iterator[DecodedFrame]:
        args = self.command()
        self._log("ffmpeg: " + " ".join(args))
        proc = subprocess.Popen(
            args,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=1 << 20,
        )
        pts_queue: "queue.Queue[float]" = queue.Queue()
        pts_enabled = True
        forwarded = 0

        def pump_stderr() -> None:
            nonlocal forwarded
            assert proc.stderr is not None
            for raw in proc.stderr:
                line = raw.decode("utf-8", "replace").rstrip()
                if not line:
                    continue
                match = SHOWINFO_PTS_RE.search(line)
                if match:
                    pts_queue.put(float(match.group(1)))
                    continue
                if "Parsed_showinfo" in line:
                    continue
                self.stderr_tail.append(line)
                if len(self.stderr_tail) > 40:
                    del self.stderr_tail[0]
                if forwarded < 80:
                    forwarded += 1
                    self._log(line)

        watcher = threading.Thread(target=pump_stderr, name="ffmpeg-stderr", daemon=True)
        watcher.start()

        stopped_early = False
        try:
            while True:
                if self.frame_count >= self.max_frames:
                    self.truncated = True
                    stopped_early = True
                    break
                if proc.stdout is None:
                    break
                frame = read_ppm_frame(proc.stdout)
                if frame is None:
                    break
                width, height, payload = frame
                pts: Optional[float] = None
                if pts_enabled:
                    try:
                        pts = pts_queue.get(timeout=0.05)
                    except queue.Empty:
                        pts_enabled = False
                        self.warnings.append("pts_unavailable_using_grid")
                t_ms = self._resolve_t_ms(pts, self.frame_count)
                if t_ms > self.end_ms:
                    stopped_early = True
                    break
                if t_ms < self.start_ms:
                    t_ms = self.start_ms
                if self._last_t_ms is not None and t_ms <= self._last_t_ms:
                    t_ms = self._last_t_ms + 1
                    if "non_monotonic_pts_adjusted" not in self.warnings:
                        self.warnings.append("non_monotonic_pts_adjusted")
                self._last_t_ms = t_ms
                rgb = np.frombuffer(payload, dtype=np.uint8).reshape(height, width, 3)
                self.frame_count += 1
                yield DecodedFrame(t_ms=t_ms, rgb=rgb)
        finally:
            if proc.stdout is not None:
                try:
                    proc.stdout.close()
                except OSError:
                    pass
            if proc.poll() is None:
                if stopped_early:
                    proc.terminate()
            try:
                self.return_code = proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                self.return_code = proc.wait(timeout=10)
                self.warnings.append("ffmpeg_killed")
            watcher.join(timeout=2)

        if self.frame_count == 0:
            detail = " | ".join(self.stderr_tail[-4:])
            undecodable = self.return_code not in (0, None)
            raise SamplerError(
                f"no frames sampled from {self.video_path} in [{self.start_ms}, {self.end_ms}]"
                + (f"; ffmpeg exited {self.return_code}" if undecodable else "; range holds no frames")
                + (f": {detail}" if detail else ""),
                kind="decode" if undecodable else "empty",
            )
        if self.return_code not in (0, None) and not stopped_early:
            self.warnings.append(f"ffmpeg_exit_{self.return_code}")
            detail = " | ".join(self.stderr_tail[-4:])
            self._log(f"ffmpeg exited {self.return_code}" + (f": {detail}" if detail else ""))


# --------------------------------------------------------------------------- #
# Landmark extraction
# --------------------------------------------------------------------------- #


def _finite(value: Any, decimals: int = COORD_DECIMALS) -> Optional[float]:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number):
        return None
    return round(number, decimals)


def landmarks_payload(raw: Any) -> Optional[list[dict[str, float]]]:
    """Serialize MediaPipe normalized landmarks, or None if any coordinate is unusable."""
    if not raw:
        return None
    payload: list[dict[str, float]] = []
    for landmark in raw:
        x = _finite(getattr(landmark, "x", None))
        y = _finite(getattr(landmark, "y", None))
        z = _finite(getattr(landmark, "z", None))
        if x is None or y is None or z is None:
            return None
        item: dict[str, float] = {"x": x, "y": y, "z": z}
        visibility = _finite(getattr(landmark, "visibility", None), CONFIDENCE_DECIMALS)
        if visibility is not None:
            item["visibility"] = visibility
        presence = _finite(getattr(landmark, "presence", None), CONFIDENCE_DECIMALS)
        if presence is not None:
            item["presence"] = presence
        payload.append(item)
    return payload


def hands_payload(hand_landmarks: Any, handedness: Any, stats: Optional[dict[str, int]] = None) -> Optional[dict[str, list[dict[str, float]]]]:
    """Map MediaPipe hand results onto ``{left, right}``.

    MediaPipe's handedness label assumes a mirrored (selfie) image. The capture UI
    shows a mirrored preview; recordings are written unmirrored, so labels may be
    swapped for unmirrored footage. Documented in README; not silently corrected.
    """
    found: dict[str, tuple[float, list[dict[str, float]]]] = {}
    if not hand_landmarks:
        return None
    for index, raw in enumerate(hand_landmarks):
        label = ""
        score = 0.0
        try:
            categories = handedness[index] if handedness and index < len(handedness) else None
            if categories:
                best = max(categories, key=lambda c: float(getattr(c, "score", 0.0) or 0.0))
                label = str(getattr(best, "category_name", "") or "").strip().lower()
                score = float(getattr(best, "score", 0.0) or 0.0)
        except Exception:
            label, score = "", 0.0
        points = landmarks_payload(raw)
        if points is None:
            if stats is not None:
                stats["invalid_landmarks"] = stats.get("invalid_landmarks", 0) + 1
            continue
        if label not in ("left", "right"):
            if stats is not None:
                stats["handedness_unknown"] = stats.get("handedness_unknown", 0) + 1
            continue
        if label in found and found[label][0] >= score:
            continue
        found[label] = (score, points)
    if not found:
        return None
    return {label: points for label, (_score, points) in found.items()}


@dataclass
class VisionModels:
    """Loaded MediaPipe Tasks landmarkers (any group may be None)."""

    hands: Any = None
    pose: Any = None
    face: Any = None
    mediapipe_version: str = ""

    def close(self) -> None:
        for model in (self.hands, self.pose, self.face):
            if model is None:
                continue
            try:
                model.close()
            except Exception:
                pass


def load_models(
    directory: Path,
    enabled: dict[str, bool],
    log: Optional[Callable[[str], None]] = None,
) -> VisionModels:
    """Create Tasks landmarkers for the enabled groups. Raises RuntimeError on failure."""
    import mediapipe as mp  # noqa: PLC0415 - optional dependency by design
    from mediapipe.tasks.python import BaseOptions  # noqa: PLC0415
    from mediapipe.tasks.python import vision as mp_vision  # noqa: PLC0415

    delegate_name = os.environ.get("NSL_VISION_DELEGATE", "CPU").strip().upper() or "CPU"
    delegate_enum = getattr(BaseOptions, "Delegate", None)
    delegate = None
    if delegate_enum is not None and delegate_name == "GPU":
        delegate = getattr(delegate_enum, "GPU", None)
        if delegate is None:
            delegate_name = "CPU"
            if log:
                log("GPU delegate requested but unavailable; using CPU")

    def base_options(group: str) -> Any:
        path = Path(directory) / MODEL_FILES[group]
        options = BaseOptions(model_asset_path=str(path))
        if delegate is not None:
            options.delegate = delegate
        return options

    models = VisionModels(mediapipe_version=str(getattr(mp, "__version__", "unknown")))
    try:
        if enabled.get("hands"):
            models.hands = mp_vision.HandLandmarker.create_from_options(
                mp_vision.HandLandmarkerOptions(
                    base_options=base_options("hands"),
                    running_mode=mp_vision.RunningMode.IMAGE,
                    num_hands=2,
                    min_hand_detection_confidence=0.5,
                    min_hand_presence_confidence=0.5,
                    min_tracking_confidence=0.5,
                )
            )
        if enabled.get("pose"):
            models.pose = mp_vision.PoseLandmarker.create_from_options(
                mp_vision.PoseLandmarkerOptions(
                    base_options=base_options("pose"),
                    running_mode=mp_vision.RunningMode.IMAGE,
                    num_poses=1,
                    min_pose_detection_confidence=0.5,
                    min_pose_presence_confidence=0.5,
                    min_tracking_confidence=0.5,
                    output_segmentation_masks=False,
                )
            )
        if enabled.get("face"):
            models.face = mp_vision.FaceLandmarker.create_from_options(
                mp_vision.FaceLandmarkerOptions(
                    base_options=base_options("face"),
                    running_mode=mp_vision.RunningMode.IMAGE,
                    num_faces=1,
                    min_face_detection_confidence=0.5,
                    min_face_presence_confidence=0.5,
                    min_tracking_confidence=0.5,
                    output_face_blendshapes=False,
                    output_facial_transformation_matrixes=False,
                )
            )
    except Exception as exc:  # model files can be truncated or from another version
        models.close()
        raise RuntimeError(f"failed to load MediaPipe models from {directory}: {exc}") from exc
    return models


def extract_frame(
    rgb: "np.ndarray",
    models: VisionModels,
    enabled: dict[str, bool],
    stats: Optional[dict[str, int]] = None,
) -> dict[str, Any]:
    """Return a FeatureFrame body (everything except ``tMs``)."""
    import mediapipe as mp  # noqa: PLC0415 - optional dependency by design

    image = mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(rgb, dtype=np.uint8))
    body: dict[str, Any] = {}
    hands_coverage = 0.0
    pose_coverage = 0.0
    face_coverage = 0.0

    if enabled.get("hands") and models.hands is not None:
        result = models.hands.detect(image)
        raw_hands = getattr(result, "hand_landmarks", None) or []
        payload = hands_payload(raw_hands, getattr(result, "handedness", None), stats)
        if payload:
            body["hands"] = payload
            hands_coverage = min(1.0, len(raw_hands) / 2.0)

    if enabled.get("pose") and models.pose is not None:
        result = models.pose.detect(image)
        raw_pose = getattr(result, "pose_landmarks", None) or []
        if raw_pose:
            points = landmarks_payload(raw_pose[0])
            if points is None:
                if stats is not None:
                    stats["invalid_landmarks"] = stats.get("invalid_landmarks", 0) + 1
            else:
                body["pose"] = points
                pose_coverage = 1.0

    if enabled.get("face") and models.face is not None:
        result = models.face.detect(image)
        raw_face = getattr(result, "face_landmarks", None) or []
        if raw_face:
            points = landmarks_payload(raw_face[0])
            if points is None:
                if stats is not None:
                    stats["invalid_landmarks"] = stats.get("invalid_landmarks", 0) + 1
            else:
                body["face"] = points
                face_coverage = 1.0

    body["coverage"] = {"hands": hands_coverage, "pose": pose_coverage, "face": face_coverage}
    return body


def build_frame(t_ms: int, body: dict[str, Any]) -> dict[str, Any]:
    frame: dict[str, Any] = {"tMs": int(t_ms)}
    for key in ("hands", "pose", "face"):
        if body.get(key):
            frame[key] = body[key]
    coverage = body.get("coverage") or {"hands": 0.0, "pose": 0.0, "face": 0.0}
    frame["coverage"] = coverage
    return frame


# --------------------------------------------------------------------------- #
# Atomic artifact writing
# --------------------------------------------------------------------------- #


class FeatureWriter:
    """Writes JSONL to a temporary file and publishes it with an atomic rename."""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.count = 0
        self.committed = False
        self.tmp_path: Optional[Path] = None
        self._file: Any = None

    def __enter__(self) -> "FeatureWriter":
        self.open()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> bool:
        if exc_type is not None or not self.committed:
            self.abort()
        return False

    def open(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        token = f"{os.getpid()}-{int(time.time() * 1000)}"
        self.tmp_path = self.path.parent / f".{self.path.name}.tmp-{token}"
        self._file = open(self.tmp_path, "w", encoding="utf-8", newline="\n")

    def write(self, frame: dict[str, Any]) -> None:
        if self._file is None:
            raise RuntimeError("feature writer is not open")
        line = json.dumps(frame, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        self._file.write(line + "\n")
        self.count += 1
        if self.count % 32 == 0:
            self._file.flush()

    def commit(self) -> Path:
        if self._file is None or self.tmp_path is None:
            raise RuntimeError("feature writer is not open")
        self._file.flush()
        os.fsync(self._file.fileno())
        self._file.close()
        self._file = None
        os.replace(self.tmp_path, self.path)
        self.committed = True
        try:
            dir_fd = os.open(str(self.path.parent), os.O_RDONLY)
        except OSError:
            dir_fd = None
        if dir_fd is not None:
            try:
                os.fsync(dir_fd)
            except OSError:
                pass
            finally:
                os.close(dir_fd)
        return self.path

    def abort(self) -> None:
        if self._file is not None:
            try:
                self._file.close()
            except OSError:
                pass
            self._file = None
        if self.tmp_path is not None and self.tmp_path.exists():
            try:
                self.tmp_path.unlink()
            except OSError:
                pass
        self.tmp_path = None


def build_meta(
    source_path: Path,
    start_ms: int,
    end_ms: int,
    sample_fps: float,
    frame_count: int,
    mediapipe_ver: str,
    notes: Optional[list[str]] = None,
) -> dict[str, Any]:
    model_version = (
        f"mediapipe-{mediapipe_ver}; hand_landmarker/hand_landmarker float16 v1; "
        "pose_landmarker/pose_landmarker_lite float16 v1; "
        "face_landmarker/face_landmarker float16 v1"
    )
    meta: dict[str, Any] = {
        "formatVersion": FEATURES_FORMAT_VERSION,
        "sourcePath": str(source_path),
        "startMs": int(start_ms),
        "endMs": int(end_ms),
        "sampleFps": float(sample_fps),
        "frameCount": int(frame_count),
        "model": "mediapipe-tasks",
        "modelVersion": model_version,
        "createdAtMs": int(time.time() * 1000),
    }
    if notes:
        meta["notes"] = "; ".join(notes)
    return meta


def worker_diagnostic(message: str) -> None:
    print(f"vision-worker: {message}", file=sys.stderr, flush=True)
