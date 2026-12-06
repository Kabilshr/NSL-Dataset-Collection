import { describe, expect, it } from "bun:test";
import { MIME_CANDIDATES, containerForMime, negotiateMimeType, negotiateMp4Fallback } from "./mime";

describe("mime negotiation", () => {
  it("prefers vp9 over vp8 and generic webm", () => {
    const choice = negotiateMimeType((mime) => MIME_CANDIDATES.includes(mime as (typeof MIME_CANDIDATES)[number]));
    expect(choice).toEqual({ mimeType: "video/webm;codecs=vp9", container: "webm" });
  });

  it("falls back to vp8 when vp9 is unsupported", () => {
    const choice = negotiateMimeType((mime) => mime.includes("vp8"));
    expect(choice).toEqual({ mimeType: "video/webm;codecs=vp8", container: "webm" });
  });

  it("returns null when no WebM container is supported", () => {
    expect(negotiateMimeType(() => false)).toBeNull();
  });

  it("only returns mp4 through the explicit best-effort helper", () => {
    expect(negotiateMimeType((mime) => mime === "video/mp4")).toBeNull();
    expect(negotiateMp4Fallback((mime) => mime === "video/mp4")).toEqual({
      mimeType: "video/mp4",
      container: "mp4",
    });
  });

  it("maps mime strings to containers", () => {
    expect(containerForMime("video/webm;codecs=vp9")).toBe("webm");
    expect(containerForMime("video/mp4")).toBe("mp4");
  });
});
