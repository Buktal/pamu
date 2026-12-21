import process from "node:process";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, normalizePath, type Plugin } from "vite";

const host = process.env.TAURI_DEV_HOST;

const VIRTUAL_HIGHLIGHTS_THEMES_ID = "\0pamu:highlights-themes";
const VIRTUAL_PIERRE_THEMING_THEMES_ID = "\0pamu:pierre-theming-themes";
const VIRTUAL_WORKER_EMPTY_LANGS_ID = "\0pamu:worker-empty-shiki-langs";
const VIRTUAL_WORKER_EMPTY_HIGHLIGHTS_THEMES_ID =
  "\0pamu:worker-empty-highlights-themes";
const VIRTUAL_WORKER_EMPTY_PIERRE_THEMES_ID =
  "\0pamu:worker-empty-pierre-theming-themes";

const SHIKI_SUBSET_PATH = normalizePath(
  fileURLToPath(
    new URL("./ui/components/code-view/shikiSubset.ts", import.meta.url),
  ),
);
const PIERRE_DIFFS_ENTRY = fileURLToPath(import.meta.resolve("@pierre/diffs"));

// Restricts `@pierre/diffs` and Shiki language/theme catalogs to Pamu's curated subset.
function curateCodeHighlighterAssetsPlugin(isWorker: boolean): Plugin {
  return {
    name: isWorker
      ? "pamu-curate-code-assets-worker"
      : "pamu-curate-code-assets-main",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (source === "shiki/langs") {
        // `@pierre/diffs` resolves languages exclusively on the main thread; stub its dead worker branch.
        return isWorker ? VIRTUAL_WORKER_EMPTY_LANGS_ID : SHIKI_SUBSET_PATH;
      }
      if (source === "shiki/themes") {
        return SHIKI_SUBSET_PATH;
      }
      if (source === "@pierre/highlights/themes/loader") {
        return isWorker
          ? VIRTUAL_WORKER_EMPTY_HIGHLIGHTS_THEMES_ID
          : VIRTUAL_HIGHLIGHTS_THEMES_ID;
      }
      if (source === "@pierre/theming/themes") {
        return isWorker
          ? VIRTUAL_WORKER_EMPTY_PIERRE_THEMES_ID
          : VIRTUAL_PIERRE_THEMING_THEMES_ID;
      }
      if (
        importer === VIRTUAL_HIGHLIGHTS_THEMES_ID &&
        source.startsWith("@pierre/highlights/themes/")
      ) {
        return this.resolve(source, PIERRE_DIFFS_ENTRY, {
          ...options,
          skipSelf: true,
        });
      }
      return null;
    },
    load(id) {
      if (id === VIRTUAL_WORKER_EMPTY_LANGS_ID) {
        return "export const bundledLanguages = {};";
      }
      if (id === VIRTUAL_WORKER_EMPTY_HIGHLIGHTS_THEMES_ID) {
        return "export const themes = {};";
      }
      if (id === VIRTUAL_WORKER_EMPTY_PIERRE_THEMES_ID) {
        return "export const themes = { getTheme() { return undefined; } };";
      }
      if (id === VIRTUAL_HIGHLIGHTS_THEMES_ID) {
        return [
          "export const themes = {",
          '  "github-light": () => import("@pierre/highlights/themes/github-light"),',
          '  "github-dark": () => import("@pierre/highlights/themes/github-dark"),',
          "};",
        ].join("\n");
      }
      if (id === VIRTUAL_PIERRE_THEMING_THEMES_ID) {
        return [
          "const loaders = {",
          '  "github-light": () => import("@shikijs/themes/github-light"),',
          '  "github-dark": () => import("@shikijs/themes/github-dark"),',
          "};",
          "export const themes = {",
          "  getTheme(name) {",
          "    const load = loaders[name];",
          "    return load ? { name, load } : undefined;",
          "  },",
          "};",
        ].join("\n");
      }
      return null;
    },
  };
}

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), tailwindcss(), curateCodeHighlighterAssetsPlugin(false)],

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
    ],
  },

  worker: {
    format: "es" as const,
    plugins: () => [curateCodeHighlighterAssetsPlugin(true)],
    rolldownOptions: {
      transform: {
        define: {
          __DIFFS_WORKER__: "true",
        },
      },
    },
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
