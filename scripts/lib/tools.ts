import { existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";

const root = resolve(import.meta.dir, "..", "..");
const exe = process.platform === "win32" ? ".exe" : "";

export { root };

/** Locate an external binary: env override, PATH, then the project-local .tools dir. */
export function findBin(name: string): string | null {
  const envKey = `NSL_${name.toUpperCase()}`;
  const override = process.env[envKey];
  if (override && existsSync(override)) return override;

  for (const dir of (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    const candidate = join(dir, name + exe);
    if (existsSync(candidate)) return candidate;
  }
  const local = [
    join(root, ".tools", "ffmpeg", name + exe),
    join(root, ".tools", "go", "bin", name + exe),
  ];
  for (const candidate of local) if (existsSync(candidate)) return candidate;
  return null;
}

export function toolEnv(): Record<string, string> {
  const extra: string[] = [];
  const ff = join(root, ".tools", "ffmpeg");
  const go = join(root, ".tools", "go", "bin");
  if (existsSync(ff)) extra.push(ff);
  if (existsSync(go)) extra.push(go);
  const path = [...extra, process.env.PATH ?? ""].join(process.platform === "win32" ? ";" : ":");
  return { ...process.env as Record<string, string>, PATH: path };
}

export function commandOutput(cmd: string[], env = toolEnv()): string | null {
  try {
    const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", env });
    if (proc.exitCode !== 0) return null;
    return proc.stdout.toString().split("\n")[0]?.trim() ?? "";
  } catch {
    return null;
  }
}

export function dirOf(path: string): string {
  return dirname(path);
}
