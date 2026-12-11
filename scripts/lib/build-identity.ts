import { readFileSync, writeFileSync } from "node:fs";
import { commandOutput, root, toolEnv } from "./tools";

export function buildIdentity() {
  const gitRevision = (flag: string) => {
    try {
      return commandOutput(["git", "-C", root, "rev-parse", flag, "HEAD"]) || "unknown";
    } catch {
      return "unknown";
    }
  };
  return {
    commit: gitRevision("--short"),
    branch: gitRevision("--abbrev-ref"),
    builtAt: new Date().toISOString(),
  };
}

type Identity = ReturnType<typeof buildIdentity>;

export function webBuildEnv({ commit, branch, builtAt }: Identity) {
  return { ...toolEnv(), NSL_BUILD_COMMIT: commit, NSL_BUILD_BRANCH: branch, NSL_BUILD_AT: builtAt };
}

export function goBuildFlags({ commit, branch, builtAt }: Identity) {
  return [
    `-X main.commit=${commit}`,
    `-X main.branch=${branch}`,
    `-X main.builtAt=${builtAt}`,
    `-X main.version=0.1.0+${commit}`,
  ].join(" ");
}

// Ignore build time when deciding staleness; only a checkout change needs to
// invalidate a component whose source files were otherwise unchanged.
function revision({ commit, branch }: Identity) {
  return JSON.stringify({ commit, branch });
}

export function matchesBuild(artifact: string, identity: Identity) {
  try {
    return readFileSync(`${artifact}.revision`, "utf8") === revision(identity);
  } catch {
    return false;
  }
}

export function recordBuild(artifact: string, identity: Identity) {
  writeFileSync(`${artifact}.revision`, revision(identity));
}
