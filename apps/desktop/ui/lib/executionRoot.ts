/**
 * Canonical frontend `ExecutionRoot` context derivation, deterministic bucket-key construction,
 * physical path normalization, and backend watcher event matching shared across Files, Editor,
 * Local Git, Terminal, Workspace Path actions, and Composer `@` references.
 */

import type { HostPlatform, Thread, Workspace } from "@pamu/contracts";

/** Minimal execution-root addressing descriptor used across stores, IPC adapters, and sync bridges. */
export interface ExecutionRootTarget {
  workspaceId: string;
  worktreePath: string | null;
  rootKey: string;
  executionRootKey: string;
  workspaceName?: string | null;
  workspacePath?: string | null;
  executionPath?: string | null;
}

/** Complete active execution-root context derived from the active thread or Home workspace draft. */
export interface ExecutionRootContext extends ExecutionRootTarget {
  workspaceName: string;
  workspacePath: string;
  executionPath: string;
  isWorktree: boolean;
  workspaceAvailable: boolean;
  available: boolean;
  isGitRepo: boolean;
  gitBranch: string | null;
}

/** Minimal event or snapshot shape carrying execution-root scoping fields from the Rust backend. */
export interface ExecutionRootScopedEvent {
  workspaceId: string;
  worktreePath?: string | null;
  executionRootKey?: string | null;
}

// Strips Windows extended-length verbatim path prefixes (`\\?\UNC\` -> `\\`, `\\?\` -> ``).
export function stripWindowsVerbatimPrefix(value: string): string {
  return value.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
}

// Normalizes an optional worktree path into a trimmed non-empty string or `null`.
export function normalizeWorktreePath(
  worktreePath?: string | null,
): string | null {
  const trimmed = worktreePath?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

// Normalizes a physical path or backend `executionRootKey` into a cross-platform comparable key,
// mirroring `core/runtime/src/workspace/canonical.rs::normalize_identity_key`.
export function normalizeExecutionRootPathKey(rawPath: string): string {
  const trimmed = rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/\/\?\/unc\/(?=[^/])/i, "//")
    .replace(/^\/\/\?\/([A-Za-z]:\/)/, "$1");
  if (!trimmed) return "";
  if (/^\/+$/.test(trimmed)) return "/";
  if (/^[A-Za-z]:\/?$/.test(trimmed)) {
    return `${trimmed.slice(0, 1).toLowerCase()}:/`;
  }
  const stripped = trimmed.replace(/\/+$/, "");
  return /^[A-Za-z]:/.test(stripped) || stripped.startsWith("//")
    ? stripped.toLowerCase()
    : stripped;
}

// Builds the deterministic store bucket key identifying either a workspace main directory or one linked worktree.
export function buildExecutionRootKey(
  workspaceId: string,
  worktreePath?: string | null,
): string {
  const cleanWorktree = normalizeWorktreePath(worktreePath);
  if (!cleanWorktree) {
    return `${workspaceId}::main`;
  }
  return `${workspaceId}::wt::${normalizeExecutionRootPathKey(cleanWorktree)}`;
}

// Resolves the physical execution directory for a thread, mirroring Rust's `Thread::execution_root()` monorepo rule.
export function resolveThreadExecutionPath(
  thread: Pick<Thread, "workspace" | "worktreePath">,
  workspace?: Pick<Workspace, "path"> | null,
): string {
  const worktreePath = normalizeWorktreePath(thread.worktreePath);
  if (worktreePath) {
    const normThreadWs = normalizeExecutionRootPathKey(thread.workspace);
    const normWt = normalizeExecutionRootPathKey(worktreePath);
    if (normThreadWs === normWt || normThreadWs.startsWith(`${normWt}/`)) {
      return thread.workspace;
    }
    return worktreePath;
  }
  return workspace?.path ?? thread.workspace;
}

// Constructs a minimal `ExecutionRootTarget` from workspace identity and optional worktree/execution paths.
export function createExecutionRootTarget(params: {
  workspaceId: string;
  worktreePath?: string | null;
  workspaceName?: string | null;
  workspacePath?: string | null;
  executionPath?: string | null;
  executionRootKey?: string | null;
}): ExecutionRootTarget {
  const worktreePath = normalizeWorktreePath(params.worktreePath);
  const executionPath =
    params.executionPath ?? worktreePath ?? params.workspacePath ?? null;
  const executionRootKey = params.executionRootKey?.trim()
    ? normalizeExecutionRootPathKey(params.executionRootKey)
    : executionPath
      ? normalizeExecutionRootPathKey(executionPath)
      : "";
  return {
    workspaceId: params.workspaceId,
    worktreePath,
    rootKey: buildExecutionRootKey(params.workspaceId, worktreePath),
    executionRootKey,
    workspaceName: params.workspaceName ?? null,
    workspacePath: params.workspacePath ?? null,
    executionPath,
  };
}

// Derives the single active `ExecutionRootContext` from the active thread (or active workspace main directory on Home).
export function deriveExecutionRootContext(params: {
  workspace: Workspace | null;
  thread: Thread | null;
}): ExecutionRootContext | null {
  const { workspace, thread } = params;
  if (!workspace) return null;

  const threadBelongsToWorkspace =
    thread !== null &&
    (thread.workspaceId === workspace.id ||
      normalizeExecutionRootPathKey(thread.workspace) ===
        normalizeExecutionRootPathKey(workspace.path));
  const activeThread = threadBelongsToWorkspace ? thread : null;
  const worktreePath = activeThread
    ? normalizeWorktreePath(activeThread.worktreePath)
    : null;
  const executionPath = activeThread
    ? resolveThreadExecutionPath(activeThread, workspace)
    : workspace.path;
  const isWorktree = worktreePath !== null;

  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    workspacePath: workspace.path,
    worktreePath,
    executionPath,
    rootKey: buildExecutionRootKey(workspace.id, worktreePath),
    executionRootKey: normalizeExecutionRootPathKey(executionPath),
    isWorktree,
    workspaceAvailable: workspace.available,
    available: isWorktree
      ? Boolean(activeThread?.executionRootAvailable)
      : workspace.available,
    isGitRepo: workspace.isGitRepo,
    gitBranch: isWorktree
      ? (activeThread?.worktreeBranch ?? null)
      : workspace.gitBranch,
  };
}

// Resolves the main directory `ExecutionRootContext` for the active or first registered workspace.
export function resolveWorkspaceMainExecutionRoot(
  workspaces: readonly Workspace[],
  activeWorkspaceId: string | null,
): ExecutionRootContext | null {
  const target =
    workspaces.find((ws) => ws.id === activeWorkspaceId) ??
    workspaces[0] ??
    null;
  return deriveExecutionRootContext({ workspace: target, thread: null });
}

export interface CommandTargetRootLike {
  workspaceId: string;
  worktreePath: string | null;
  rootKey: string;
  workspaceName?: string | null;
}

// Reconstructs a full ExecutionRootContext for an ad-hoc terminal command target root.
export function deriveCommandTargetExecutionRoot(
  commandTargetRoot: CommandTargetRootLike,
  workspaces: readonly Workspace[],
): ExecutionRootContext {
  const matchedWorkspace =
    workspaces.find((ws) => ws.id === commandTargetRoot.workspaceId) ?? null;
  const cleanWorktree = normalizeWorktreePath(commandTargetRoot.worktreePath);
  if (matchedWorkspace) {
    if (!cleanWorktree) {
      const derived = deriveExecutionRootContext({
        workspace: matchedWorkspace,
        thread: null,
      });
      if (derived) return derived;
    }
    const execPath = cleanWorktree ?? matchedWorkspace.path;
    return {
      workspaceId: matchedWorkspace.id,
      workspaceName: matchedWorkspace.name,
      workspacePath: matchedWorkspace.path,
      worktreePath: cleanWorktree,
      executionPath: execPath,
      rootKey: commandTargetRoot.rootKey,
      executionRootKey: normalizeExecutionRootPathKey(execPath),
      isWorktree: cleanWorktree !== null,
      workspaceAvailable: matchedWorkspace.available,
      available: cleanWorktree !== null ? true : matchedWorkspace.available,
      isGitRepo: matchedWorkspace.isGitRepo,
      gitBranch: null,
    };
  }
  return {
    workspaceId: commandTargetRoot.workspaceId,
    workspaceName:
      commandTargetRoot.workspaceName ?? commandTargetRoot.workspaceId,
    workspacePath: cleanWorktree ?? "",
    worktreePath: cleanWorktree,
    executionPath: cleanWorktree ?? "",
    rootKey: commandTargetRoot.rootKey,
    executionRootKey: cleanWorktree
      ? normalizeExecutionRootPathKey(cleanWorktree)
      : "",
    isWorktree: cleanWorktree !== null,
    workspaceAvailable: true,
    available: true,
    isGitRepo: false,
    gitBranch: null,
  };
}

// Checks whether a backend watcher event or snapshot belongs to the exact target execution root.
export function matchesExecutionRootEvent(
  root: Pick<
    ExecutionRootTarget,
    "workspaceId" | "worktreePath" | "executionRootKey"
  > | null,
  event: ExecutionRootScopedEvent,
): boolean {
  if (!root || event.workspaceId !== root.workspaceId) {
    return false;
  }

  const rootWt = normalizeWorktreePath(root.worktreePath);
  if (event.worktreePath !== undefined) {
    const eventWt = normalizeWorktreePath(event.worktreePath);
    if (rootWt === null && eventWt === null) {
      return true;
    }
    if (rootWt === null || eventWt === null) {
      return false;
    }
    return (
      normalizeExecutionRootPathKey(rootWt) ===
      normalizeExecutionRootPathKey(eventWt)
    );
  }

  const eventKey = event.executionRootKey?.trim()
    ? normalizeExecutionRootPathKey(event.executionRootKey)
    : "";
  const rootKey = root.executionRootKey.trim()
    ? normalizeExecutionRootPathKey(root.executionRootKey)
    : "";
  if (eventKey && rootKey) {
    return eventKey === rootKey;
  }
  return rootWt === null;
}

/** Optional Git working-tree status badge color classification for file tree rows. */
export type GitFileStatusKind =
  "modified" | "added" | "deleted" | "untracked" | "conflicted" | "ignored";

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

// Extracts the trailing basename across POSIX and Windows path separators, falling back to rawPath when empty.
export function extractPathBasename(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return rawPath;
  const segments = cleaned.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? rawPath;
}

// Shortens long filesystem paths from the middle so drive/root and leaf folder remain visible.
export function truncatePathMiddle(path: string, maxLength = 42): string {
  if (path.length <= maxLength || maxLength < 10) {
    return path;
  }
  const head = Math.ceil((maxLength - 1) * 0.4);
  const tail = maxLength - 1 - head;
  return `${path.slice(0, head)}…${path.slice(path.length - tail)}`;
}

// Returns whether a thread is bound to a managed worktree whose directory is currently missing on disk.
export function isThreadWorktreeMissing(thread: Thread | null): boolean {
  if (!thread) return false;
  return (
    normalizeWorktreePath(thread.worktreePath) !== null &&
    !thread.executionRootAvailable
  );
}

// Returns whether a missing-worktree thread still records a local branch eligible for explicit rebuild recovery.
export function canRebuildMissingWorktree(thread: Thread | null): boolean {
  if (!isThreadWorktreeMissing(thread)) return false;
  return Boolean(thread?.worktreeBranch?.trim());
}

type RevealInFileManagerKey =
  | "sidebar.revealInExplorer"
  | "sidebar.revealInFinder"
  | "sidebar.openInFileManager";

// Selects the OS-appropriate file-manager reveal label key.
export function resolveRevealInFileManagerKey(
  platform: HostPlatform,
): RevealInFileManagerKey {
  switch (platform) {
    case "windows":
      return "sidebar.revealInExplorer";
    case "macos":
      return "sidebar.revealInFinder";
    default:
      return "sidebar.openInFileManager";
  }
}
