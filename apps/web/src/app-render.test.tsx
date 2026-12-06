import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppProvider } from "./state/AppProvider";
import { DashboardScreen } from "./screens/DashboardScreen";
import { ExportsScreen } from "./screens/ExportsScreen";
import { ReviewScreen } from "./screens/ReviewScreen";
import { SessionScreen } from "./screens/SessionScreen";
import { SetupScreen } from "./screens/SetupScreen";

function render(element: ReactElement): string {
  return renderToStaticMarkup(<AppProvider>{element}</AppProvider>);
}

describe("screen initial render", () => {
  it("renders Setup with participant, vocabulary, camera, storage and settings sections", () => {
    const html = render(<SetupScreen />);
    expect(html).toContain("Participant &amp; consent");
    expect(html).toContain("Vocabulary");
    expect(html).toContain("Camera");
    expect(html).toContain("Storage &amp; volumes");
    expect(html).toContain("Recording settings");
    expect(html).toContain("UTF-8");
  });

  it("renders Session with prerequisites and explicit start", () => {
    const html = render(<SessionScreen />);
    expect(html).toContain("Start a recording");
    expect(html).toContain("No participant selected");
    expect(html).toContain("No vocabulary selected");
  });

  it("renders Review with state filter and empty samples", () => {
    const html = render(<ReviewScreen />);
    expect(html).toContain("Samples");
    expect(html).toContain("All states");
    expect(html).toContain("Select a sample");
  });

  it("renders Exports with create form and empty list", () => {
    const html = render(<ExportsScreen />);
    expect(html).toContain("Create export");
    expect(html).toContain("Require training consent");
    expect(html).toContain("No exports yet");
  });

  it("renders Dashboard with stat placeholders and worker state", () => {
    const html = render(<DashboardScreen />);
    expect(html).toContain("Participants");
    expect(html).toContain("Label coverage");
    expect(html).toContain("MediaPipe worker");
  });
});
