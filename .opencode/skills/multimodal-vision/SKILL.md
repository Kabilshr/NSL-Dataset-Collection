---
name: multimodal-vision
description: Extract hands, upper body and face landmarks for boundary proposals
---
Supporting technique for the NSL MediaPipe contract; load `nsl-mediapipe-pipeline` for the authoritative protocol, artifact, boundary and review invariants.

Verify native ARM64 compatible Python/MediaPipe wheels and model assets; cache verified assets for offline use. Extract both hands, pose (shoulders/elbows/wrists/torso) and face; preserve actual frame PTS, visibility/confidence, handedness and missing masks. Stream frames/features in bounded batches. Combine motion, configuration stability, facial activity and posture to propose start/end; static holds and dynamic signs need distinct handling. MediaPipe does not recognize NSL. Keep uncertain boundaries untrimmed or review-required; preserve original annotations and source. Propose separately labeled idle, transition, button reach, unrelated motion, no signer; never treat all surplus as negative automatically. Validate with educator-reviewed ground truth.
