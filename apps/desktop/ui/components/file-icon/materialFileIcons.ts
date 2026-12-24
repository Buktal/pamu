/**
 * Resolves `material-icon-theme` file and folder icon identifiers and lazily loads their SVG URLs.
 * Falls back cleanly to Lucide icons when an SVG is still loading or when running outside Vite (e.g. `bun test`).
 */

import type { WorkspaceReferenceKind } from "@pamu/contracts";
import materialIconsManifest from "material-icon-theme/dist/material-icons.json";
import { useEffect, useState } from "react";
import type { ResolvedThemeMode } from "@/lib/theme";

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

const manifest = materialIconsManifest as MaterialIconsManifestShape;

// Vite lazy glob over installed `material-icon-theme` SVGs; gracefully empty in non-Vite test runtimes.
const ICON_LOADERS: Record<string, () => Promise<string>> =
  typeof import.meta.glob === "function"
    ? import.meta.glob<string>(
        "/node_modules/material-icon-theme/icons/*.svg",
        { query: "?url", import: "default" },
      )
    : {};

const loadedIconUrlCache = new Map<string, string>();
const inflightIconPromises = new Map<string, Promise<string | null>>();

// Clears cached material file icon URLs and pending lazy-load promises.
export function clearMaterialFileIconCache(): void {
  loadedIconUrlCache.clear();
  inflightIconPromises.clear();
}

// Resolves a `material-icon-theme` icon definition key for one file or directory name and theme mode.
export function resolveMaterialIconKey(params: {
  name: string;
  kind: WorkspaceReferenceKind;
  expanded?: boolean;
  themeMode?: ResolvedThemeMode;
}): string {
  const lower = params.name.trim().toLowerCase();
  const light = params.themeMode === "light" ? manifest.light : undefined;

  if (params.kind === "directory") {
    if (params.expanded) {
      return (
        light?.folderNamesExpanded?.[lower] ??
        manifest.folderNamesExpanded?.[lower] ??
        light?.folderExpanded ??
        manifest.folderExpanded ??
        "folder-open"
      );
    }
    return (
      light?.folderNames?.[lower] ??
      manifest.folderNames?.[lower] ??
      light?.folder ??
      manifest.folder ??
      "folder"
    );
  }

  const exactFile = light?.fileNames?.[lower] ?? manifest.fileNames?.[lower];
  if (exactFile) return exactFile;

  // Match longest compound extension first (e.g. `foo.test.ts` -> `test.ts`, then `ts`).
  const parts = lower.split(".");
  for (let start = 1; start < parts.length; start += 1) {
    const ext = parts.slice(start).join(".");
    const matched =
      light?.fileExtensions?.[ext] ?? manifest.fileExtensions?.[ext];
    if (matched) return matched;
  }

  return light?.file ?? manifest.file ?? "file";
}

// Resolves the relative SVG filename (e.g. `typescript.svg`) from a manifest icon definition key.
export function resolveMaterialIconSvgFile(iconKey: string): string | null {
  const iconPath = manifest.iconDefinitions?.[iconKey]?.iconPath;
  if (!iconPath) return null;
  const slashIndex = iconPath.lastIndexOf("/");
  return slashIndex === -1 ? iconPath : iconPath.slice(slashIndex + 1);
}

// Loads and caches the Vite asset URL for one `material-icon-theme` SVG file name.
function loadMaterialIconUrl(svgFile: string): Promise<string | null> {
  const cached = loadedIconUrlCache.get(svgFile);
  if (cached) return Promise.resolve(cached);
  const existing = inflightIconPromises.get(svgFile);
  if (existing) return existing;

  const loaderKey = `/node_modules/material-icon-theme/icons/${svgFile}`;
  const loader = ICON_LOADERS[loaderKey];
  if (!loader) return Promise.resolve(null);

  const promise = loader()
    .then((url) => {
      loadedIconUrlCache.set(svgFile, url);
      inflightIconPromises.delete(svgFile);
      return url;
    })
    .catch(() => {
      inflightIconPromises.delete(svgFile);
      return null;
    });
  inflightIconPromises.set(svgFile, promise);
  return promise;
}

// Resolves the synchronous icon URL for `svgFile` without leaking a previously rendered file's icon URL.
export function selectCurrentMaterialIconUrl(
  svgFile: string | null,
  cachedUrl: string | null,
  resolved: { readonly svgFile: string | null; readonly url: string | null },
): string | null {
  if (!svgFile) return null;
  if (cachedUrl !== null) return cachedUrl;
  return resolved.svgFile === svgFile ? resolved.url : null;
}

// React hook resolving the cached SVG asset URL for one file or directory entry.
export function useMaterialFileIconUrl(params: {
  name: string;
  kind: WorkspaceReferenceKind;
  expanded?: boolean;
  themeMode: ResolvedThemeMode;
}): string | null {
  const iconKey = resolveMaterialIconKey(params);
  const svgFile = resolveMaterialIconSvgFile(iconKey);
  const cached = svgFile ? (loadedIconUrlCache.get(svgFile) ?? null) : null;
  const [resolved, setResolved] = useState<{
    svgFile: string | null;
    url: string | null;
  }>(() => ({ svgFile, url: cached }));

  useEffect(() => {
    if (!svgFile) return;
    const hit = loadedIconUrlCache.get(svgFile);
    if (hit) {
      setResolved((prev) =>
        prev.svgFile === svgFile && prev.url === hit
          ? prev
          : { svgFile, url: hit },
      );
      return;
    }
    let active = true;
    void loadMaterialIconUrl(svgFile).then((url) => {
      if (active) setResolved({ svgFile, url });
    });
    return () => {
      active = false;
    };
  }, [svgFile]);

  return selectCurrentMaterialIconUrl(svgFile, cached, resolved);
}
