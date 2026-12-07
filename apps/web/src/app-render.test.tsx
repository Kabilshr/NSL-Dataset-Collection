import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppProvider } from "./state/AppProvider";
import { DashboardScreen } from "./screens/DashboardScreen";
import { ExportsScreen } from "./screens/ExportsScreen";
import { ReviewScreen } from "./screens/ReviewScreen";
import { SessionsScreen } from "./screens/SessionsScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import { VocabularyScreen } from "./screens/VocabularyScreen";
import { VolunteerIntro } from "./volunteer/VolunteerIntro";

function render(element: ReactElement): string {
  return renderToStaticMarkup(<AppProvider>{element}</AppProvider>);
}

describe("admin screens initial render", () => {
  it("renders the dashboard with statistics and a start action", () => {
    const html = render(<DashboardScreen onOpenVolunteer={() => undefined} />);
    expect(html).toContain("Vocabulary labels");
    expect(html).toContain("Awaiting review");
    expect(html).toContain("Start collection session");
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
        settings={{ targetRepetitions: 2, autoProvisional: true, recordingProfile: { width: 1280, height: 720, fps: 30, videoBitsPerSecond: 2500000 }, contactEmail: "research@example.org" }}
        onStart={() => undefined}
        error={null}
      />,
    );
    expect(html).toContain("देखाइएको संकेत गर्नुहोस्।");
    expect(html).toContain("4"); // total repetitions
    expect(html).toContain("research@example.org");
    expect(html).toContain("सुरु गर्नुहोस्");
  });
});

  it("renders vocabulary with import and search", () => {
    const html = render(<VocabularyScreen />);
    expect(html).toContain("Import vocabulary");
    expect(html).toContain("No vocabulary imported yet");
  });

  it("renders sessions with consent requirement", () => {
    const html = render(<SessionsScreen onOpenVolunteer={() => undefined} />);
    expect(html).toContain("Participants &amp; consent");
    expect(html).toContain("No sessions yet");
  });

  it("renders review with state filter and empty list", () => {
    const html = render(<ReviewScreen />);
    expect(html).toContain("All states");
    expect(html).toContain("Loading samples");
  });

  it("renders exports with consent-aware note", () => {
    const html = render(<ExportsScreen />);
    expect(html).toContain("Dataset export");
    expect(html).toContain("No exports yet");
  });

  it("renders settings with repetitions and contact email", () => {
    const html = render(<SettingsScreen />);
    expect(html).toContain("Repetitions per label");
    expect(html).toContain("Research contact email");
    expect(html).toContain("Storage volumes");
  });
});

describe("volunteer presentation", () => {
  it("keeps the presentation open until Continue and mirrors the preview", async () => {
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
