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
