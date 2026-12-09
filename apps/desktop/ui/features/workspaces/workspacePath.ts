/**
 * Pure workspace-relative and physical path normalization utilities plus shared
 * Git file-tree status classification (`GitFileStatusKind`) used across the file explorer,
 * Git status projection, and write-lease workspace matching.
 */

/** Optional Git working-tree status badge color classification for file tree rows. */
export type GitFileStatusKind =
  | "modified"
  | "added"
  | "deleted"
  | "untracked"
  | "conflicted"
  | "ignored";

// Normalizes a workspace-relative path to POSIX forward slashes with no leading `./` or trailing `/`.
export function normalizeRelativePath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+|\/+$/g, "");
}

// Returns the normalized parent directory relative path for one file path (`""` for workspace root files).
export function getParentRelativeDir(relativePath: string): string {
  const clean = normalizeRelativePath(relativePath);
  const slash = clean.lastIndexOf("/");
  if (slash <= 0) return "";
  return clean.slice(0, slash);
}

// Returns every ancestor directory relative path from workspace root `""` down to the target's parent directory.
export function getAncestorDirs(relativePath: string): string[] {
  const clean = normalizeRelativePath(relativePath);
  if (!clean) return [""];
  const segments = clean.split("/").filter(Boolean);
  const ancestors = [""];
  let current = "";
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = current
      ? `${current}/${segments[index]}`
      : (segments[index] ?? "");
    ancestors.push(current);
  }
  return ancestors;
}

// Joins a workspace root path and POSIX relative path using the workspace's native path separator.
export function joinWorkspaceAbsolutePath(
  workspaceRootPath: string,
  relativePath: string,
): string {
  const cleanRel = normalizeRelativePath(relativePath);
  const usesWindowsSep =
    workspaceRootPath.includes("\\") || /^[A-Za-z]:/.test(workspaceRootPath);
  const sep = usesWindowsSep ? "\\" : "/";
  const trimmedRoot = workspaceRootPath.replace(/[\\/]+$/, "");
  if (!cleanRel) return trimmedRoot || workspaceRootPath;
  const formattedRel = usesWindowsSep
    ? cleanRel.replace(/\//g, "\\")
    : cleanRel;
  return `${trimmedRoot}${sep}${formattedRel}`;
}

// Normalizes physical workspace paths for cross-platform identity comparison in renderer memory.
export function normalizeComparableWorkspacePath(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[A-Za-z]:/.test(normalized) ? normalized.toLowerCase() : normalized;
}

// Extracts the trailing basename across POSIX and Windows path separators, falling back to rawPath when empty.
export function extractPathBasename(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return rawPath;
  const segments = cleaned.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? rawPath;
}
