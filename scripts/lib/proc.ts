import { toolEnv } from "./tools";

export interface Spawned {
  proc: ReturnType<typeof Bun.spawn>;
  name: string;
}

/** Spawn a long-lived child in the foreground with inherited stdio. */
export function spawnChild(name: string, cmd: string[], cwd: string, env = toolEnv()): Spawned {
  const proc = Bun.spawn(cmd, {
    cwd,
    env,
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
  });
  return { proc, name };
}

/** Terminate children politely, then forcibly after a grace period. */
export async function shutdownChildren(children: Spawned[], timeoutMs = 8000): Promise<void> {
  for (const child of children) {
    try {
      child.proc.kill("SIGTERM");
    } catch {
      // already gone
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = children.filter((c) => c.proc.exitCode === null);
    if (alive.length === 0) return;
    await Bun.sleep(150);
  }
  for (const child of children) {
    if (child.proc.exitCode === null) {
      try {
        child.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }
}

export function installSignalHandlers(children: Spawned[]): void {
  let shuttingDown = false;
  const stop = async (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    await shutdownChildren(children);
    process.exit(code);
  };
  process.on("SIGINT", () => void stop(0));
  process.on("SIGTERM", () => void stop(0));
  process.on("uncaughtException", (err) => {
    console.error(err);
    void stop(1);
  });
}
