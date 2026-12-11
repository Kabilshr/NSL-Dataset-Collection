export interface FrontendBuild {
  commit: string;
  branch: string;
  builtAt: string;
}

/** Compile-time build identity; falls back to "dev" outside a Vite build. */
export function frontendBuild(): FrontendBuild {
  if (typeof __NSL_BUILD__ === "undefined") {
    return { commit: "dev", branch: "dev", builtAt: "" };
  }
  return __NSL_BUILD__;
}
