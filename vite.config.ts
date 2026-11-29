import { defineConfig } from "vite";

// Static build; relative base so dist/ works from any path (Vercel preview or file server).
export default defineConfig({
  base: "./",
  build: { target: "es2022", chunkSizeWarningLimit: 900 },
});
