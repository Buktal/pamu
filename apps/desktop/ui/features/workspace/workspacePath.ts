/**
 * Re-exports pure workspace path normalization utilities from `@/lib/executionRoot`.
 */
export {
  extractPathBasename,
  type GitFileStatusKind,
  getAncestorDirs,
  getParentRelativeDir,
  joinWorkspaceAbsolutePath,
  normalizeRelativePath,
} from "@/lib/executionRoot";
