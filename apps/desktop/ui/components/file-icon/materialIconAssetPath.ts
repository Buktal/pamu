/**
 * Single-source URL prefix and SVG basename allowlist shared by Vite asset bundling
 * (`vite.config.ts`) and runtime `material-icon-theme` resolution (`materialFileIcons.ts`).
 */

export const MATERIAL_ICON_PUBLIC_DIR = "material-icons";
export const MATERIAL_ICON_BASE_PATH = `/${MATERIAL_ICON_PUBLIC_DIR}/`;

const SAFE_MATERIAL_ICON_FILE_RE = /^[a-z0-9][a-z0-9._-]*\.svg$/i;

// Extracts a validated relative SVG basename (e.g. `typescript.svg`) from a manifest icon path.
export function extractSafeMaterialIconFileName(
  iconPath: string | undefined,
): string | null {
  if (!iconPath) return null;
  const slashIndex = iconPath.lastIndexOf("/");
  const fileName =
    slashIndex === -1 ? iconPath : iconPath.slice(slashIndex + 1);
  return SAFE_MATERIAL_ICON_FILE_RE.test(fileName) ? fileName : null;
}
