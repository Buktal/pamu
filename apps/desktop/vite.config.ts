import process from "node:process";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), tailwindcss()],

  // Source aliases kept in sync with apps/desktop/tsconfig paths so `@pamu/contracts` resolves runtime constants directly from `packages/contracts/`.
  resolve: {
    alias: [
      {
        find: "@",
        replacement: fileURLToPath(new URL("./ui", import.meta.url)),
      },
      {
        find: "@pamu/contracts",
        replacement: fileURLToPath(
          new URL("../../packages/contracts/index.ts", import.meta.url),
        ),
      },
      {
        // Restricts Shiki's dynamic `shiki/langs` lookup inside `@pierre/diffs` workers to Pamu's curated mainstream subset.
        find: /^shiki\/langs$/,
        replacement: fileURLToPath(
          new URL("./ui/components/code-view/shikiSubset.ts", import.meta.url),
        ),
      },
    ],
  },

  worker: {
    format: "es" as const,
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
