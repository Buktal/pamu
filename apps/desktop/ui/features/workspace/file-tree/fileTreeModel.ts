/**
 * Pure state machine and helper utilities for the virtualized lazy-loaded workspace file tree.
 * Manages ancestor path resolution, bounded expanded-directory watch lists, deduplicated watcher
 * refreshes, hierarchical node assembly, Git status styling, and sequential search-reveal expansion.
 */
import {
  MAX_WATCHED_DIRS,
  type WorkspaceDirectoryEntry,
  type WorkspaceDirectoryListing,
} from "@pamu/contracts";
import {
  type ExecutionRootTarget,
  type GitFileStatusKind,
  getAncestorDirs,
  getParentRelativeDir,
  joinWorkspaceAbsolutePath,
  normalizeRelativePath,
} from "@/lib/executionRoot";

export {
  type GitFileStatusKind,
  getAncestorDirs,
  getParentRelativeDir,
  joinWorkspaceAbsolutePath,
  normalizeRelativePath,
};

/** Data attribute tagging the directory expand/collapse chevron button inside tree rows. */
export const TREE_CHEVRON_DATA_ATTR = "data-tree-chevron";

/** Maximum number of expanded directories watched simultaneously (from Rust `MAX_WATCHED_DIRS`). */
export const MAX_WATCHED_EXPANDED_DIRS = MAX_WATCHED_DIRS;

/** Hierarchical node rendered inside the virtualized workspace file tree. */
export interface WorkspaceFileTreeNode {
  id: string;
  entry: WorkspaceDirectoryEntry;
  children: WorkspaceFileTreeNode[];
  isLoaded: boolean;
  isLoading: boolean;
  error: string | null;
  truncated: boolean;
}

/** One flattened visible row produced for `@tanstack/react-virtual` + ARIA `role="treeitem"`. */
export interface FlattenedFileTreeRow {
  node: WorkspaceFileTreeNode;
  level: number;
  parentId: string | null;
  posInSet: number;
  setSize: number;
}

/** Keyboard navigation command resolved from one WAI-ARIA TreeView keydown event. */
export type TreeKeyAction =
  | { type: "focus"; index: number; path: string }
  | { type: "toggleDir"; path: string }
  | { type: "openFile"; path: string }
  | { type: "rename"; path: string }
  | { type: "trash"; path: string }
  | { type: "contextMenu"; index: number; path: string };

/** Active inline create or rename session mounted inside the virtualized file tree. */
export type InlineTreeEditSession =
  | { mode: "create"; kind: "file" | "directory"; parentDir: string }
  | {
      mode: "rename";
      kind: "file" | "directory";
      targetPath: string;
      parentDir: string;
      initialName: string;
    };

/** Virtualized tree row representing either a filesystem entry or an inline creation input. */
export type VirtualizedTreeRow =
  | { kind: "entry"; row: FlattenedFileTreeRow }
  | {
      kind: "inlineCreate";
      id: string;
      parentDir: string;
      entryKind: "file" | "directory";
      level: number;
    };

export type InlineEntryNameErrorKey =
  | "files.invalidEntryNameEmpty"
  | "files.invalidEntryNameSegment"
  | "files.invalidEntryNameSlash"
  | "files.invalidEntryNameGit";

/** Pure immutable snapshot of lazy-loaded directory children, expansion state, and selection. */
export interface WorkspaceFileTreeState {
  workspaceId: string | null;
  worktreePath: string | null;
  rootKey: string | null;
  childrenByDir: Record<string, WorkspaceDirectoryEntry[]>;
  truncatedByDir: Record<string, boolean>;
  loadedDirs: ReadonlySet<string>;
  loadingDirs: ReadonlySet<string>;
  errorByDir: Record<string, string>;
  expandedDirs: ReadonlySet<string>;
  selectedPath: string | null;
  highlightedPath: string | null;
}

// Creates a clean initial file-tree state bound to `executionRoot`.
export function createEmptyFileTreeState(
  executionRoot: Pick<
    ExecutionRootTarget,
    "workspaceId" | "worktreePath" | "rootKey"
  > | null,
): WorkspaceFileTreeState {
  return {
    workspaceId: executionRoot?.workspaceId ?? null,
    worktreePath: executionRoot?.worktreePath ?? null,
    rootKey: executionRoot?.rootKey ?? null,
    childrenByDir: {},
    truncatedByDir: {},
    loadedDirs: new Set<string>(),
    loadingDirs: new Set<string>(),
    errorByDir: {},
    expandedDirs: new Set<string>(),
    selectedPath: null,
    highlightedPath: null,
  };
}

// Builds the bounded union of watched directories: root `""`, open file parent dirs first, then expanded folders.
export function getWatchedWorkspaceDirs(params: {
  expandedDirs: ReadonlySet<string>;
  openFilePaths?: readonly string[];
  maxWatched?: number;
}): string[] {
  const limit = Math.max(1, params.maxWatched ?? MAX_WATCHED_EXPANDED_DIRS);
  const ordered: string[] = [""];
  const seen = new Set<string>([""]);

  // Appends normalized, sorted, deduplicated directories into `ordered` up to the bounded watch limit.
  const appendSortedDirs = (dirs: Iterable<string>) => {
    const sorted = [...dirs]
      .map(normalizeRelativePath)
      .filter((dir) => dir.length > 0 && !seen.has(dir))
      .sort((left, right) => left.localeCompare(right));
    for (const dir of sorted) {
      if (ordered.length >= limit) return;
      if (seen.has(dir)) continue;
      seen.add(dir);
      ordered.push(dir);
    }
  };

  if (params.openFilePaths && params.openFilePaths.length > 0) {
    appendSortedDirs(params.openFilePaths.map(getParentRelativeDir));
  }
  appendSortedDirs(params.expandedDirs);

  return ordered;
}

// Builds the bounded list of watched directories: always includes root `""` plus sorted expanded folders.
export function getWatchedExpandedDirs(
  expandedDirs: ReadonlySet<string>,
  maxWatched: number = MAX_WATCHED_EXPANDED_DIRS,
): string[] {
  return getWatchedWorkspaceDirs({ expandedDirs, maxWatched });
}

// Returns deduplicated open file paths whose parent or ancestor directory appeared in a watcher change event.
export function computeTabsToRefreshOnWatchEvent(
  openFilePaths: readonly string[],
  changedRelativeDirs: readonly string[],
): string[] {
  const normalizedChanged = new Set<string>();
  for (const raw of changedRelativeDirs) {
    normalizedChanged.add(normalizeRelativePath(raw));
  }
  if (normalizedChanged.size === 0 || openFilePaths.length === 0) {
    return [];
  }

  const affected: string[] = [];
  const seen = new Set<string>();
  for (const rawPath of openFilePaths) {
    const cleanPath = normalizeRelativePath(rawPath);
    if (!cleanPath || seen.has(cleanPath)) continue;
    const parentDir = getParentRelativeDir(cleanPath);
    let matches = normalizedChanged.has(parentDir);
    if (!matches && parentDir.length > 0) {
      for (const changedDir of normalizedChanged) {
        if (changedDir.length > 0 && parentDir.startsWith(`${changedDir}/`)) {
          matches = true;
          break;
        }
      }
    }
    if (matches) {
      seen.add(cleanPath);
      affected.push(cleanPath);
    }
  }
  return affected;
}

// Filters and deduplicates changed directory paths from a watcher event to those currently loaded and visible.
export function computeDirsToRefreshOnWatchEvent(
  loadedDirs: ReadonlySet<string>,
  expandedDirs: ReadonlySet<string>,
  changedRelativeDirs: readonly string[],
): string[] {
  const seen = new Set<string>();
  const targets: string[] = [];
  for (const raw of changedRelativeDirs) {
    const dir = normalizeRelativePath(raw);
    if (seen.has(dir)) continue;
    const isVisible = dir === "" || expandedDirs.has(dir);
    if (isVisible && loadedDirs.has(dir)) {
      seen.add(dir);
      targets.push(dir);
    }
  }
  return targets;
}

// Returns all loaded directories that are currently visible (root `""` plus expanded directories).
export function getVisibleLoadedDirs(
  loadedDirs: ReadonlySet<string>,
  expandedDirs: ReadonlySet<string>,
): string[] {
  const dirs: string[] = [];
  if (loadedDirs.has("")) dirs.push("");
  const expanded = [...expandedDirs].sort((a, b) => a.localeCompare(b));
  for (const dir of expanded) {
    if (dir && loadedDirs.has(dir)) {
      dirs.push(dir);
    }
  }
  return dirs;
}

// Marks one directory as currently loading while clearing any prior error for that directory.
export function markDirectoryLoading(
  state: WorkspaceFileTreeState,
  relativeDir: string,
): WorkspaceFileTreeState {
  const dir = normalizeRelativePath(relativeDir);
  const nextLoading = new Set(state.loadingDirs);
  nextLoading.add(dir);
  const nextErrors = { ...state.errorByDir };
  delete nextErrors[dir];
  return {
    ...state,
    loadingDirs: nextLoading,
    errorByDir: nextErrors,
  };
}

// Commits a loaded single-level directory listing and prunes cached subtrees for removed folders.
export function applyDirectoryListing(
  state: WorkspaceFileTreeState,
  listing: WorkspaceDirectoryListing,
): WorkspaceFileTreeState {
  const dir = normalizeRelativePath(listing.relativeDir);
  const previousEntries = state.childrenByDir[dir] ?? [];
  const nextEntrySet = new Set(
    listing.entries
      .filter((entry) => entry.kind === "directory")
      .map((entry) => normalizeRelativePath(entry.relativePath)),
  );
  const removedDirs = previousEntries
    .filter((entry) => entry.kind === "directory")
    .map((entry) => normalizeRelativePath(entry.relativePath))
    .filter((oldPath) => !nextEntrySet.has(oldPath));

  const nextChildrenByDir = {
    ...state.childrenByDir,
    [dir]: listing.entries,
  };
  const nextTruncated = {
    ...state.truncatedByDir,
    [dir]: listing.truncated,
  };
  const nextLoaded = new Set(state.loadedDirs);
  nextLoaded.add(dir);
  const nextLoading = new Set(state.loadingDirs);
  nextLoading.delete(dir);
  const nextErrors = { ...state.errorByDir };
  delete nextErrors[dir];
  const nextExpanded = new Set(state.expandedDirs);

  // Prune any cached descendant state under directories that disappeared on disk.
  if (removedDirs.length > 0) {
    // Returns whether `candidate` matches or descends from any directory removed on disk.
    const isRemoved = (candidate: string) =>
      removedDirs.some(
        (removed) =>
          candidate === removed || candidate.startsWith(`${removed}/`),
      );
    for (const key of Object.keys(nextChildrenByDir)) {
      if (isRemoved(key)) delete nextChildrenByDir[key];
    }
    for (const key of Object.keys(nextTruncated)) {
      if (isRemoved(key)) delete nextTruncated[key];
    }
    for (const key of Object.keys(nextErrors)) {
      if (isRemoved(key)) delete nextErrors[key];
    }
    for (const key of [...nextLoaded]) {
      if (isRemoved(key)) nextLoaded.delete(key);
    }
    for (const key of [...nextLoading]) {
      if (isRemoved(key)) nextLoading.delete(key);
    }
    for (const key of [...nextExpanded]) {
      if (isRemoved(key)) nextExpanded.delete(key);
    }
  }

  return {
    ...state,
    childrenByDir: nextChildrenByDir,
    truncatedByDir: nextTruncated,
    loadedDirs: nextLoaded,
    loadingDirs: nextLoading,
    errorByDir: nextErrors,
    expandedDirs: nextExpanded,
  };
}

// Records a directory listing failure and clears its loading indicator.
export function applyDirectoryError(
  state: WorkspaceFileTreeState,
  relativeDir: string,
  errorMessage: string,
): WorkspaceFileTreeState {
  const dir = normalizeRelativePath(relativeDir);
  const nextLoading = new Set(state.loadingDirs);
  nextLoading.delete(dir);
  return {
    ...state,
    loadingDirs: nextLoading,
    errorByDir: {
      ...state.errorByDir,
      [dir]: errorMessage,
    },
  };
}

// Recursively assembles hierarchical tree nodes for all loaded branches starting at workspace root `""`.
export function buildTreeNodes(
  state: WorkspaceFileTreeState,
  parentDir = "",
): WorkspaceFileTreeNode[] {
  const entries = state.childrenByDir[parentDir] ?? [];
  return entries.map((entry) => {
    const id = normalizeRelativePath(entry.relativePath);
    const isDir = entry.kind === "directory";
    const isLoaded = isDir && state.loadedDirs.has(id);
    const isLoading = isDir && state.loadingDirs.has(id);
    const error = isDir ? (state.errorByDir[id] ?? null) : null;
    const truncated = isDir ? Boolean(state.truncatedByDir[id]) : false;
    const children =
      isDir && isLoaded && state.expandedDirs.has(id)
        ? buildTreeNodes(state, id)
        : [];
    return {
      id,
      entry,
      children,
      isLoaded,
      isLoading,
      error,
      truncated,
    };
  });
}

// Flattens currently visible tree nodes in visual order with ARIA level and sibling position metadata.
export function flattenVisibleTreeRows(
  nodes: readonly WorkspaceFileTreeNode[],
  parentId: string | null = null,
  level = 1,
  out: FlattenedFileTreeRow[] = [],
): FlattenedFileTreeRow[] {
  const setSize = nodes.length;
  for (let index = 0; index < setSize; index += 1) {
    const node = nodes[index];
    if (!node) continue;
    out.push({
      node,
      level,
      parentId,
      posInSet: index + 1,
      setSize,
    });
    if (node.children.length > 0) {
      flattenVisibleTreeRows(node.children, node.id, level + 1, out);
    }
  }
  return out;
}

// Flattens currently visible tree nodes in visual order so search-reveal can scroll virtualized rows accurately.
export function flattenVisibleNodeIds(
  nodes: readonly WorkspaceFileTreeNode[],
  out: string[] = [],
): string[] {
  for (const node of nodes) {
    out.push(node.id);
    if (node.children.length > 0) {
      flattenVisibleNodeIds(node.children, out);
    }
  }
  return out;
}

// Resolves one WAI-ARIA TreeView keyboard command against the flattened visible rows.
export function resolveTreeKeyAction(params: {
  key: string;
  metaKey?: boolean;
  shiftKey?: boolean;
  isEditing?: boolean;
  rows: readonly FlattenedFileTreeRow[];
  activeIndex: number;
  expandedDirs: ReadonlySet<string>;
}): TreeKeyAction | null {
  const { key, rows, expandedDirs } = params;
  if (params.isEditing || rows.length === 0) return null;
  const hasActive = params.activeIndex >= 0 && params.activeIndex < rows.length;

  if (key === "ArrowDown") {
    const nextIndex = hasActive
      ? Math.min(rows.length - 1, params.activeIndex + 1)
      : 0;
    const nextRow = rows[nextIndex];
    return nextRow
      ? { type: "focus", index: nextIndex, path: nextRow.node.id }
      : null;
  }
  if (key === "ArrowUp") {
    const nextIndex = hasActive
      ? Math.max(0, params.activeIndex - 1)
      : rows.length - 1;
    const nextRow = rows[nextIndex];
    return nextRow
      ? { type: "focus", index: nextIndex, path: nextRow.node.id }
      : null;
  }
  if (key === "Home") {
    const first = rows[0];
    return first ? { type: "focus", index: 0, path: first.node.id } : null;
  }
  if (key === "End") {
    const lastIndex = rows.length - 1;
    const last = rows[lastIndex];
    return last
      ? { type: "focus", index: lastIndex, path: last.node.id }
      : null;
  }

  const clamped = hasActive ? params.activeIndex : 0;
  const current = rows[clamped];
  if (!current) return null;
  const isDir = current.node.entry.kind === "directory";
  const isExpanded = isDir && expandedDirs.has(current.node.id);
  if (key === "ArrowRight") {
    if (!isDir) return null;
    if (!isExpanded) {
      return { type: "toggleDir", path: current.node.id };
    }
    const firstChild = rows[clamped + 1];
    if (firstChild && firstChild.parentId === current.node.id) {
      return { type: "focus", index: clamped + 1, path: firstChild.node.id };
    }
    return null;
  }
  if (key === "ArrowLeft") {
    if (isExpanded) {
      return { type: "toggleDir", path: current.node.id };
    }
    if (current.parentId) {
      const parentIndex = rows.findIndex(
        (row) => row.node.id === current.parentId,
      );
      if (parentIndex !== -1) {
        return { type: "focus", index: parentIndex, path: current.parentId };
      }
    }
    return null;
  }
  if (key === "Enter" || key === " ") {
    return isDir
      ? { type: "toggleDir", path: current.node.id }
      : { type: "openFile", path: current.node.id };
  }
  if (key === "F2") {
    return { type: "rename", path: current.node.id };
  }
  if (key === "Delete" || (key === "Backspace" && params.metaKey)) {
    return { type: "trash", path: current.node.id };
  }
  if (key === "ContextMenu" || (key === "F10" && params.shiftKey)) {
    return { type: "contextMenu", index: clamped, path: current.node.id };
  }
  return null;
}

// Finds the next visible tree row matching a WAI-ARIA typeahead prefix, wrapping around cleanly.
export function findTreeTypeaheadMatch(params: {
  rows: readonly FlattenedFileTreeRow[];
  activeIndex: number;
  query: string;
}): { index: number; path: string } | null {
  const { rows, activeIndex, query } = params;
  const normalized = query.toLowerCase();
  if (rows.length === 0 || normalized.length === 0) return null;

  // Multi-character queries stay on the active row if it continues to match; single-char queries cycle forward.
  const startIndex =
    activeIndex >= 0 && activeIndex < rows.length
      ? normalized.length > 1
        ? activeIndex
        : (activeIndex + 1) % rows.length
      : 0;

  for (let offset = 0; offset < rows.length; offset += 1) {
    const index = (startIndex + offset) % rows.length;
    const row = rows[index];
    if (row?.node.entry.name.toLowerCase().startsWith(normalized)) {
      return { index, path: row.node.id };
    }
  }
  return null;
}

// Resolves the semantic text color class for one tree row from optional Git status and ignore metadata.
export function resolveTreeEntryColorClass(params: {
  gitStatus?: GitFileStatusKind;
  ignored: boolean;
  hidden: boolean;
}): string {
  if (params.gitStatus === "modified") return "text-git-modified";
  if (params.gitStatus === "added" || params.gitStatus === "untracked") {
    return "text-git-added";
  }
  if (params.gitStatus === "deleted" || params.gitStatus === "conflicted") {
    return "text-git-deleted";
  }
  if (params.gitStatus === "ignored" || params.ignored) {
    return "text-subtle-foreground";
  }
  if (params.hidden) return "text-muted-foreground";
  return "text-foreground";
}

// Sequentially loads any unloaded ancestor directories and expands the full path to reveal `targetRelativePath`.
export async function revealPathInTreeState(params: {
  state: WorkspaceFileTreeState;
  targetRelativePath: string;
  loadDirectory: (relativeDir: string) => Promise<WorkspaceDirectoryListing>;
}): Promise<WorkspaceFileTreeState> {
  const target = normalizeRelativePath(params.targetRelativePath);
  const ancestors = getAncestorDirs(target);
  let nextState = params.state;

  for (const dir of ancestors) {
    if (!nextState.loadedDirs.has(dir)) {
      const listing = await params.loadDirectory(dir);
      nextState = applyDirectoryListing(nextState, listing);
    }
  }

  const nextExpanded = new Set(nextState.expandedDirs);
  for (const dir of ancestors) {
    if (dir.length > 0) {
      nextExpanded.add(dir);
    }
  }

  return {
    ...nextState,
    expandedDirs: nextExpanded,
    selectedPath: target,
    highlightedPath: target,
  };
}

// Returns whether a DOM event target originated on or inside a tree row's expand/collapse chevron button.
export function isTreeChevronEventTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as { closest?: (selector: string) => unknown };
  if (typeof element.closest === "function") {
    return Boolean(element.closest(`[${TREE_CHEVRON_DATA_ATTR}="true"]`));
  }
  return false;
}

// Toggles one normalized directory path inside an expanded directory set and returns the next set.
export function toggleExpandedDirectorySet(
  expandedDirs: ReadonlySet<string>,
  relativeDir: string,
): Set<string> {
  const clean = normalizeRelativePath(relativeDir);
  const next = new Set(expandedDirs);
  if (!clean) return next;
  if (next.has(clean)) {
    next.delete(clean);
  } else {
    next.add(clean);
  }
  return next;
}

// Dispatches a single tree-row pointer click while ignoring bubbled clicks from the expand/collapse chevron.
export function dispatchTreeRowClick(params: {
  target: unknown;
  nodeId: string;
  isDirectory: boolean;
  onSelectPath: (relativePath: string) => void;
  onToggleDirectory: (relativeDir: string) => void;
  onSelectFile: (relativePath: string) => void;
}): boolean {
  if (isTreeChevronEventTarget(params.target)) {
    return false;
  }
  params.onSelectPath(params.nodeId);
  if (params.isDirectory) {
    params.onToggleDirectory(params.nodeId);
  } else {
    params.onSelectFile(params.nodeId);
  }
  return true;
}

// Resolves the target parent directory for a header-triggered New File / New Folder action.
export function resolveCreateTargetDir(
  selectedPath: string | null,
  childrenByDir: Record<string, WorkspaceDirectoryEntry[]>,
): string {
  const clean = selectedPath ? normalizeRelativePath(selectedPath) : "";
  if (!clean) return "";
  const parent = getParentRelativeDir(clean);
  const siblings = childrenByDir[parent] ?? [];
  const match = siblings.find(
    (entry) => normalizeRelativePath(entry.relativePath) === clean,
  );
  if (match?.kind === "directory") return clean;
  return parent;
}

// Computes the initial text selection range for inline rename (stem only for files with extensions).
export function computeRenameSelectionRange(
  name: string,
  kind: "file" | "directory",
): [number, number] {
  if (kind === "directory") return [0, name.length];
  const lastDot = name.lastIndexOf(".");
  if (lastDot <= 0) return [0, name.length];
  return [0, lastDot];
}

// Checks whether a single path segment aliases `.git` (including NTFS trailing-dot/short-name forms).
function isGitMetadataSegment(segment: string): boolean {
  const lowered = segment.trimEnd().replace(/\.+$/, "").toLowerCase();
  if (lowered === ".git") return true;
  if (/^git~\d+$/.test(lowered)) return true;
  return false;
}

// Validates a user-typed inline entry name or nested create path before invoking backend IPC.
export function validateInlineEntryName(
  rawInput: string,
  mode: "create" | "rename",
):
  | { ok: true; normalized: string }
  | { ok: false; errorKey: InlineEntryNameErrorKey } {
  const trimmed = rawInput.trim();
  if (!trimmed) return { ok: false, errorKey: "files.invalidEntryNameEmpty" };
  if (trimmed.includes("\\") || trimmed.includes("\0")) {
    return { ok: false, errorKey: "files.invalidEntryNameSegment" };
  }
  if (mode === "rename" && trimmed.includes("/")) {
    return { ok: false, errorKey: "files.invalidEntryNameSlash" };
  }
  if (trimmed.startsWith("/") || trimmed.endsWith("/")) {
    return { ok: false, errorKey: "files.invalidEntryNameSegment" };
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return { ok: false, errorKey: "files.invalidEntryNameSegment" };
    }
    if (isGitMetadataSegment(seg)) {
      return { ok: false, errorKey: "files.invalidEntryNameGit" };
    }
  }
  return { ok: true, normalized: segments.join("/") };
}

// Picks the next tree row path to focus after `trashedPath` is removed from the visible list.
export function resolveNextFocusPathAfterTrash(
  rows: readonly FlattenedFileTreeRow[],
  trashedPath: string,
): string | null {
  const clean = normalizeRelativePath(trashedPath);
  const index = rows.findIndex((row) => row.node.id === clean);
  if (index === -1) return null;
  const isUnderTrashed = (id: string) =>
    id === clean || id.startsWith(`${clean}/`);
  for (let i = index + 1; i < rows.length; i += 1) {
    const candidate = rows[i];
    if (candidate && !isUnderTrashed(candidate.node.id)) {
      return candidate.node.id;
    }
  }
  for (let i = index - 1; i >= 0; i -= 1) {
    const candidate = rows[i];
    if (candidate && !isUnderTrashed(candidate.node.id)) {
      return candidate.node.id;
    }
  }
  return null;
}

// Injects an inline creation row into the flattened virtualized list at its target folder position.
export function buildVirtualizedTreeRows(
  rows: readonly FlattenedFileTreeRow[],
  editSession: InlineTreeEditSession | null,
): VirtualizedTreeRow[] {
  const items: VirtualizedTreeRow[] = rows.map((row) => ({
    kind: "entry",
    row,
  }));
  if (editSession?.mode !== "create") return items;
  const parentDir = normalizeRelativePath(editSession.parentDir);
  const inlineRow: VirtualizedTreeRow = {
    kind: "inlineCreate",
    id: `__inline_create__:${parentDir}:${editSession.kind}`,
    parentDir,
    entryKind: editSession.kind,
    level: 1,
  };
  if (!parentDir) {
    return [inlineRow, ...items];
  }
  const parentIndex = rows.findIndex((row) => row.node.id === parentDir);
  if (parentIndex === -1) {
    return [inlineRow, ...items];
  }
  const parentRow = rows[parentIndex];
  const nestedRow: VirtualizedTreeRow = {
    ...inlineRow,
    level: (parentRow?.level ?? 1) + 1,
  };
  return [
    ...items.slice(0, parentIndex + 1),
    nestedRow,
    ...items.slice(parentIndex + 1),
  ];
}
