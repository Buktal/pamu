/**
 * Git command shard of the Tauri desktop adapter Runtime side.
 * Maps local Git status, diff, staging, commit, branch, and repository watch onto their `agent_git_*`
 * Rust IPC commands and host event through the injectable `TauriBridge`.
 */
import {
  GIT_CHANGED_EVENT,
  type GitBranchListResult,
  type GitBranchMutationResult,
  type GitCommitResult,
  type GitDiffResult,
  type GitPushBranchResult,
  type GitPushPreview,
  type GitStatusSnapshot,
} from "@pamu/contracts";
import { isGitChangedEvent } from "../../eventGuards";
import type { AgentTransport } from "../../transport";
import {
  createBridgeInvoker,
  listenGuarded,
  type TauriBridge,
} from "../bridge";

/** Local Git status, diff, staging, commit, branch, watch, and controlled remote push commands. */
export type GitCommands = Pick<
  AgentTransport,
  | "getGitStatus"
  | "getGitDiff"
  | "stageGitFiles"
  | "unstageGitFiles"
  | "commitGitChanges"
  | "listGitBranches"
  | "switchGitBranch"
  | "createGitBranch"
  | "watchWorkspaceGit"
  | "onGitChanged"
  | "previewGitPush"
  | "pushGitBranch"
  | "cancelGitPush"
>;

// Creates the Git command shard bound to `bridge`.
export function createGitCommands(bridge: TauriBridge): GitCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Fetches an aggregated local Git status snapshot (summary, unstaged, staged) for one execution root.
    getGitStatus: (workspaceId, worktreePath) =>
      invoke<GitStatusSnapshot>("agent_git_status", {
        workspaceId,
        worktreePath: worktreePath ?? null,
      }),
    // Fetches a bounded 8 MiB single-file unified diff for one execution-root path and scope.
    getGitDiff: (params) =>
      invoke<GitDiffResult>("agent_git_diff", {
        workspaceId: params.workspaceId,
        path: params.path,
        scope: params.scope,
        worktreePath: params.worktreePath ?? null,
      }),
    // Stages one or more execution-root files and returns the refreshed Git status snapshot.
    stageGitFiles: (params) =>
      invoke<GitStatusSnapshot>("agent_git_stage_files", {
        workspaceId: params.workspaceId,
        paths: params.paths,
        worktreePath: params.worktreePath ?? null,
      }),
    // Unstages one or more execution-root files and returns the refreshed Git status snapshot.
    unstageGitFiles: (params) =>
      invoke<GitStatusSnapshot>("agent_git_unstage_files", {
        workspaceId: params.workspaceId,
        paths: params.paths,
        worktreePath: params.worktreePath ?? null,
      }),
    // Creates a local Git commit honoring staged-only vs include-unstaged scope and optional file subset.
    commitGitChanges: (request) =>
      invoke<GitCommitResult>("agent_git_commit", { request }),
    // Lists local Git branches for an execution root sorted current-first then by committer timestamp.
    listGitBranches: (workspaceId, worktreePath) =>
      invoke<GitBranchListResult>("agent_git_list_branches", {
        workspaceId,
        worktreePath: worktreePath ?? null,
      }),
    // Switches HEAD to an existing local branch and returns structured overwrite/conflict diagnostics on failure.
    switchGitBranch: (params) =>
      invoke<GitBranchMutationResult>("agent_git_switch_branch", {
        workspaceId: params.workspaceId,
        branchName: params.branchName,
        worktreePath: params.worktreePath ?? null,
      }),
    // Creates a new local branch (optionally from startPoint) and switches HEAD to it.
    createGitBranch: (params) =>
      invoke<GitBranchMutationResult>("agent_git_create_branch", {
        workspaceId: params.workspaceId,
        branchName: params.branchName,
        startPoint: params.startPoint ?? null,
        worktreePath: params.worktreePath ?? null,
      }),
    // Switches the active backend `.git` metadata watcher to the specified execution root (or stops when null).
    watchWorkspaceGit: async (workspaceId, worktreePath) => {
      await invoke("agent_git_watch_workspace", {
        workspaceId,
        worktreePath: worktreePath ?? null,
      });
    },
    // Subscribes to debounced local/external Git metadata change notifications emitted by the runtime host.
    onGitChanged: (onEvent) =>
      listenGuarded(bridge, GIT_CHANGED_EVENT, isGitChangedEvent, onEvent),
    // Previews target remote, branch mapping, default-branch warning, and pending commits before pushing.
    previewGitPush: (request) =>
      invoke<GitPushPreview>("git_preview_push", { request }),
    // Executes a controlled non-force Git branch push reusing user-native Git/SSH credentials.
    pushGitBranch: (request) =>
      invoke<GitPushBranchResult>("git_push_branch", { request }),
    // Cancels an in-flight controlled Git branch push and reclaims its subprocess tree.
    cancelGitPush: (operationId) =>
      invoke<boolean>("git_cancel_push", { operationId }),
  };
}
