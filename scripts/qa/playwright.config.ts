import { defineConfig } from "@playwright/test";
import { artifacts } from "./fixture";
import { join } from "node:path";

export default defineConfig({
  testMatch: "browser.spec.ts",
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  reporter: "list",
  outputDir: join(artifacts, "playwright"),
  use: {
    viewport: { width: 1440, height: 900 },
    actionTimeout: 8_000,
    navigationTimeout: 12_000,
    screenshot: "only-on-failure",
    launchOptions: {
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
      ...(process.env.QA_CHROME_CHANNEL === "chrome" ? { channel: "chrome" } : {}),
    },
  },
});
