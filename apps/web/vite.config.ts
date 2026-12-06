import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Local-only collection UI. The Go service owns /api/v1 on 127.0.0.1:8787.
export default defineConfig({
  plugins: [react()],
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
