import { defineConfig } from "@playwright/test";
import { artifacts } from "./fixture";
import { isAbsolute, join, relative, resolve } from "node:path";

const firefox = process.env.QA_BROWSER === "firefox";
// Playwright cleans its output directory at startup. Never allow an override to
// target the synthetic artifact root itself or anything outside it.
const outputDir = process.env.QA_OUTPUT_DIR ? resolve(process.env.QA_OUTPUT_DIR) : join(artifacts, "playwright");
const outputRelative = relative(resolve(artifacts), outputDir);
if (!outputRelative || outputRelative.startsWith("..") || isAbsolute(outputRelative)) {
  throw new Error("QA_OUTPUT_DIR must be a subdirectory of dev-artifacts/qa");
}

export default defineConfig({
  testMatch: ["browser.spec.ts", "multi-vocabulary.api.spec.ts", "multi-vocabulary.browser.spec.ts"],
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  reporter: "list",
  outputDir,
  use: {
    browserName: firefox ? "firefox" : "chromium",
    viewport: { width: 1440, height: 900 },
    actionTimeout: 8_000,
    navigationTimeout: 12_000,
    screenshot: "only-on-failure",
    launchOptions: {
      args: firefox ? [] : ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
      ...(!firefox && process.env.QA_CHROME_CHANNEL === "chrome" ? { channel: "chrome" } : {}),
    },
  },
});
