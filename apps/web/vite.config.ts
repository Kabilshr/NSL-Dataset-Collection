import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const commit = process.env.NSL_BUILD_COMMIT || "dev";
const branch = process.env.NSL_BUILD_BRANCH || "dev";
const builtAt = process.env.NSL_BUILD_AT || new Date(0).toISOString();

const require = createRequire(import.meta.url);

type CspRequest = { headers?: { host?: string | string[] | undefined } };
type CspResponse = { setHeader(name: string, value: string): unknown; headersSent?: boolean };

interface LocalWebsocketEndpoint {
  host: "localhost" | "127.0.0.1" | "[::1]";
  port: number;
}

function explicitLocalWebsocket(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  const match = /^(localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})$/i.exec(hostHeader.trim());
  if (!match) return null;
  const host = match[1]!.toLowerCase() as LocalWebsocketEndpoint["host"];
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return `ws://${host}:${port}`;
}

/** Dev CSP: same-origin connections plus only the exact loopback Vite HMR socket. */
export function devContentSecurityPolicy(hostHeader: string | undefined): string {
  const websocket = explicitLocalWebsocket(hostHeader);
  return websocket ? `connect-src 'self' ${websocket}` : "connect-src 'self'";
}

/** Preview has no HMR socket; only same-origin connections are permitted. */
export const PREVIEW_CONTENT_SECURITY_POLICY = "connect-src 'self'";

function hostHeader(req: CspRequest): string | undefined {
  const raw = req.headers?.host;
  return Array.isArray(raw) ? raw[0] : raw;
}

function applyCsp(req: CspRequest, res: CspResponse, policy: string): void {
  if (res.headersSent) return;
  res.setHeader("Content-Security-Policy", policy);
}
const qualityWorkerAssetFiles = [
  {
    url: "/quality-worker-assets/vision_bundle.js",
    file: require.resolve("@mediapipe/tasks-vision/vision_bundle.js"),
    contentType: "text/javascript; charset=utf-8",
  },
  {
    url: "/quality-worker-assets/vision_wasm_internal.js",
    file: require.resolve("@mediapipe/tasks-vision/vision_wasm_internal.js"),
    contentType: "text/javascript; charset=utf-8",
  },
  {
    url: "/quality-worker-assets/vision_wasm_internal.wasm",
    file: require.resolve("@mediapipe/tasks-vision/vision_wasm_internal.wasm"),
    contentType: "application/wasm",
  },
] as const;

/** Serves/emits raw classic MediaPipe assets for the quality worker. */
export function qualityWorkerAssetsPlugin(): Plugin {
  const byUrl = new Map<string, (typeof qualityWorkerAssetFiles)[number]>(
    qualityWorkerAssetFiles.map((asset) => [asset.url, asset]),
  );
  return {
    name: "nsl-quality-worker-assets",
    configureServer(server) {
      // Enforce CSP on every dev response before internal/raw middlewares.
      server.middlewares.use((req, res, next) => {
        applyCsp(req, res, devContentSecurityPolicy(hostHeader(req)));
        next();
      });
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split("?")[0] ?? "";
        const asset = byUrl.get(path);
        if (!asset) {
          next();
          return;
        }
        try {
          const body = readFileSync(asset.file);
          applyCsp(req, res, devContentSecurityPolicy(hostHeader(req)));
          res.statusCode = 200;
          res.setHeader("Content-Type", asset.contentType);
          res.setHeader("Content-Length", String(body.byteLength));
          res.setHeader("Cache-Control", "no-cache");
          res.end(req.method === "HEAD" ? undefined : body);
        } catch (error) {
          next(error);
        }
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        applyCsp(req, res, PREVIEW_CONTENT_SECURITY_POLICY);
        next();
      });
    },
    generateBundle() {
      for (const asset of qualityWorkerAssetFiles) {
        this.emitFile({
          type: "asset",
          fileName: asset.url.replace(/^\//, ""),
          source: readFileSync(asset.file),
        });
      }
    },
  };
}

// Local-only collection UI. The Go service owns /api/v1 on 127.0.0.1:8787.
export default defineConfig({
  define: {
    __NSL_BUILD__: JSON.stringify({ commit, branch, builtAt }),
  },
  plugins: [
    react(),
    qualityWorkerAssetsPlugin(),
    {
      // A build marker visible without executing JavaScript, so a stale served
      // index can be diagnosed with curl alone.
      name: "nsl-build-meta",
      transformIndexHtml(html) {
        return html.replace(
          "</head>",
          `  <meta name="nsl-build" content="${commit}" />\n  <meta name="nsl-built-at" content="${builtAt}" />\n</head>`,
        );
      },
    },
  ],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: "dist",
    target: "es2022",
    sourcemap: true,
  },
});
