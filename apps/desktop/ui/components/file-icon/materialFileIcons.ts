/**
 * Resolves `material-icon-theme` file and folder icon identifiers and maps them synchronously
 * once the lazily loaded manifest chunk is ready to static `/material-icons/<svgFile>` URLs
 * served by Vite in dev and emitted into `dist/`.
 */

import type { WorkspaceReferenceKind } from "@pamu/contracts";
import type { ResolvedThemeMode } from "@/lib/theme";
import {
  extractSafeMaterialIconFileName,
  MATERIAL_ICON_BASE_PATH,
} from "./materialIconAssetPath";

interface MaterialIconsManifestShape {
  file?: string;
  folder?: string;
  folderExpanded?: string;
  fileNames?: Record<string, string>;
  fileExtensions?: Record<string, string>;
  folderNames?: Record<string, string>;
  folderNamesExpanded?: Record<string, string>;
  iconDefinitions?: Record<string, { iconPath?: string }>;
  light?: {
    file?: string;
    folder?: string;
    folderExpanded?: string;
    fileNames?: Record<string, string>;
    fileExtensions?: Record<string, string>;
    folderNames?: Record<string, string>;
    folderNamesExpanded?: Record<string, string>;
  };
}

let manifest: MaterialIconsManifestShape | null = null;
let manifestVersion = 0;
let loadPromise: Promise<void> | null = null;
const listeners = new Set<() => void>();

// Notifies subscribed icon components once the manifest chunk finishes loading.
function emitManifestLoaded(): void {
  for (const listener of listeners) {
    listener();
  }
}

// Lazily loads the `material-icon-theme` manifest chunk on first icon render (keeping ~444 KB out of entry).
export function ensureMaterialIconsLoaded(): Promise<void> {
  if (manifest !== null) return Promise.resolve();
  if (!loadPromise) {
    loadPromise = import("material-icon-theme/dist/material-icons.json")
      .then((mod) => {
        const resolved =
          mod && typeof mod === "object" && "default" in mod
            ? mod.default
            : mod;
        manifest = resolved as MaterialIconsManifestShape;
        manifestVersion += 1;
        emitManifestLoaded();
      })
      .catch((error) => {
        loadPromise = null;
        throw error;
      });
  }
  return loadPromise;
}

// Subscribes to manifest readiness updates for `useSyncExternalStore`.
export function subscribeMaterialIconsManifest(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// Returns the monotonic manifest version snapshot (`0` while unloaded).
export function getMaterialIconsManifestVersion(): number {
  return manifestVersion;
}

// Resolves a `material-icon-theme` icon definition key for one file or directory name and theme mode.
export function resolveMaterialIconKey(params: {
  name: string;
  kind: WorkspaceReferenceKind;
  expanded?: boolean;
  themeMode?: ResolvedThemeMode;
}): string {
  const current = manifest;
  if (!current) {
    if (params.kind === "directory") {
      return params.expanded ? "folder-open" : "folder";
    }
    return "file";
  }
  const lower = params.name.trim().toLowerCase();
  const light = params.themeMode === "light" ? current.light : undefined;

  if (params.kind === "directory") {
    if (params.expanded) {
      return (
        light?.folderNamesExpanded?.[lower] ??
        current.folderNamesExpanded?.[lower] ??
        light?.folderExpanded ??
        current.folderExpanded ??
        "folder-open"
      );
    }
    return (
      light?.folderNames?.[lower] ??
      current.folderNames?.[lower] ??
      light?.folder ??
      current.folder ??
      "folder"
    );
  }

  const exactFile = light?.fileNames?.[lower] ?? current.fileNames?.[lower];
  if (exactFile) return exactFile;

  // Match longest compound extension first (e.g. `foo.test.ts` -> `test.ts`, then `ts`).
  const parts = lower.split(".");
  for (let start = 1; start < parts.length; start += 1) {
    const ext = parts.slice(start).join(".");
    const matched =
      light?.fileExtensions?.[ext] ?? current.fileExtensions?.[ext];
    if (matched) return matched;
  }

  return light?.file ?? current.file ?? "file";
}

// Resolves a validated relative SVG filename (e.g. `typescript.svg`) from a manifest icon definition key.
export function resolveMaterialIconSvgFile(iconKey: string): string | null {
  return extractSafeMaterialIconFileName(
    manifest?.iconDefinitions?.[iconKey]?.iconPath,
  );
}

// Resolves the static `/material-icons/<svgFile>` URL synchronously once the manifest is loaded.
export function resolveMaterialIconUrl(params: {
  name: string;
  kind: WorkspaceReferenceKind;
  expanded?: boolean;
  themeMode?: ResolvedThemeMode;
}): string | null {
  if (!manifest) return null;
  const iconKey = resolveMaterialIconKey(params);
  const svgFile = resolveMaterialIconSvgFile(iconKey);
  return svgFile ? `${MATERIAL_ICON_BASE_PATH}${svgFile}` : null;
}
