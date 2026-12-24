/**
 * Resolves `material-icon-theme` file and folder icon identifiers and maps them synchronously
 * to static `/material-icons/<svgFile>` URLs served by Vite in dev and emitted into `dist/`.
 */

import type { WorkspaceReferenceKind } from "@pamu/contracts";
import materialIconsManifest from "material-icon-theme/dist/material-icons.json";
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

const manifest = materialIconsManifest as MaterialIconsManifestShape;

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

// Resolves a validated relative SVG filename (e.g. `typescript.svg`) from a manifest icon definition key.
export function resolveMaterialIconSvgFile(iconKey: string): string | null {
  return extractSafeMaterialIconFileName(
    manifest.iconDefinitions?.[iconKey]?.iconPath,
  );
}

// Resolves the static `/material-icons/<svgFile>` URL synchronously for one file or directory entry.
export function resolveMaterialIconUrl(params: {
  name: string;
  kind: WorkspaceReferenceKind;
  expanded?: boolean;
  themeMode?: ResolvedThemeMode;
}): string | null {
  const iconKey = resolveMaterialIconKey(params);
  const svgFile = resolveMaterialIconSvgFile(iconKey);
  return svgFile ? `${MATERIAL_ICON_BASE_PATH}${svgFile}` : null;
}
