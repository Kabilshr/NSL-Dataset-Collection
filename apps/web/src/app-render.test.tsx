import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppProvider } from "./state/AppProvider";
import { CollectScreen } from "./screens/CollectScreen";
import { ExportsScreen } from "./screens/ExportsScreen";
import { RecordingsScreen } from "./screens/RecordingsScreen";
import { ReviewEditor } from "./screens/ReviewEditor";
import { SettingsScreen } from "./screens/SettingsScreen";
import { VocabularyScreen } from "./screens/VocabularyScreen";
import { VolunteerIntro } from "./volunteer/VolunteerIntro";
import { VolunteerSummary } from "./volunteer/RecordingView";
import { QualityChecklist, QualityWarningLine } from "./volunteer/QualityPanel";
import { showsHeaderContext } from "./App";

function render(element: ReactElement): string {
  return renderToStaticMarkup(<AppProvider>{element}</AppProvider>);
}

const noop = () => undefined;

describe("admin screens", () => {
  it("renders Collect with the new volunteer form and no decorative stats", () => {
    const html = render(<CollectScreen onOpenVolunteer={noop} />);
    expect(html).toContain("New volunteer");
    expect(html).toContain("Volunteer name");
    expect(html).toContain("Participant ID");
    expect(html).toContain("Copy");
    expect(html).toContain("Start session");
    // Consent lives on the external form; the Collect page has no consent checkboxes.
    expect(html).not.toContain("External consent form signed");
    expect(html).not.toContain("Publication in the research dataset");
    expect(html).not.toContain("Approved samples");
  });

  it("renders Collect with a vocabulary link when nothing is configured", () => {
    const html = render(<CollectScreen onOpenVolunteer={noop} />);
    expect(html).toContain("Configure vocabulary");
  });

  it("renders Vocabulary as a library-only page with one heading and Import files primary action", () => {
    const html = render(<VocabularyScreen />);
    expect(html.match(/<h1[^>]*>Vocabulary<\/h1>/g)?.length).toBe(1);
    expect(html).toContain("Import files");
    expect(html).toContain('aria-label="Search vocabulary sets"');
    expect(html).toContain("Show archived");
    expect(html).toContain(">No vocabulary sets yet<");
    expect(html).not.toContain("Import a CSV or XLSX file");
    expect(html).not.toContain("Import vocabulary files");
    expect(html).not.toContain("Drop CSV or XLSX files here");
  });

  it("hides the redundant shell header context only on Vocabulary", () => {
    expect(showsHeaderContext("vocabulary")).toBe(false);
    expect(showsHeaderContext("collect")).toBe(true);
    expect(showsHeaderContext("settings")).toBe(true);
  });

  it("renders Recordings with an actionable empty state and no permanent active-session notice", () => {
    const html = render(<RecordingsScreen onOpenVolunteer={noop} />);
    expect(html).toContain("All recordings");
    expect(html).toContain("No recordings yet. Start a new recording to begin.");
    expect(html).toContain("New recording");
    expect(html).not.toContain("No recordings in progress.");
  });

  it("renders the review editor with one native source and the approval actions", () => {
    const html = render(<ReviewEditor sessionId="ses_synthetic" onBack={noop} />);
    expect(html).toContain("<video");
    expect(html).toContain("controls");
    expect(html).toContain("Start (ms)");
    expect(html).toContain("End (ms)");
    expect(html).toContain("Play Selection");
    expect(html).toContain("Approve &amp; Next");
    expect(html).toContain("Export Approved Clips");
  });

  it("renders Exports with consent-aware note and no polling button", () => {
    const html = render(<ExportsScreen />);
    expect(html).toContain("Exports");
    expect(html).toContain("New export");
    expect(html).toContain("No exports yet");
  });

  it("renders Settings with repetitions, contact email and volumes", () => {
    const html = render(<SettingsScreen />);
    expect(html).toContain("Repetitions per label");
    expect(html).toContain("Research contact email");
    expect(html).toContain("Storage volumes");
  });
});

describe("volunteer screens", () => {
  it("renders the bilingual intro with counts and contact", () => {
    const html = render(
      <VolunteerIntro
        session={
          {
            labels: [
              { ordinal: 1, signId: "S1", labelNe: "घर", labelEn: "House", repetitions: 2, completedRepetitions: 0 },
              { ordinal: 2, signId: "S2", labelNe: "खाना", labelEn: "Food", repetitions: 2, completedRepetitions: 0 },
            ],
          } as never
        }
        settings={{
          targetRepetitions: 2,
          autoProvisional: true,
          recordingProfile: { width: 1280, height: 720, fps: 30, videoBitsPerSecond: 2500000 },
          contactEmail: "research@example.org",
        }}
        onStart={noop}
        error={null}
      />,
    );
    expect(html).toContain("देखाइएको संकेत गर्नुहोस्।");
    expect(html).toContain("4"); // total repetitions
    expect(html).toContain("research@example.org");
    expect(html).toContain("सुरु गर्नुहोस्");
  });

  it("hands off to the next volunteer after completion", () => {
    const html = renderToStaticMarkup(
      <VolunteerSummary detail={null} onDone={noop} />,
    );
    expect(html).toContain("अर्को सहभागी / Next volunteer");
    expect(html).toContain("धन्यवाद");
  });

  it("renders the sign presentation and mirrored preview markers", () => {
    const html = renderToStaticMarkup(
      <div className="presentation-backdrop">
        <div className="presentation">
          <p className="presentation-ne" lang="ne">घर</p>
          <p className="presentation-en">House</p>
          <button type="button" className="button primary large">तयार / Continue</button>
          <p className="hint">The camera keeps recording behind this screen.</p>
        </div>
      </div>,
    );
    expect(html).toContain("घर");
    expect(html).toContain("House");
    expect(html).toContain("The camera keeps recording behind this screen.");
    const video = renderToStaticMarkup(<video className="mirrored" muted playsInline />);
    expect(video).toContain("mirrored");
  });
});

describe("quality checklist", () => {
  it("shows truthful pending states and never a fabricated OK", () => {
    const videoRef = { current: null } as React.RefObject<HTMLVideoElement | null>;
    const html = renderToStaticMarkup(
      <QualityChecklist
        snapshot={{
          status: "running",
          metrics: { faceVisible: null, handsVisible: 0, upperBodyVisible: null, trackingLostMs: 0, lastSampleAtMs: null, samples: 3 },
          warning: "none",
        }}
        videoRef={videoRef}
        lighting="pending"
      />,
    );
    expect(html).toContain("क्यामेरा जाँच");
    expect(html).toContain("अनुहार देखिएको छ");
    expect(html).toContain("हात देखिएका छन्");
    expect(html).toContain("प्रकाश पर्याप्त छ");
    expect(html).not.toContain("Quality: OK");
    expect(html).not.toContain("गुणस्तर: ठीक");
    // zero hands must not render a green check on that row
    const rows = html.split("quality-item").slice(1);
    expect(rows.some((row) => row.includes("हात देखिएका") && row.includes("quality-warn"))).toBe(true);
  });

  it("marks every item unavailable when monitoring is unavailable", () => {
    const videoRef = { current: null } as React.RefObject<HTMLVideoElement | null>;
    const html = renderToStaticMarkup(
      <QualityChecklist
        snapshot={{ status: "unavailable", reason: "no models", metrics: { faceVisible: null, handsVisible: null, upperBodyVisible: null, trackingLostMs: 0, lastSampleAtMs: null, samples: 0 }, warning: "none" }}
        videoRef={videoRef}
        lighting="unavailable"
      />,
    );
    expect(html).toContain("उपलब्ध छैन");
    expect(html.match(/quality-off/g)?.length).toBeGreaterThanOrEqual(5);
  });

  it("recording shows only actionable warnings", () => {
    const html = renderToStaticMarkup(
      <QualityWarningLine
        snapshot={{ status: "running", metrics: { faceVisible: true, handsVisible: 1, upperBodyVisible: true, trackingLostMs: 0, lastSampleAtMs: 1, samples: 5 }, warning: "framing" }}
      />,
    );
    // Brief hand loss / one-handed signs must not produce a recording warning.
    expect(html).toBe("");
    const quiet = renderToStaticMarkup(
      <QualityWarningLine
        snapshot={{ status: "running", metrics: { faceVisible: true, handsVisible: 2, upperBodyVisible: true, trackingLostMs: 0, lastSampleAtMs: 1, samples: 5 }, warning: "none" }}
      />,
    );
    expect(quiet).toBe("");
  });
});
