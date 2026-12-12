/**
 * Workspace files, Git, Pull Requests, managed worktrees, and integrated terminal runtime commands
 * bound directly to the typed Tauri IPC bridge and re-exported through `client.ts`.
 */
import {
  type BranchPullRequestStatus,
  type CreateManagedWorktreeResult,
  type CreatePullRequestResult,
  GIT_CHANGED_EVENT,
  type GitBranchListResult,
  type GitBranchMutationResult,
  type GitCommitResult,
  type GitDiffResult,
  type GitPushBranchResult,
  type GitPushPreview,
  type GitStatusSnapshot,
  type ManagedWorktreeListResult,
  type PreparePullRequestResult,
  type PruneManagedWorktreesResult,
  type PullRequestLinkedThread,
  type RebuildThreadWorktreeResult,
  type RemoveManagedWorktreeResult,
  type TerminalSessionInfo,
  type TerminalSnapshot,
  type TerminalStreamEvent,
  type ThreadPullRequestLink,
  WORKSPACE_DIRS_CHANGED_EVENT,
  WORKTREE_CREATION_PROGRESS_EVENT,
  type Workspace,
  type WorkspaceDirectoryListing,
  type WorkspaceFilePreview,
  type WorkspaceFileSearchResponse,
  type WorkspaceGrepResponse,
  type WorkspaceReferenceValidation,
  type WorktreeCreationRecord,
  type WorktreeStartRefsResult,
} from "@pamu/contracts";
import {
  createChannel,
  invokeCommand,
  listenEvent,
  randomUUID,
} from "./bridge";
import { bindCommand } from "./transport";

// Workspaces & workspace files
export const listWorkspaces = bindCommand("listWorkspaces", () =>
  invokeCommand<Workspace[]>("agent_workspaces"),
);

export const registerWorkspace = bindCommand("registerWorkspace", (path) =>
  invokeCommand<Workspace>("agent_register_workspace", { path }),
);

export const relocateWorkspace = bindCommand(
  "relocateWorkspace",
  (workspaceId, path) =>
    invokeCommand<Workspace>("agent_relocate_workspace", { workspaceId, path }),
);

export const updateWorkspaceDefaults = bindCommand(
  "updateWorkspaceDefaults",
  (params) =>
    invokeCommand<Workspace>("agent_update_workspace_defaults", {
      workspaceId: params.workspaceId,
      defaultInstanceId: params.defaultInstanceId,
      defaultModelId: params.defaultModelId,
      defaultPermissionMode: params.defaultPermissionMode,
    }),
);

export const removeWorkspace = bindCommand(
  "removeWorkspace",
  async (workspaceId) => {
    await invokeCommand("agent_remove_workspace", { workspaceId });
  },
);

export const searchWorkspaceFiles = bindCommand(
  "searchWorkspaceFiles",
  (params) =>
    invokeCommand<WorkspaceFileSearchResponse>("agent_search_workspace_files", {
      workspaceId: params.workspaceId,
      query: params.query,
      forceRescan: params.forceRescan ?? false,
      limit: params.limit ?? null,
      worktreePath: params.worktreePath ?? null,
    }),
);

export const grepWorkspaceFiles = bindCommand("grepWorkspaceFiles", (params) =>
  invokeCommand<WorkspaceGrepResponse>("agent_grep_workspace_files", {
    workspaceId: params.workspaceId,
    request: params.request,
    worktreePath: params.worktreePath ?? null,
  }),
);

export const validateWorkspaceReferences = bindCommand(
  "validateWorkspaceReferences",
  (params) =>
    invokeCommand<WorkspaceReferenceValidation[]>(
      "agent_validate_workspace_references",
      {
        workspaceId: params.workspaceId,
        references: params.references,
        worktreePath: params.worktreePath ?? null,
      },
    ),
);

export const listWorkspaceDirectory = bindCommand(
  "listWorkspaceDirectory",
  (params) =>
    invokeCommand<WorkspaceDirectoryListing>("agent_list_workspace_directory", {
      workspaceId: params.workspaceId,
      relativeDir: params.relativeDir ?? null,
      worktreePath: params.worktreePath ?? null,
    }),
);

export const readWorkspaceFilePreview = bindCommand(
  "readWorkspaceFilePreview",
  (params) =>
    invokeCommand<WorkspaceFilePreview>("agent_read_workspace_file_preview", {
      workspaceId: params.workspaceId,
      relativePath: params.relativePath,
      worktreePath: params.worktreePath ?? null,
    }),
);

export const watchWorkspaceDirectories = bindCommand(
  "watchWorkspaceDirectories",
  async (params) => {
    await invokeCommand("agent_watch_workspace_directories", {
      workspaceId: params.workspaceId,
      relativeDirs: params.relativeDirs,
      worktreePath: params.worktreePath ?? null,
    });
  },
);

export const onWorkspaceDirectoriesChanged = bindCommand(
  "onWorkspaceDirectoriesChanged",
  (onEvent) => listenEvent(WORKSPACE_DIRS_CHANGED_EVENT, onEvent),
);

// Local Git & remote push
export const getGitStatus = bindCommand(
  "getGitStatus",
  (workspaceId, worktreePath) =>
    invokeCommand<GitStatusSnapshot>("agent_git_status", {
      workspaceId,
      worktreePath: worktreePath ?? null,
    }),
);

export const getGitDiff = bindCommand("getGitDiff", (params) =>
  invokeCommand<GitDiffResult>("agent_git_diff", {
    workspaceId: params.workspaceId,
    path: params.path,
    scope: params.scope,
    worktreePath: params.worktreePath ?? null,
  }),
);

export const stageGitFiles = bindCommand("stageGitFiles", (params) =>
  invokeCommand<GitStatusSnapshot>("agent_git_stage_files", {
    workspaceId: params.workspaceId,
    paths: params.paths,
    worktreePath: params.worktreePath ?? null,
  }),
);

export const unstageGitFiles = bindCommand("unstageGitFiles", (params) =>
  invokeCommand<GitStatusSnapshot>("agent_git_unstage_files", {
    workspaceId: params.workspaceId,
    paths: params.paths,
    worktreePath: params.worktreePath ?? null,
  }),
);

export const discardGitFiles = bindCommand("discardGitFiles", (params) =>
  invokeCommand<GitStatusSnapshot>("agent_git_discard_files", {
    workspaceId: params.workspaceId,
    paths: params.paths,
    worktreePath: params.worktreePath ?? null,
  }),
);

export const stashPushGitChanges = bindCommand(
  "stashPushGitChanges",
  (params) =>
    invokeCommand<GitStatusSnapshot>("agent_git_stash_push", {
      workspaceId: params.workspaceId,
      message: params.message ?? null,
      includeUntracked: params.includeUntracked ?? true,
      worktreePath: params.worktreePath ?? null,
    }),
);

export const stashPopGitChanges = bindCommand("stashPopGitChanges", (params) =>
  invokeCommand<GitStatusSnapshot>("agent_git_stash_pop", {
    workspaceId: params.workspaceId,
    worktreePath: params.worktreePath ?? null,
  }),
);

export const fetchGitRemote = bindCommand("fetchGitRemote", (params) =>
  invokeCommand<GitStatusSnapshot>("agent_git_fetch", {
    workspaceId: params.workspaceId,
    worktreePath: params.worktreePath ?? null,
  }),
);

export const pullGitRemote = bindCommand("pullGitRemote", (params) =>
  invokeCommand<GitStatusSnapshot>("agent_git_pull", {
    workspaceId: params.workspaceId,
    worktreePath: params.worktreePath ?? null,
  }),
);

export const commitGitChanges = bindCommand("commitGitChanges", (request) =>
  invokeCommand<GitCommitResult>("agent_git_commit", { request }),
);

export const listGitBranches = bindCommand(
  "listGitBranches",
  (workspaceId, worktreePath) =>
    invokeCommand<GitBranchListResult>("agent_git_list_branches", {
      workspaceId,
      worktreePath: worktreePath ?? null,
    }),
);

export const switchGitBranch = bindCommand("switchGitBranch", (params) =>
  invokeCommand<GitBranchMutationResult>("agent_git_switch_branch", {
    workspaceId: params.workspaceId,
    branchName: params.branchName,
    worktreePath: params.worktreePath ?? null,
  }),
);

export const createGitBranch = bindCommand("createGitBranch", (params) =>
  invokeCommand<GitBranchMutationResult>("agent_git_create_branch", {
    workspaceId: params.workspaceId,
    branchName: params.branchName,
    startPoint: params.startPoint ?? null,
    worktreePath: params.worktreePath ?? null,
  }),
);

export const watchWorkspaceGit = bindCommand(
  "watchWorkspaceGit",
  async (workspaceId, worktreePath) => {
    await invokeCommand("agent_git_watch_workspace", {
      workspaceId,
      worktreePath: worktreePath ?? null,
    });
  },
);

export const onGitChanged = bindCommand("onGitChanged", (onEvent) =>
  listenEvent(GIT_CHANGED_EVENT, onEvent),
);

export const previewGitPush = bindCommand("previewGitPush", (request) =>
  invokeCommand<GitPushPreview>("git_preview_push", { request }),
);

export const pushGitBranch = bindCommand("pushGitBranch", (request) =>
  invokeCommand<GitPushBranchResult>("git_push_branch", { request }),
);

export const cancelGitPush = bindCommand("cancelGitPush", (operationId) =>
  invokeCommand<boolean>("git_cancel_push", { operationId }),
);

// Pull requests
export const getBranchPullRequestStatus = bindCommand(
  "getBranchPullRequestStatus",
  (request) =>
    invokeCommand<BranchPullRequestStatus>("pr_get_branch_status", { request }),
);

export const preparePullRequest = bindCommand("preparePullRequest", (request) =>
  invokeCommand<PreparePullRequestResult>("pr_prepare_create", { request }),
);

export const createPullRequest = bindCommand("createPullRequest", (request) =>
  invokeCommand<CreatePullRequestResult>("pr_create", { request }),
);

export const listThreadPullRequests = bindCommand(
  "listThreadPullRequests",
  (threadId) =>
    invokeCommand<ThreadPullRequestLink[]>("pr_list_thread_links", {
      threadId,
    }),
);

export const listPullRequestLinkedThreads = bindCommand(
  "listPullRequestLinkedThreads",
  (request) =>
    invokeCommand<PullRequestLinkedThread[]>("pr_list_linked_threads", {
      request,
    }),
);

// Managed worktrees
export const listManagedWorktrees = bindCommand(
  "listManagedWorktrees",
  (workspaceId) =>
    invokeCommand<ManagedWorktreeListResult>("agent_list_managed_worktrees", {
      workspaceId,
    }),
);

export const listWorktreeStartRefs = bindCommand(
  "listWorktreeStartRefs",
  (workspaceId) =>
    invokeCommand<WorktreeStartRefsResult>("agent_list_worktree_start_refs", {
      workspaceId,
    }),
);

export const createManagedWorktree = bindCommand(
  "createManagedWorktree",
  (request) =>
    invokeCommand<CreateManagedWorktreeResult>(
      "agent_create_managed_worktree",
      { request },
    ),
);

export const cancelWorktreeCreation = bindCommand(
  "cancelWorktreeCreation",
  (operationId) =>
    invokeCommand<boolean>("agent_cancel_worktree_creation", { operationId }),
);

export const listWorktreeCreations = bindCommand(
  "listWorktreeCreations",
  (workspaceId) =>
    invokeCommand<WorktreeCreationRecord[]>("agent_list_worktree_creations", {
      workspaceId: workspaceId ?? null,
    }),
);

export const removeManagedWorktree = bindCommand(
  "removeManagedWorktree",
  (request) =>
    invokeCommand<RemoveManagedWorktreeResult>(
      "agent_remove_managed_worktree",
      { request },
    ),
);

export const pruneManagedWorktrees = bindCommand(
  "pruneManagedWorktrees",
  (workspaceId) =>
    invokeCommand<PruneManagedWorktreesResult>(
      "agent_prune_managed_worktrees",
      {
        workspaceId,
      },
    ),
);

export const rebuildThreadWorktree = bindCommand(
  "rebuildThreadWorktree",
  (threadId) =>
    invokeCommand<RebuildThreadWorktreeResult>(
      "agent_rebuild_thread_worktree",
      { threadId },
    ),
);

export const onWorktreeCreationProgress = bindCommand(
  "onWorktreeCreationProgress",
  (onEvent) => listenEvent(WORKTREE_CREATION_PROGRESS_EVENT, onEvent),
);

// Integrated terminal
export const createTerminal = bindCommand("createTerminal", (input) =>
  invokeCommand<TerminalSessionInfo>("agent_terminal_create", { input }),
);

export const listTerminals = bindCommand(
  "listTerminals",
  (workspaceId, worktreePath) =>
    invokeCommand<TerminalSessionInfo[]>("agent_terminal_list", {
      workspaceId: workspaceId ?? null,
      worktreePath: worktreePath ?? null,
    }),
);

export const attachTerminal = bindCommand(
  "attachTerminal",
  async (terminalId, onEvent) => {
    const subscriptionId = randomUUID();
    let closed = false;
    const channel = createChannel<TerminalStreamEvent>();
    channel.onmessage = (event) => {
      if (closed) return;
      onEvent(event);
    };
    let snapshot: TerminalSnapshot;
    try {
      snapshot = await invokeCommand<TerminalSnapshot>(
        "agent_terminal_attach",
        {
          terminalId,
          subscriptionId,
          events: channel,
        },
      );
    } catch (error) {
      closed = true;
      throw error;
    }
    return {
      subscriptionId,
      snapshot,
      async detach() {
        if (closed) return;
        closed = true;
        await invokeCommand("agent_terminal_detach", {
          terminalId,
          subscriptionId,
        }).catch(() => {});
      },
    };
  },
);

export const writeTerminal = bindCommand("writeTerminal", async (params) => {
  await invokeCommand("agent_terminal_write", {
    terminalId: params.terminalId,
    data: params.data,
  });
});

export const resizeTerminal = bindCommand("resizeTerminal", (params) =>
  invokeCommand<TerminalSessionInfo>("agent_terminal_resize", {
    terminalId: params.terminalId,
    cols: params.cols,
    rows: params.rows,
  }),
);

export const stopTerminal = bindCommand("stopTerminal", (terminalId) =>
  invokeCommand<TerminalSessionInfo>("agent_terminal_stop", { terminalId }),
);

export const restartTerminal = bindCommand("restartTerminal", (terminalId) =>
  invokeCommand<TerminalSessionInfo>("agent_terminal_restart", { terminalId }),
);

export const clearTerminal = bindCommand(
  "clearTerminal",
  async (terminalId) => {
    await invokeCommand("agent_terminal_clear", { terminalId });
  },
);

export const closeTerminal = bindCommand(
  "closeTerminal",
  async (terminalId) => {
    await invokeCommand("agent_terminal_close", { terminalId });
  },
);
