/**
 * Canonical frontend `ExecutionRoot` context derivation, deterministic bucket-key construction,
 * physical path normalization, and backend watcher event matching shared across Files, Editor,
 * Local Git, Write Lease, Terminal, Workspace Path actions, and Composer `@` references.
 */

import type { Thread, Workspace } from "@pamu/contracts";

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

// Normalizes an optional worktree path into a trimmed non-empty string or `null`.
export function normalizeWorktreePath(
  worktreePath?: string | null,
): string | null {
  const trimmed = worktreePath?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

// Normalizes a physical path or backend `executionRootKey` into a cross-platform comparable key.
export function normalizeExecutionRootPathKey(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed) return "";
  if (trimmed === "/") return "/";
  if (/^[A-Za-z]:\/?$/.test(trimmed)) {
    return `${trimmed.slice(0, 1).toLowerCase()}:/`;
  }
  const stripped = trimmed.replace(/\/+$/, "");
  return /^[A-Za-z]:/.test(stripped) ? stripped.toLowerCase() : stripped;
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
