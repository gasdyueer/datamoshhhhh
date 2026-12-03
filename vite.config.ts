import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  optimizeDeps: {
    exclude: ["@ffmpeg/ffmpeg", "@ffmpeg/util"],
  },
  server: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
    proxy: {
      // 光流 datamosh 后端（flow_dmosh/server.py）
      "/flow-api": {
        target: "http://127.0.0.1:5198",
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/flow-api/, ""),
      },
    },
  },
  build: {
    outDir: "dist",
  },
});
