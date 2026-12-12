/**
 * Shared types, initial state snapshot, and selection helpers for `workspaceGitStore`.
 */
import type {
  GitChangedEvent,
  GitChangeEntry,
  GitDiffResult,
  GitDiffScope,
  GitStatusSnapshot,
} from "@pamu/contracts";
import type { ExecutionRootTarget } from "@/lib/executionRoot";

export type GitDiffViewStyle = "unified" | "split";

export interface WorkspaceGitTransport {
  getGitStatus: (
    workspaceId: string,
    worktreePath?: string | null,
  ) => Promise<GitStatusSnapshot>;
  getGitDiff: (params: {
    workspaceId: string;
    path: string;
    scope: GitDiffScope;
    worktreePath?: string | null;
  }) => Promise<GitDiffResult>;
  stageGitFiles: (params: {
    workspaceId: string;
    paths: string[];
    worktreePath?: string | null;
  }) => Promise<GitStatusSnapshot>;
  unstageGitFiles: (params: {
    workspaceId: string;
    paths: string[];
    worktreePath?: string | null;
  }) => Promise<GitStatusSnapshot>;
  discardGitFiles?: (params: {
    workspaceId: string;
    paths: string[];
    worktreePath?: string | null;
  }) => Promise<GitStatusSnapshot>;
  stashPushGitChanges?: (params: {
    workspaceId: string;
    message?: string | null;
    includeUntracked?: boolean;
    worktreePath?: string | null;
  }) => Promise<GitStatusSnapshot>;
  stashPopGitChanges?: (params: {
    workspaceId: string;
    worktreePath?: string | null;
  }) => Promise<GitStatusSnapshot>;
  fetchGitRemote?: (params: {
    workspaceId: string;
    worktreePath?: string | null;
  }) => Promise<GitStatusSnapshot>;
  pullGitRemote?: (params: {
    workspaceId: string;
    worktreePath?: string | null;
  }) => Promise<GitStatusSnapshot>;
}

export interface WorkspaceGitDataState {
  workspaceId: string | null;
  worktreePath: string | null;
  rootKey: string | null;
  executionRootKey: string | null;
  status: GitStatusSnapshot | null;
  loading: boolean;
  refreshing: boolean;
  mutating: boolean;
  error: string | null;
  mutationError: string | null;
  revision: number;
  activeSource: GitDiffScope;
  selectedPath: string | null;
  selectedScope: GitDiffScope;
  diffStyle: GitDiffViewStyle;
  wrapLines: boolean;
  diffLoading: boolean;
  diffError: string | null;
  activeDiff: GitDiffResult | null;
  diffCache: Record<string, GitDiffResult>;
  diffCacheOrder: string[];
}

export interface WorkspaceGitStoreState extends WorkspaceGitDataState {
  bindExecutionRoot: (
    executionRoot: Pick<
      ExecutionRootTarget,
      "workspaceId" | "worktreePath" | "rootKey" | "executionRootKey"
    > | null,
  ) => Promise<void>;
  refreshStatus: (options?: {
    silent?: boolean;
    invalidateDiffs?: boolean;
  }) => Promise<GitStatusSnapshot | null>;
  handleGitChangedEvent: (event: GitChangedEvent) => Promise<void>;
  setActiveSource: (source: GitDiffScope) => Promise<void>;
  selectChange: (path: string | null, scope?: GitDiffScope) => Promise<void>;
  stageFiles: (paths: string[]) => Promise<boolean>;
  unstageFiles: (paths: string[]) => Promise<boolean>;
  discardFiles: (paths: string[]) => Promise<boolean>;
  stashPush: (options?: {
    message?: string | null;
    includeUntracked?: boolean;
  }) => Promise<boolean>;
  stashPop: () => Promise<boolean>;
  fetchRemote: () => Promise<boolean>;
  pullRemote: () => Promise<boolean>;
  stageAll: () => Promise<boolean>;
  unstageAll: () => Promise<boolean>;
  setDiffStyle: (style: GitDiffViewStyle) => void;
  toggleWrapLines: () => void;
  isWriteLeaseBusy: () => boolean;
  markWriteLeaseBlocked: (blocked: boolean) => void;
  dismissMutationError: () => void;
  applyExternalSnapshot: (snapshot: GitStatusSnapshot) => Promise<void>;
  reset: () => void;
}

export const DEFAULT_WRITE_LEASE_BLOCKED_MESSAGE =
  "An active Agent turn is currently writing to this workspace.";

export const INITIAL_WORKSPACE_GIT_STATE: WorkspaceGitDataState = {
  workspaceId: null,
  worktreePath: null,
  rootKey: null,
  executionRootKey: null,
  status: null,
  loading: false,
  refreshing: false,
  mutating: false,
  error: null,
  mutationError: null,
  revision: 0,
  activeSource: "unstaged",
  selectedPath: null,
  selectedScope: "unstaged",
  diffStyle: "unified",
  wrapLines: false,
  diffLoading: false,
  diffError: null,
  activeDiff: null,
  diffCache: {},
  diffCacheOrder: [],
};

// Resolves the list of change entries for a given source scope inside a snapshot.
export function entriesForScope(
  snapshot: GitStatusSnapshot | null,
  scope: GitDiffScope,
): GitChangeEntry[] {
  if (!snapshot?.summary.available) return [];
  return scope === "staged" ? snapshot.staged : snapshot.unstaged;
}

// Reconciles the selected file path against a fresh list of entries in the active scope.
export function reconcileSelection(
  entries: readonly GitChangeEntry[],
  currentPath: string | null,
): string | null {
  if (entries.length === 0) return null;
  if (currentPath && entries.some((entry) => entry.path === currentPath)) {
    return currentPath;
  }
  return entries[0]?.path ?? null;
}
