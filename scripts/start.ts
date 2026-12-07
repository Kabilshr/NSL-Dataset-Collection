#!/usr/bin/env bun
/**
 * Single-command launch: provision/verify once, build only when stale, then
 * serve the compiled UI and API together on http://localhost:8787.
 *
 * Maintenance commands (setup/doctor/build) remain available separately.
 */
import { join } from "node:path";
import { installSignalHandlers, shutdownChildren, spawnChild } from "./lib/proc";
import { root, toolEnv } from "./lib/tools";
import { assertPortFree, prepare, StartupError } from "./prepare";

const verbose = process.argv.includes("--verbose");
const port = Number(process.env.NSL_PORT ?? 8787);

let prepared;
try {
  prepared = prepare(verbose);
  assertPortFree(port);
} catch (error) {
  if (error instanceof StartupError) {
    console.error(`\nStartup failed: ${error.message}\n`);
    process.exit(1);
  }
  throw error;
}

const dataDir = process.env.NSL_DATA ?? join(root, "data");
const webDist = join(root, "apps/web/dist");
const server = spawnChild(
  "server",
  [prepared.serverBinary, "--addr", `127.0.0.1:${port}`, "--data", dataDir, "--web", webDist],
  root,
  toolEnv(),
);
installSignalHandlers([server]);

console.log("\nNSL Dataset Collector");
console.log(`Running at http://localhost:${port}\n`);

// The server announces readiness; fail fast if it exits.
server.proc.exited.then((code) => {
  if (code !== 0) console.error(`Server exited with code ${code}.`);
  process.exit(code ?? 0);
});

// Best-effort readiness banner once the API answers (no noisy polling).
void (async () => {
  for (let i = 0; i < 40; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
      if (response.ok) return;
    } catch {
      /* not listening yet */
    }
    await Bun.sleep(250);
  }
  console.error("Warning: the API did not respond within 10 seconds; check the log above.");
})();

void shutdownChildren;
