import type { QualityWorkerAssets } from "./quality-protocol";

/**
 * Static same-origin URLs for the classic quality worker. The Vite config
 * serves these files raw in dev and emits them into dist for production, so
 * importScripts never receives a Vite-transformed ES module and no eval or
 * remote CDN is needed.
 */
export const qualityWorkerAssets: QualityWorkerAssets = {
  visionBundleUrl: "/quality-worker-assets/vision_bundle.js",
  wasmLoaderUrl: "/quality-worker-assets/vision_wasm_internal.js",
  wasmBinaryUrl: "/quality-worker-assets/vision_wasm_internal.wasm",
};
