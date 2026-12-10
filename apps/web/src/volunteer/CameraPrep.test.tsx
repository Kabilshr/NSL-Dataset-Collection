import { describe, expect, it } from "bun:test";
import type { Settings } from "@nsl/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { CameraPrep } from "./CameraPrep";

const settings = {
  targetRepetitions: 2,
  autoProvisional: true,
  recordingProfile: { width: 1280, height: 720, fps: 30, videoBitsPerSecond: 2_500_000 },
  contactEmail: "",
} as Settings;

describe("camera preparation", () => {
  it("keeps the optional landmark guide off by default", () => {
    const html = renderToStaticMarkup(
      <CameraPrep settings={settings} onCancel={() => undefined} onReady={() => undefined} />,
    );
    expect(html).toContain("Camera check");
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain("Outline");
    expect(html).not.toContain("aria-busy");
    expect(html).toContain('data-landmark-overlay="true"');
    expect(html).toContain("display:none");
  });
});
