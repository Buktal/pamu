/**
 * Re-exports pure workspace path normalization utilities from `@/lib/executionRoot`.
 */
export {
  extractPathBasename,
  type GitFileStatusKind,
  getAncestorDirs,
  getParentRelativeDir,
  joinWorkspaceAbsolutePath,
  normalizeComparableWorkspacePath,
  normalizeRelativePath,
} from "@/lib/executionRoot";
