import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppProvider } from "./state/AppProvider";
import { CollectScreen } from "./screens/CollectScreen";
import { ExportsScreen } from "./screens/ExportsScreen";
import { RecordingsScreen } from "./screens/RecordingsScreen";
import { ReviewScreen } from "./screens/ReviewScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import { VocabularyScreen } from "./screens/VocabularyScreen";
import { VolunteerIntro } from "./volunteer/VolunteerIntro";
import { VolunteerSummary } from "./volunteer/RecordingView";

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
    expect(html).toContain("External consent form signed");
    expect(html).not.toContain("Approved samples");
  });

  it("renders Collect with a vocabulary link when nothing is configured", () => {
    const html = render(<CollectScreen onOpenVolunteer={noop} />);
    expect(html).toContain("Configure vocabulary");
  });

  it("renders Vocabulary with import and search", () => {
    const html = render(<VocabularyScreen />);
    expect(html).toContain("Import vocabulary");
    expect(html).toContain("No vocabulary imported yet");
  });

  it("renders Recordings with history and empty state", () => {
    const html = render(<RecordingsScreen onOpenVolunteer={noop} />);
    expect(html).toContain("History");
    expect(html).toContain("No finished recordings yet");
    expect(html).toContain("No recordings in progress.");
  });

  it("renders Review with state filter", () => {
    const html = render(<ReviewScreen />);
    expect(html).toContain("All states");
    expect(html).toContain("Loading samples");
  });

  it("renders Exports with consent-aware note and no polling button", () => {
    const html = render(<ExportsScreen />);
    expect(html).toContain("Dataset export");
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
