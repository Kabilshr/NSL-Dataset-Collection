#!/usr/bin/env bun
/** Run contract checks, Go tests and web tests. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { findBin, root, toolEnv } from "./lib/tools";

const results: Array<[string, number]> = [];

function run(name: string, cwd: string, cmd: string[]): void {
  console.log(`\n== ${name}`);
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit", env: toolEnv() });
  results.push([name, proc.exitCode ?? 1]);
}

run("contracts", root, [findBin("bun") ?? "bun", "run", "contracts:check"]);
run("typecheck", root, [findBin("bun") ?? "bun", "run", "typecheck"]);

const go = findBin("go");
if (!go) {
  console.error("Go not found; cannot run server tests");
  results.push(["go tests", 1]);
} else {
  run("go tests", join(root, "apps/server"), [go, "test", "./..."]);
  run("go vet", join(root, "apps/server"), [go, "vet", "./..."]);
}

const web = join(root, "apps/web");
if (existsSync(join(web, "package.json"))) {
  run("web tests", web, [findBin("bun") ?? "bun", "test"]);
}

console.log("\nSummary");
for (const [name, code] of results) console.log(`  ${code === 0 ? "PASS" : "FAIL"}  ${name}`);
const failed = results.filter(([, c]) => c !== 0).length;
process.exit(failed === 0 ? 0 : 1);
