---
name: frontend-capture
description: Build React Vite camera capture with Bun
---
Supporting technique for the NSL recording contract; load `nsl-recording-reliability` for the authoritative end-to-end invariants, recovery and acceptance evidence.

Use getUserMedia and supported MediaRecorder MIME negotiation; record actual MIME, dimensions and timestamps. Request small chunks ~1–2 seconds but timeslice is not exact. Serialize upload, bound queue by bytes and age; release acknowledged blobs. If backpressure exceeds limits, visibly pause/stop safely; record discontinuities and recover what is possible. Browser may have internal buffers; measure real memory. Next marks an event, not exact cut. Support keyboard, repeat, skip, finish, camera selection and explicit consent. Use localhost secure context; remote capture requires HTTPS. Do not request audio by default.
