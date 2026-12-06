/**
 * Contract gate: parse the OpenAPI document, assert the locked route surface,
 * and verify every local $ref resolves. Run with `bun run contracts:check`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const root = join(import.meta.dir, "..");
const doc = parse(readFileSync(join(root, "packages/contracts/openapi.yaml"), "utf8")) as any;

const required = [
  "/api/v1/health",
  "/api/v1/time",
  "/api/v1/settings",
  "/api/v1/volumes",
  "/api/v1/vocabulary/preview",
  "/api/v1/vocabulary/imports",
  "/api/v1/participants",
  "/api/v1/participants/{participantId}/consents",
  "/api/v1/sessions",
  "/api/v1/sessions/{sessionId}/start",
  "/api/v1/sessions/{sessionId}/pause",
  "/api/v1/sessions/{sessionId}/resume",
  "/api/v1/sessions/{sessionId}/finish",
  "/api/v1/sessions/{sessionId}/recover",
  "/api/v1/sessions/{sessionId}/chunks",
  "/api/v1/sessions/{sessionId}/events",
  "/api/v1/sessions/{sessionId}/timeline",
  "/api/v1/sessions/{sessionId}/source",
  "/api/v1/samples",
  "/api/v1/samples/{sampleId}",
  "/api/v1/samples/{sampleId}/versions",
  "/api/v1/jobs",
  "/api/v1/exports",
  "/api/v1/exports/{exportId}/manifest",
  "/api/v1/stats",
];

const problems: string[] = [];
for (const p of required) if (!doc.paths?.[p]) problems.push(`missing path ${p}`);

const schemas = doc.components?.schemas ?? {};
const refs = new Set<string>();
const walk = (node: unknown) => {
  if (!node || typeof node !== "object") return;
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "$ref" && typeof v === "string" && v.startsWith("#/components/schemas/")) {
      refs.add(v.slice("#/components/schemas/".length));
    } else walk(v);
  }
};
walk(doc);
for (const r of refs) if (!schemas[r]) problems.push(`dangling $ref ${r}`);

if (problems.length) {
  console.error("contract problems:\n" + problems.map((p) => ` - ${p}`).join("\n"));
  process.exit(1);
}
console.log(`contracts OK: ${Object.keys(doc.paths).length} paths, ${Object.keys(schemas).length} schemas, ${refs.size} refs`);
