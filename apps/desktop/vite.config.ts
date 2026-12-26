import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, normalizePath, type Plugin } from "vite";
import { z } from "zod";
import {
  extractSafeMaterialIconFileName,
  MATERIAL_ICON_BASE_PATH,
  MATERIAL_ICON_PUBLIC_DIR,
} from "./ui/components/file-icon/materialIconAssetPath.ts";

const host = process.env.TAURI_DEV_HOST;

const VIRTUAL_HIGHLIGHTS_THEMES_ID = "\0pamu:highlights-themes";
const VIRTUAL_PIERRE_THEMING_THEMES_ID = "\0pamu:pierre-theming-themes";
const VIRTUAL_WORKER_EMPTY_LANGS_ID = "\0pamu:worker-empty-shiki-langs";

const SHIKI_SUBSET_PATH = normalizePath(
  fileURLToPath(
    new URL("./ui/components/code-view/shikiSubset.ts", import.meta.url),
  ),
);
const PIERRE_DIFFS_ENTRY = fileURLToPath(import.meta.resolve("@pierre/diffs"));
const MATERIAL_ICONS_MANIFEST_PATH = fileURLToPath(
  import.meta.resolve("material-icon-theme/dist/material-icons.json"),
);
const MATERIAL_ICONS_DIR = join(
  dirname(dirname(MATERIAL_ICONS_MANIFEST_PATH)),
  "icons",
);
const PDFJS_CMAPS_BASE_PATH = "/pdfjs/cmaps/";
const PDFJS_CMAPS_PUBLIC_DIR = "pdfjs/cmaps";
const PDFJS_CMAPS_DIR = join(
  dirname(fileURLToPath(import.meta.resolve("pdfjs-dist/package.json"))),
  "cmaps",
);
const SAFE_CMAP_FILE_PATTERN = /^[A-Za-z0-9._-]+$/u;
const materialIconsManifestSchema = z.object({
  iconDefinitions: z
    .record(z.string(), z.object({ iconPath: z.string().optional() }))
    .optional(),
});

// Loads the allowlisted SVG basenames referenced by the `material-icon-theme` manifest.
function loadMaterialIconSvgSet(): ReadonlySet<string> {
  const rawManifest: unknown = JSON.parse(
    readFileSync(MATERIAL_ICONS_MANIFEST_PATH, "utf8"),
  );
  const manifest = materialIconsManifestSchema.parse(rawManifest);
  const files = new Set<string>();
  for (const def of Object.values(manifest.iconDefinitions ?? {})) {
    const fileName = extractSafeMaterialIconFileName(def.iconPath);
    if (fileName) {
      files.add(fileName);
    }
  }
  return files;
}

// Serves allowlisted `material-icon-theme` SVGs at `/material-icons/*` in dev and copies them into `dist/`.
function materialFileIconsAssetsPlugin(): Plugin {
  const validSvgFiles = loadMaterialIconSvgSet();
  let resolvedOutDir = "";
  return {
    name: "pamu-material-file-icons-assets",
    configResolved(config) {
      resolvedOutDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use(MATERIAL_ICON_BASE_PATH, (req, res, next) => {
        if (req.method !== "GET" && req.method !== "HEAD") {
          next();
          return;
        }
        const rawUrl = (req.url ?? "").split("?", 1)[0] ?? "";
        const fileName = rawUrl.replace(/^\/+/, "");
        if (
          !fileName ||
          fileName.includes("/") ||
          !validSvgFiles.has(fileName)
        ) {
          res.statusCode = 404;
          res.end();
          return;
        }
        const svg = readFileSync(join(MATERIAL_ICONS_DIR, fileName));
        res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
        res.setHeader("Cache-Control", "public, max-age=3600");
        res.end(svg);
      });
    },
    writeBundle() {
      const targetDir = join(resolvedOutDir, MATERIAL_ICON_PUBLIC_DIR);
      mkdirSync(targetDir, { recursive: true });
      for (const svgFile of validSvgFiles) {
        copyFileSync(
          join(MATERIAL_ICONS_DIR, svgFile),
          join(targetDir, svgFile),
        );
      }
    },
  };
}

// Serves bundled `pdfjs-dist` CMap files offline at `/pdfjs/cmaps/*` in dev and copies them into `dist/`.
function pdfJsCmapsAssetsPlugin(): Plugin {
  const validCmapFiles = new Set(
    existsSync(PDFJS_CMAPS_DIR)
      ? readdirSync(PDFJS_CMAPS_DIR).filter(
          (name) =>
            SAFE_CMAP_FILE_PATTERN.test(name) &&
            (name.endsWith(".bcmap") || name === "LICENSE"),
        )
      : [],
  );
  let resolvedOutDir = "";
  return {
    name: "pamu-pdfjs-cmaps-assets",
    configResolved(config) {
      resolvedOutDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use(PDFJS_CMAPS_BASE_PATH, (req, res, next) => {
        if (req.method !== "GET" && req.method !== "HEAD") {
          next();
          return;
        }
        const rawUrl = (req.url ?? "").split("?", 1)[0] ?? "";
        const fileName = rawUrl.replace(/^\/+/, "");
        if (
          !fileName ||
          fileName.includes("/") ||
          !validCmapFiles.has(fileName)
        ) {
          res.statusCode = 404;
          res.end();
          return;
        }
        const data = readFileSync(join(PDFJS_CMAPS_DIR, fileName));
        res.setHeader(
          "Content-Type",
          fileName.endsWith(".bcmap")
            ? "application/octet-stream"
            : "text/plain; charset=utf-8",
        );
        res.setHeader("Cache-Control", "public, max-age=3600");
        res.end(data);
      });
    },
    writeBundle() {
      const targetDir = join(resolvedOutDir, PDFJS_CMAPS_PUBLIC_DIR);
      mkdirSync(targetDir, { recursive: true });
      for (const fileName of validCmapFiles) {
        copyFileSync(
          join(PDFJS_CMAPS_DIR, fileName),
          join(targetDir, fileName),
        );
      }
    },
  };
}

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
      if (source === "@pierre/highlights/themes/loader") {
        return VIRTUAL_HIGHLIGHTS_THEMES_ID;
      }
      if (source === "@pierre/theming/themes") {
        return VIRTUAL_PIERRE_THEMING_THEMES_ID;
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
  plugins: [
    react(),
    tailwindcss(),
    curateCodeHighlighterAssetsPlugin(false),
    materialFileIconsAssetsPlugin(),
    pdfJsCmapsAssetsPlugin(),
  ],

  // Resolve `@/*` from `apps/desktop/tsconfig.json` and `@pamu/contracts` via workspace exports.
  resolve: {
    tsconfigPaths: true,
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
