import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const commit = process.env.NSL_BUILD_COMMIT || "dev";
const branch = process.env.NSL_BUILD_BRANCH || "dev";
const builtAt = process.env.NSL_BUILD_AT || new Date(0).toISOString();

// Local-only collection UI. The Go service owns /api/v1 on 127.0.0.1:8787.
export default defineConfig({
  define: {
    __NSL_BUILD__: JSON.stringify({ commit, branch, builtAt }),
  },
  plugins: [
    react(),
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
