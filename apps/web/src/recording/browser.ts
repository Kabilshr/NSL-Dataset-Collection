import type { RecordingProfile } from "@nsl/contracts";
import type { RecorderFactory, RecorderHandlers, RecorderLike } from "./types";

export interface VideoDevice {
  deviceId: string;
  label: string;
}

export function isCameraSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices !== "undefined" &&
    typeof navigator.mediaDevices.getUserMedia === "function"
  );
}

export function isSecureCameraContext(): boolean {
  if (typeof window === "undefined") return true;
  return window.isSecureContext;
}

export async function listVideoDevices(): Promise<VideoDevice[]> {
  if (!isCameraSupported()) {
    throw new Error("Camera APIs are unavailable. Use http://localhost or an HTTPS origin.");
  }
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter((device) => device.kind === "videoinput")
    .map((device, index) => ({
      deviceId: device.deviceId,
      label: device.label || `Camera ${index + 1}`,
    }));
}

export function cameraConstraints(profile: RecordingProfile, deviceId?: string): MediaStreamConstraints {
  return {
    audio: false,
    video: {
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      width: { ideal: profile.width },
      height: { ideal: profile.height },
      frameRate: { ideal: profile.fps, max: profile.fps },
    },
  };
}

export async function openCamera(profile: RecordingProfile, deviceId?: string): Promise<MediaStream> {
  if (!isSecureCameraContext()) {
    throw new Error("Camera access requires a secure context (localhost or HTTPS).");
  }
  if (!isCameraSupported()) {
    throw new Error("This browser does not expose getUserMedia.");
  }
  return navigator.mediaDevices.getUserMedia(cameraConstraints(profile, deviceId));
}

export function stopStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) track.stop();
}

export function isMimeSupported(mimeType: string): boolean {
  return typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(mimeType);
}

export function createRecorderFactory(stream: MediaStream, videoBitsPerSecond: number): RecorderFactory {
  return (mimeType: string, handlers: RecorderHandlers) => {
    const recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond,
    });

    recorder.ondataavailable = (event: BlobEvent) => {
      if (event.data && event.data.size > 0) handlers.onData(event.data);
    };
    recorder.onerror = (event: Event) => {
      const error = (event as ErrorEvent).error;
      handlers.onError(error instanceof Error ? error : new Error("MediaRecorder error"));
    };
    recorder.onstop = () => handlers.onStop();

    const wrapped: RecorderLike = {
      start: (timesliceMs: number) => recorder.start(timesliceMs),
      stop: () => {
        if (recorder.state !== "inactive") recorder.stop();
      },
      get state() {
        return recorder.state;
      },
    };
    // Keep the same native MediaRecorder across pauses so one WebM container
    // spans the session. Only expose suspend controls when the browser has
    // them; the engine must fail visibly rather than restart a new container.
    if (typeof recorder.pause === "function") {
      wrapped.pause = () => recorder.pause();
    }
    if (typeof recorder.resume === "function") {
      wrapped.resume = () => recorder.resume();
    }
    return wrapped;
  };
}

/** Human-readable camera failures for the visible error banner. */
export function cameraErrorMessage(error: unknown): string {
  const name = typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return "Camera permission was denied. Allow camera access for this site and try again.";
    case "NotFoundError":
    case "DevicesNotFoundError":
      return "No camera was found. Connect a camera and refresh the device list.";
    case "NotReadableError":
    case "TrackStartError":
      return "The camera is busy or could not be started. Close other apps using it and retry.";
    case "OverconstrainedError":
      return "The selected camera does not support the configured resolution or frame rate.";
    case "AbortError":
      return "Camera start was aborted. Try selecting the camera again.";
    default:
      return error instanceof Error ? error.message : "Camera could not be started.";
  }
}
