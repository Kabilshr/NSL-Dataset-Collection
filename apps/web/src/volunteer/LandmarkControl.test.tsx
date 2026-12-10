import { describe, expect, it } from "bun:test";
import type { RefObject } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LandmarkCanvas, LandmarkStatus, LandmarkToggle } from "./LandmarkControl";

const noop = () => undefined;

describe("landmark toggle", () => {
  it("defaults to off and exposes a pressed state", () => {
    const html = renderToStaticMarkup(<LandmarkToggle enabled={false} onChange={noop} status="idle" />);
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain("Outline");
    expect(html).toContain("never part of the recording");
    expect(html).not.toContain("aria-busy");
  });

  it("announces the loading state without hiding the control", () => {
    const html = renderToStaticMarkup(<LandmarkToggle enabled onChange={noop} status="loading" />);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-busy="true"');
  });

  it("keeps the toggle usable when the guide is unavailable", () => {
    const html = renderToStaticMarkup(<LandmarkToggle enabled onChange={noop} status="unavailable" />);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("button");
  });
});

describe("landmark canvas", () => {
  it("is decorative, non-interactive and hidden while disabled", () => {
    const ref = { current: null } as RefObject<HTMLCanvasElement | null>;
    const html = renderToStaticMarkup(<LandmarkCanvas canvasRef={ref} enabled={false} />);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("display:none");
    expect(html).toContain("pointer-events:none");
  });

  it("is shown when enabled", () => {
    const ref = { current: null } as RefObject<HTMLCanvasElement | null>;
    const html = renderToStaticMarkup(<LandmarkCanvas canvasRef={ref} enabled />);
    expect(html).toContain("display:block");
  });
});

describe("landmark status", () => {
  it("stays silent when the guide is off", () => {
    expect(renderToStaticMarkup(<LandmarkStatus status="unavailable" enabled={false} />)).toBe("");
  });

  it("announces loading and unavailable states truthfully", () => {
    expect(renderToStaticMarkup(<LandmarkStatus status="loading" enabled />)).toContain("Loading outline");
    const unavailable = renderToStaticMarkup(<LandmarkStatus status="unavailable" reason="no models" enabled />);
    expect(unavailable).toContain("Outline unavailable");
    expect(unavailable).toContain('title="no models"');
    expect(renderToStaticMarkup(<LandmarkStatus status="running" enabled />)).toBe("");
  });
});
