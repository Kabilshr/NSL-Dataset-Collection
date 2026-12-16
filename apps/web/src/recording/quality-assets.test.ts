import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, preview } from "vite";
import { devContentSecurityPolicy, qualityWorkerAssetsPlugin } from "../../vite.config";
import { qualityWorkerAssets } from "./quality-assets";

describe("quality worker static assets", () => {
  it("serves raw classic MediaPipe scripts and wasm in Vite dev without ESM transform", async () => {
    const root = join(import.meta.dir, "../..");
    const server = await createServer({
      root,
      configFile: join(root, "vite.config.ts"),
      server: { host: "127.0.0.1", port: 0, strictPort: false },
      logLevel: "silent",
    });
    try {
      await server.listen();
      const address = server.resolvedUrls?.local[0];
      expect(address).toBeDefined();
      if (!address) throw new Error("dev server address missing");
      const expectedCsp = `connect-src 'self' ws://${new URL(address).host}`;
      const assertDevCsp = (response: Response) => {
        const csp = response.headers.get("content-security-policy");
        expect(csp).toBe(expectedCsp);
        expect(csp).not.toContain("*");
        expect(csp?.match(/ws:\/\/[^\s;]+/g) ?? []).toEqual([`ws://${new URL(address).host}`]);
      };

      const documentResponse = await fetch(new URL("/", address));
      expect(documentResponse.status).toBe(200);
      assertDevCsp(documentResponse);
      await documentResponse.body?.cancel();

      const workerResponse = await fetch(
        new URL("/src/recording/quality.worker.ts?worker_file&type=classic", address),
      );
      expect(workerResponse.status).toBe(200);
      assertDevCsp(workerResponse);
      await workerResponse.body?.cancel();

      const staticResponse = await fetch(new URL("/@vite/client", address));
      expect(staticResponse.status).toBe(200);
      assertDevCsp(staticResponse);
      await staticResponse.body?.cancel();

      const visionResponse = await fetch(new URL(qualityWorkerAssets.visionBundleUrl, address));
      expect(visionResponse.status).toBe(200);
      assertDevCsp(visionResponse);
      expect(visionResponse.headers.get("content-type")).toContain("javascript");
      const vision = await visionResponse.text();
      expect(vision.startsWith("import")).toBe(false);
      expect(vision).toContain("var Vision=");

      const loaderResponse = await fetch(new URL(qualityWorkerAssets.wasmLoaderUrl, address));
      expect(loaderResponse.status).toBe(200);
      assertDevCsp(loaderResponse);
      const loader = await loaderResponse.text();
      expect(loader.startsWith("import")).toBe(false);
      expect(loader).toContain("var ModuleFactory");

      const wasmResponse = await fetch(new URL(qualityWorkerAssets.wasmBinaryUrl, address));
      expect(wasmResponse.status).toBe(200);
      assertDevCsp(wasmResponse);
      expect(wasmResponse.headers.get("content-type")).toContain("application/wasm");
      const wasm = new Uint8Array(await wasmResponse.arrayBuffer());
      expect([wasm[0], wasm[1], wasm[2], wasm[3]]).toEqual([0x00, 0x61, 0x73, 0x6d]);
    } finally {
      await server.close();
    }
  });

  it("allows only explicit loopback Vite websocket endpoints in dev CSP", () => {
    expect(devContentSecurityPolicy("localhost:5173")).toBe("connect-src 'self' ws://localhost:5173");
    expect(devContentSecurityPolicy("127.0.0.1:5173")).toBe("connect-src 'self' ws://127.0.0.1:5173");
    expect(devContentSecurityPolicy("[::1]:5173")).toBe("connect-src 'self' ws://[::1]:5173");
    expect(devContentSecurityPolicy("evil.example:5173")).toBe("connect-src 'self'");
    expect(devContentSecurityPolicy("localhost:99999")).toBe("connect-src 'self'");
    expect(devContentSecurityPolicy(undefined)).toBe("connect-src 'self'");
  });

  it("enforces connect-src 'self' CSP on preview document, worker, and static responses", async () => {
    const root = join(import.meta.dir, "../..");
    const tempRoot = mkdtempSync(join(tmpdir(), "nsl-preview-csp-"));
    try {
      mkdirSync(join(tempRoot, "dist", "assets"), { recursive: true });
      mkdirSync(join(tempRoot, "dist", "quality-worker-assets"), { recursive: true });
      writeFileSync(join(tempRoot, "dist", "index.html"), "<!doctype html><html><body>preview</body></html>");
      writeFileSync(join(tempRoot, "dist", "assets", "worker.js"), "self.onmessage = () => {};");
      writeFileSync(join(tempRoot, "dist", "quality-worker-assets", "vision_bundle.js"), "var Vision = {};");
      const server = await preview({
        root: tempRoot,
        configFile: join(root, "vite.config.ts"),
        preview: { host: "127.0.0.1", port: 0, strictPort: false },
        logLevel: "silent",
      });
      try {
        const address = server.resolvedUrls?.local[0];
        expect(address).toBeDefined();
        if (!address) throw new Error("preview server address missing");
        for (const path of ["/", "/assets/worker.js", "/quality-worker-assets/vision_bundle.js"]) {
          const response = await fetch(new URL(path, address));
          expect(response.status, path).toBe(200);
          const csp = response.headers.get("content-security-policy");
          expect(csp, path).toBe("connect-src 'self'");
          expect(csp, path).not.toContain("*");
          expect(csp, path).not.toContain("ws://");
          await response.body?.cancel();
        }
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.httpServer.close((error) => (error ? reject(error) : resolve()));
          (server.httpServer as { closeAllConnections?: () => void }).closeAllConnections?.();
        });
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("emits the same static asset paths in production builds", () => {
    const plugin = qualityWorkerAssetsPlugin();
    const emitted: Array<{ fileName: string; size: number }> = [];
    const hook = plugin.generateBundle;
    const run = typeof hook === "function" ? hook : hook?.handler;
    if (!run) throw new Error("generateBundle hook missing");
    run.call(
      {
        emitFile(asset: { fileName: string; source: Uint8Array | string }) {
          emitted.push({
            fileName: asset.fileName,
            size: typeof asset.source === "string" ? asset.source.length : asset.source.byteLength,
          });
        },
      } as never,
      {} as never,
      {} as never,
      false as never,
    );
    expect(emitted.map((entry) => `/${entry.fileName}`)).toEqual([
      qualityWorkerAssets.visionBundleUrl,
      qualityWorkerAssets.wasmLoaderUrl,
      qualityWorkerAssets.wasmBinaryUrl,
    ]);
    expect(emitted.every((entry) => entry.size > 0)).toBe(true);
    expect(emitted[2]!.size).toBeGreaterThan(1_000_000);
  });
});
