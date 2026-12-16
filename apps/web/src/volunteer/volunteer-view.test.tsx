import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionDetail, Settings } from "@nsl/contracts";
import { RecordingView } from "./RecordingView";
import { VolunteerIntro } from "./VolunteerIntro";
import type { VolunteerController } from "./useVolunteerSession";

const settings = {
  targetRepetitions: 2,
  autoProvisional: true,
  recordingProfile: { width: 1280, height: 720, fps: 30, videoBitsPerSecond: 2_500_000 },
  contactEmail: "",
} as Settings;

function controller(overrides: Partial<VolunteerController> = {}): VolunteerController {
  return {
    phase: "recording",
    error: "Toggle failed: network unavailable",
    session: null,
    detail: null,
    position: { labelIndex: 0, repetitionIndex: 0 },
    currentLabel: null,
    presentationLabel: null,
    showPresentation: false,
    restCue: false,
    recordedMs: 0,
    samplesRecorded: 0,
    snapshot: null,
    stream: null,
    engineState: "recording",
    startBlocked: false,
    beginRecording: async () => undefined,
    dismissPresentation: () => undefined,
    completeRepetition: () => undefined,
    tryAgain: () => undefined,
    attemptNumber: 1,
    lastAttemptRejected: false,
    togglePause: async () => undefined,
    requestFinish: () => undefined,
    confirmFinish: async () => undefined,
    abortFinishConfirm: () => undefined,
    finishRequested: false,
    finishing: false,
    retryUploads: () => undefined,
    resetToCamera: () => undefined,
    ...overrides,
  };
}

describe("volunteer controller error and guard rendering", () => {
  it("disables intro Start and renders the guard error when prior durable data blocks recording", () => {
    const html = renderToStaticMarkup(
      <VolunteerIntro
        session={{ labels: [] } as unknown as SessionDetail}
        settings={settings}
        error="This session already has 2 saved recording chunks. Existing data is preserved."
        startDisabled
        onStart={() => undefined}
      />,
    );
    expect(html).toContain("saved recording chunks");
    expect(html).toContain('role="alert"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>सुरु गर्नुहोस् \/ Start<\/button>/);
  });

  it("renders controller errors inside the recording view", () => {
    const html = renderToStaticMarkup(<RecordingView controller={controller()} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Toggle failed: network unavailable");
  });

  it("does not duplicate the engine error banner with a generic controller error", () => {
    const message = "MediaRecorder.stop() failed: stop rejected";
    const html = renderToStaticMarkup(
      <RecordingView
        controller={controller({
          error: message,
          engineState: "error",
          snapshot: {
            state: "error",
            lastError: { code: "recorder", message, at: 1 },
          } as never,
        })}
      />,
    );
    expect(html).toContain(message);
    expect(html.split(message).length - 1).toBe(1);
    expect(html).not.toContain("Unexpected error");
  });
});
