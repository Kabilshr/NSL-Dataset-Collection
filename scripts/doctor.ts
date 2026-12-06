/** Environment diagnostics. Never writes outside the project data dir. */
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commandOutput, findBin, root, toolEnv } from "./lib/tools";

const rows: Array<[string, string, boolean]> = [];
const add = (name: string, value: string | null, required = true) => rows.push([name, value ?? "missing", value !== null || !required]);

add("bun", Bun.version);
add("go", commandOutput([findBin("go") ?? "go", "version"]));
add("uv", commandOutput([findBin("uv") ?? "uv", "--version"]));
add("ffmpeg", commandOutput([findBin("ffmpeg") ?? "ffmpeg", "-version"]));
add("ffprobe", commandOutput([findBin("ffprobe") ?? "ffprobe", "-version"]));
add("python3", commandOutput([findBin("python3") ?? "python3", "--version"]));

const dataDir = process.env.NSL_DATA ?? join(root, "data");
let dataOk = false;
try {
  const probe = join(dataDir, ".doctor-probe");
  writeFileSync(probe, "ok");
  unlinkSync(probe);
  dataOk = true;
} catch {
  dataOk = false;
}
rows.push(["data dir writable", dataOk ? dataDir : `${dataDir} (not writable)`, dataOk]);

const dist = join(root, "apps/web/dist/index.html");
rows.push(["web build", existsSync(dist) ? "present" : "missing (run bun run build)", true]);
const workerVenv = join(root, "workers/vision/.venv/bin/python");
rows.push(["vision worker", existsSync(workerVenv) ? "venv present" : "not installed (optional; run bun run setup)", true]);

const nameWidth = Math.max(...rows.map(([n]) => n.length));
for (const [name, value, ok] of rows) {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name.padEnd(nameWidth)}  ${value}`);
}
const blocking = rows.filter(([, , ok]) => !ok);
console.log(`\n${blocking.length === 0 ? "doctor: no blocking problems" : `doctor: ${blocking.length} problem(s)`}`);
process.exit(blocking.length === 0 ? 0 : 1);
