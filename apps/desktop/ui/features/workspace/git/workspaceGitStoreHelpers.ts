/**
 * Shared types, initial state snapshot, and selection helpers for `workspaceGitStore`.
 */
import type {
  GitChangedEvent,
  GitChangeEntry,
  GitDiffResult,
  GitDiffScope,
  GitPullStrategy,
  GitRemoteSyncResult,
  GitStatusSnapshot,
} from "@pamu/contracts";
import i18n from "@/i18n";
import type { ExecutionRootTarget } from "@/lib/executionRoot";

export type GitDiffViewStyle = "unified" | "split";
export type GitRemoteSyncOperationKind = "fetch" | "pull";

export interface WorkspaceGitDataState {
  workspaceId: string | null;
  worktreePath: string | null;
  rootKey: string | null;
  executionRootKey: string | null;
  status: GitStatusSnapshot | null;
  loading: boolean;
  refreshing: boolean;
  mutating: boolean;
  remoteSyncing: GitRemoteSyncOperationKind | null;
  cancellingRemoteSync: boolean;
  activeRemoteSyncOperationId: string | null;
  remoteSyncDiverged: boolean;
  error: string | null;
  mutationError: string | null;
  revision: number;
  activeSource: GitDiffScope;
  selectedPath: string | null;
  selectedScope: GitDiffScope;
  diffStyle: GitDiffViewStyle;
  wrapLines: boolean;
  wrapLinesOverride: boolean | null;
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
  fetchRemote: () => Promise<GitRemoteSyncResult | null>;
  pullRemote: (
    strategy?: GitPullStrategy,
  ) => Promise<GitRemoteSyncResult | null>;
  cancelRemoteSync: () => Promise<boolean>;
  dismissRemoteSyncDiverged: () => void;
  stageAll: () => Promise<boolean>;
  unstageAll: () => Promise<boolean>;
  setDiffStyle: (style: GitDiffViewStyle) => void;
  toggleWrapLines: () => void;
  dismissMutationError: () => void;
  applyExternalSnapshot: (snapshot: GitStatusSnapshot) => Promise<void>;
  reset: () => void;
}

export const INITIAL_WORKSPACE_GIT_STATE: WorkspaceGitDataState = {
  workspaceId: null,
  worktreePath: null,
  rootKey: null,
  executionRootKey: null,
  status: null,
  loading: false,
  refreshing: false,
  mutating: false,
  remoteSyncing: null,
  cancellingRemoteSync: false,
  activeRemoteSyncOperationId: null,
  remoteSyncDiverged: false,
  error: null,
  mutationError: null,
  revision: 0,
  activeSource: "unstaged",
  selectedPath: null,
  selectedScope: "unstaged",
  diffStyle: "unified",
  wrapLines: false,
  wrapLinesOverride: null,
  diffLoading: false,
  diffError: null,
  activeDiff: null,
  diffCache: {},
  diffCacheOrder: [],
};

// Resolves the list of working-tree change entries for a given source scope inside a snapshot.
export function entriesForScope(
  snapshot: GitStatusSnapshot | null,
  scope: GitDiffScope,
): GitChangeEntry[] {
  if (!snapshot?.summary.available) return [];
  if (scope === "staged") return snapshot.staged;
  if (scope === "unstaged") return snapshot.unstaged;
  return [];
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

// Formats a structured remote fetch/pull failure into a localized error banner string.
export function resolveRemoteSyncErrorMessage(
  kind: GitRemoteSyncOperationKind,
  result: GitRemoteSyncResult,
): string {
  const detail = result.message?.trim() || result.outputExcerpt?.trim() || null;
  const action = kind === "fetch" ? "Fetch" : "Pull";
  switch (result.status) {
    case "diverged":
      return String(i18n.t("git.remoteSyncDivergedError"));
    case "conflict":
      return String(i18n.t("git.remoteSyncConflictError"));
    case "timeout":
      return String(i18n.t("git.remoteSyncTimeoutError", { action }));
    default:
      return detail || String(i18n.t("git.remoteSyncFailedError", { action }));
  }
}
