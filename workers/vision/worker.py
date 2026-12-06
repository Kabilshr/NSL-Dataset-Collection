#!/usr/bin/env python3
"""One-shot JSON stdio worker for MediaPipe feature extraction.

Protocol: ``packages/contracts/src/worker.ts`` version 1.0.

* stdin  - exactly one JSON :class:`WorkerRequest` (bounded read, then closed).
* stdout - exactly one JSON :class:`WorkerResponse`; nothing else.
* stderr - human diagnostics, bounded-ish, never parsed as the response.

The process handles one request and exits; there is no server and no state kept
between invocations. It never touches SQLite or the network, and it writes only
the artifact path it was given (via a temp file plus atomic rename).

Exit codes: 0 whenever a protocol response was written (including ``ok: false``),
2 if no response could be written (for example stdout was already closed).
"""

from __future__ import annotations

import json
import platform
import sys
import traceback
from pathlib import Path
from typing import Any

import features as fx

PROTOCOL_VERSION = "1.0"
MAX_REQUEST_BYTES = 1 << 20
FALLBACK_JOB_ID = "unknown"

WORKER_KINDS = ("health", "extract_features")


class WorkerError(Exception):
    """A failure that maps onto a protocol ``ok: false`` response."""

    def __init__(self, code: str, message: str, detail: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail


def log(message: str) -> None:
    print(f"vision-worker: {message}", file=sys.stderr, flush=True)


# --------------------------------------------------------------------------- #
# Request parsing and validation
# --------------------------------------------------------------------------- #


def read_request() -> dict[str, Any]:
    raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
    if not raw:
        raise WorkerError("bad_request", "empty request on stdin")
    if len(raw) > MAX_REQUEST_BYTES:
        raise WorkerError("bad_request", f"request exceeds {MAX_REQUEST_BYTES} bytes")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise WorkerError("bad_request", f"request is not valid UTF-8: {exc}") from exc
    if not text.strip():
        raise WorkerError("bad_request", "empty request on stdin")
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as exc:
        raise WorkerError("bad_request", f"invalid JSON: {exc.msg} at line {exc.lineno} column {exc.colno}") from exc
    if not isinstance(parsed, dict):
        raise WorkerError("bad_request", "request must be a JSON object")
    return parsed


def _number(value: Any, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise WorkerError("bad_request", f"{field} must be a number")
    number = float(value)
    if number != number or number in (float("inf"), float("-inf")):
        raise WorkerError("bad_request", f"{field} must be finite")
    return number


def _bool_option(options: dict[str, Any], key: str, default: bool) -> bool:
    if key not in options or options[key] is None:
        return default
    value = options[key]
    if not isinstance(value, bool):
        raise WorkerError("bad_request", f"options.{key} must be a boolean")
    return value


def parse_request(request: dict[str, Any]) -> dict[str, Any]:
    version = request.get("protocolVersion")
    if version != PROTOCOL_VERSION:
        raise WorkerError(
            "unsupported_protocol",
            f"unsupported protocolVersion {version!r}; worker speaks {PROTOCOL_VERSION}",
            {"supported": [PROTOCOL_VERSION]},
        )
    job_id = request.get("jobId")
    if not isinstance(job_id, str) or not job_id.strip():
        raise WorkerError("bad_request", "jobId must be a non-empty string")
    kind = request.get("kind")
    if kind not in WORKER_KINDS:
        raise WorkerError("bad_request", f"unknown kind {kind!r}", {"supported": list(WORKER_KINDS)})

    options = request.get("options") or {}
    if not isinstance(options, dict):
        raise WorkerError("bad_request", "options must be an object")

    parsed: dict[str, Any] = {"jobId": job_id, "kind": kind, "options": options}
    if kind == "health":
        return parsed

    inputs = request.get("input")
    if not isinstance(inputs, dict):
        raise WorkerError("bad_request", "input is required for extract_features")
    video_value = inputs.get("videoPath")
    if not isinstance(video_value, str) or not video_value.strip():
        raise WorkerError("bad_request", "input.videoPath must be a non-empty string")
    video_path = Path(video_value)
    if not video_path.is_absolute():
        raise WorkerError("bad_request", "input.videoPath must be an absolute path")
    if not video_path.exists() or not video_path.is_file():
        raise WorkerError("video_missing", f"video not found: {video_path}")

    start_ms = int(round(_number(inputs.get("startMs"), "input.startMs")))
    end_ms = int(round(_number(inputs.get("endMs"), "input.endMs")))
    if start_ms < 0:
        raise WorkerError("invalid_range", "input.startMs must be >= 0")
    if end_ms <= start_ms:
        raise WorkerError("invalid_range", "input.endMs must be greater than input.startMs")
    if end_ms - start_ms > 6 * 60 * 60 * 1000:
        raise WorkerError("invalid_range", "requested range exceeds 6 hours")

    outputs = request.get("output")
    if not isinstance(outputs, dict):
        raise WorkerError("bad_request", "output is required for extract_features")
    features_value = outputs.get("featuresPath")
    if not isinstance(features_value, str) or not features_value.strip():
        raise WorkerError("bad_request", "output.featuresPath must be a non-empty string")
    features_path = Path(features_value)
    if not features_path.is_absolute():
        raise WorkerError("bad_request", "output.featuresPath must be an absolute path")
    if features_path == video_path:
        raise WorkerError("bad_request", "output.featuresPath must not overwrite the source video")
    if features_path.is_dir():
        raise WorkerError("bad_request", f"output.featuresPath is a directory: {features_path}")
    if not features_path.parent.is_dir():
        raise WorkerError("bad_request", f"output directory does not exist: {features_path.parent}")

    sample_fps, fps_clamped = fx.clamp_sample_fps(
        _number(options["sampleFps"], "options.sampleFps") if options.get("sampleFps") is not None else None
    )
    max_frames, frames_clamped = fx.clamp_max_frames(
        int(_number(options["maxFrames"], "options.maxFrames")) if options.get("maxFrames") is not None else None
    )

    parsed.update(
        {
            "videoPath": video_path,
            "featuresPath": features_path,
            "startMs": start_ms,
            "endMs": end_ms,
            "sampleFps": sample_fps,
            "fpsClamped": fps_clamped,
            "maxFrames": max_frames,
            "framesClamped": frames_clamped,
            "includeHands": _bool_option(options, "includeHands", True),
            "includePose": _bool_option(options, "includePose", True),
            "includeFace": _bool_option(options, "includeFace", True),
        }
    )
    return parsed


# --------------------------------------------------------------------------- #
# Handlers
# --------------------------------------------------------------------------- #


def handle_health(job_id: str) -> dict[str, Any]:
    missing = fx.missing_models(fx.models_dir(), fx.ALL_GROUPS)
    health: dict[str, Any] = {"pythonVersion": platform.python_version()}
    version = fx.mediapipe_version()
    if version is not None:
        health["mediapipeVersion"] = version
    health["missingModels"] = missing
    if version is None:
        log("health: mediapipe is not importable in this interpreter")
    if missing:
        log(f"health: missing model assets in {fx.models_dir()}: {', '.join(missing)}")
    ffmpeg = fx.find_ffmpeg()
    log(f"health: ffmpeg={ffmpeg or 'not found'}")
    return {"protocolVersion": PROTOCOL_VERSION, "jobId": job_id, "ok": True, "result": {"kind": "health", "health": health}}


def handle_extract(parsed: dict[str, Any]) -> dict[str, Any]:
    job_id = parsed["jobId"]
    enabled = {
        "hands": parsed["includeHands"],
        "pose": parsed["includePose"],
        "face": parsed["includeFace"],
    }
    groups = [group for group in fx.ALL_GROUPS if enabled[group]]
    if not groups:
        raise WorkerError("bad_request", "at least one of includeHands/includePose/includeFace must be true")

    if fx.mediapipe_version() is None:
        raise WorkerError(
            "dependency_missing",
            "MediaPipe is not installed in this worker environment; run `uv sync` in workers/vision",
        )

    directory = fx.models_dir()
    absent = fx.missing_models(directory, groups)
    if absent:
        raise WorkerError(
            "models_missing",
            f"required MediaPipe model assets are missing: {', '.join(absent)}",
            {
                "missing": absent,
                "modelsDir": str(directory),
                "hint": "bash: cd workers/vision && uv run python fetch_models.py",
            },
        )

    ffmpeg = fx.find_ffmpeg()
    if ffmpeg is None:
        raise WorkerError(
            "ffmpeg_missing",
            "FFmpeg executable not found (PATH, NSL_FFMPEG, or .tools/ffmpeg/ffmpeg)",
        )

    notes: list[str] = []
    if parsed["fpsClamped"]:
        notes.append(f"sampleFps clamped to {parsed['sampleFps']:g} (allowed 1-{fx.MAX_SAMPLE_FPS:g})")
    if parsed["framesClamped"]:
        notes.append(f"maxFrames clamped to {parsed['maxFrames']}")

    stats: dict[str, int] = {}
    sampler = fx.FrameSampler(
        ffmpeg=ffmpeg,
        video_path=parsed["videoPath"],
        start_ms=parsed["startMs"],
        end_ms=parsed["endMs"],
        sample_fps=parsed["sampleFps"],
        max_frames=parsed["maxFrames"],
        log=log,
    )
    models = fx.load_models(directory, enabled, log)
    writer = fx.FeatureWriter(parsed["featuresPath"])
    try:
        with writer:
            for frame in sampler.frames():
                body = fx.extract_frame(frame.rgb, models, enabled, stats)
                writer.write(fx.build_frame(frame.t_ms, body))
            if writer.count == 0:
                raise WorkerError(
                    "no_frames",
                    f"no frames decoded in [{parsed['startMs']}, {parsed['endMs']}]",
                )
            notes.extend(sampler.warnings)
            if stats.get("handedness_unknown"):
                notes.append(f"dropped {stats['handedness_unknown']} hand(s) with unknown handedness label")
            if stats.get("invalid_landmarks"):
                notes.append(f"dropped {stats['invalid_landmarks']} group(s) with non-finite landmarks")
            expected = fx.expected_frame_count(parsed["startMs"], parsed["endMs"], parsed["sampleFps"])
            if sampler.truncated:
                notes.append(f"stopped at maxFrames={parsed['maxFrames']} before endMs")
            elif expected and sampler.frame_count < expected * 0.8:
                notes.append(
                    f"sampled {sampler.frame_count} frames, {expected} expected for the range "
                    "(range may extend past the media)"
                )
            writer.commit()
    except fx.SamplerError as exc:
        raise WorkerError("no_frames" if exc.kind == "empty" else "decode_failed", str(exc)) from exc
    finally:
        models.close()

    meta = fx.build_meta(
        parsed["videoPath"],
        parsed["startMs"],
        parsed["endMs"],
        parsed["sampleFps"],
        writer.count,
        models.mediapipe_version,
        notes,
    )
    log(f"extracted {writer.count} frames -> {parsed['featuresPath']}")
    return {
        "protocolVersion": PROTOCOL_VERSION,
        "jobId": job_id,
        "ok": True,
        "result": {
            "kind": "extract_features",
            "featuresPath": str(parsed["featuresPath"]),
            "frameCount": writer.count,
            "meta": meta,
        },
    }


# --------------------------------------------------------------------------- #
# Entry point
# --------------------------------------------------------------------------- #


def failure(job_id: str, code: str, message: str, detail: Any = None) -> dict[str, Any]:
    error: dict[str, Any] = {"code": code, "message": message}
    if detail is not None:
        error["detail"] = detail
    return {"protocolVersion": PROTOCOL_VERSION, "jobId": job_id, "ok": False, "error": error}


def run() -> dict[str, Any]:
    job_id = FALLBACK_JOB_ID
    try:
        request = read_request()
        raw_job_id = request.get("jobId")
        if isinstance(raw_job_id, str) and raw_job_id.strip():
            job_id = raw_job_id
        parsed = parse_request(request)
        job_id = parsed["jobId"]
        if parsed["kind"] == "health":
            return handle_health(job_id)
        return handle_extract(parsed)
    except WorkerError as exc:
        log(f"{job_id}: {exc.code}: {exc.message}")
        return failure(job_id, exc.code, exc.message, exc.detail)
    except Exception as exc:  # unexpected: keep the protocol honest, details on stderr
        log(f"{job_id}: internal error: {exc}")
        traceback.print_exc(file=sys.stderr)
        return failure(job_id, "internal", f"{type(exc).__name__}: {exc}")


def main() -> int:
    response = run()
    try:
        sys.stdout.write(json.dumps(response, ensure_ascii=False, allow_nan=False) + "\n")
        sys.stdout.flush()
    except (BrokenPipeError, ValueError) as exc:
        log(f"could not write response: {exc}")
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
