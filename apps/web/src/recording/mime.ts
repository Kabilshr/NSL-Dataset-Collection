/** Preferred order from docs/RECORDING-PROTOCOL.md. Audio is never requested. */
export const MIME_CANDIDATES = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"] as const;

export interface MimeChoice {
  mimeType: string;
  container: "webm" | "mp4";
}

export function containerForMime(mimeType: string): "webm" | "mp4" {
  return mimeType.toLowerCase().includes("mp4") ? "mp4" : "webm";
}

/**
 * vp9 first, then vp8, then the generic WebM container. mp4 is only used when
 * the caller explicitly opts into a best-effort path (see isMp4FallbackAllowed).
 */
export function negotiateMimeType(isSupported: (mimeType: string) => boolean): MimeChoice | null {
  for (const mimeType of MIME_CANDIDATES) {
    if (isSupported(mimeType)) return { mimeType, container: containerForMime(mimeType) };
  }
  return null;
}

/** Safari-only fallback; treated as best-effort and unverified. */
export function negotiateMp4Fallback(isSupported: (mimeType: string) => boolean): MimeChoice | null {
  const candidate = "video/mp4";
  if (isSupported(candidate)) return { mimeType: candidate, container: "mp4" };
  return null;
}
