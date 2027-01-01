/**
 * Workspace files, Git, Pull Requests, managed worktrees, and integrated terminal runtime commands
 * bound directly to the generated `tauri-specta` IPC bindings and re-exported through `client.ts`.
 */
import {
  GIT_CHANGED_EVENT,
  type GitCloneProgressEvent,
  commands as ipcCommands,
  type TerminalSnapshot,
  type TerminalStreamEvent,
  WORKSPACE_DIRS_CHANGED_EVENT,
  WORKTREE_CREATION_PROGRESS_EVENT,
  type WorktreeProbeUpdate,
} from "@pamu/contracts";
import {
  createChannel,
  listenEvent,
  randomUUID,
  unwrapCommand,
  unwrapVoidCommand,
} from "./bridge";
import { bindCommand } from "./transport";

// Workspaces & workspace files
export const listWorkspaces = bindCommand("listWorkspaces", () =>
  unwrapCommand(() => ipcCommands.agentWorkspaces()),
);

export const reorderWorkspaces = bindCommand(
  "reorderWorkspaces",
  (workspaceIds) =>
    unwrapCommand(() => ipcCommands.agentReorderWorkspaces(workspaceIds)),
);

export const registerWorkspace = bindCommand("registerWorkspace", (path) =>
  unwrapCommand(() => ipcCommands.agentRegisterWorkspace(path)),
);

export const relocateWorkspace = bindCommand(
  "relocateWorkspace",
  (workspaceId, path) =>
    unwrapCommand(() => ipcCommands.agentRelocateWorkspace(workspaceId, path)),
);

export const updateWorkspaceDefaults = bindCommand(
  "updateWorkspaceDefaults",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentUpdateWorkspaceDefaults(
        params.workspaceId,
        params.defaultInstanceId,
        params.defaultModelId,
        params.defaultPermissionMode,
      ),
    ),
);

export const setWorkspaceAutoRunWorktreeSetup = bindCommand(
  "setWorkspaceAutoRunWorktreeSetup",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentSetWorkspaceAutoRunWorktreeSetup(
        params.workspaceId,
        params.autoRunWorktreeSetup,
      ),
    ),
);

export const previewWorkspaceRemove = bindCommand(
  "previewWorkspaceRemove",
  (workspaceId) =>
    unwrapCommand(() => ipcCommands.agentPreviewWorkspaceRemove(workspaceId)),
);

export const removeWorkspace = bindCommand("removeWorkspace", (workspaceId) =>
  unwrapVoidCommand(() => ipcCommands.agentRemoveWorkspace(workspaceId)),
);

export const listGitHubRepositories = bindCommand(
  "listGitHubRepositories",
  (request) =>
    unwrapCommand(() =>
      ipcCommands.agentListGithubRepositories(request ?? null),
    ),
);

export const searchWorkspaceFiles = bindCommand(
  "searchWorkspaceFiles",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentSearchWorkspaceFiles(
        params.workspaceId,
        params.query,
        params.forceRescan ?? false,
        params.limit ?? null,
        params.worktreePath ?? null,
      ),
    ),
);

export const grepWorkspaceFiles = bindCommand("grepWorkspaceFiles", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentGrepWorkspaceFiles(
      params.workspaceId,
      params.request,
      params.worktreePath ?? null,
    ),
  ),
);

export const validateWorkspaceReferences = bindCommand(
  "validateWorkspaceReferences",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentValidateWorkspaceReferences(
        params.workspaceId,
        params.references,
        params.worktreePath ?? null,
      ),
    ),
);

export const listWorkspaceDirectory = bindCommand(
  "listWorkspaceDirectory",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentListWorkspaceDirectory(
        params.workspaceId,
        params.relativeDir ?? null,
        params.worktreePath ?? null,
      ),
    ),
);

export const readWorkspaceFilePreview = bindCommand(
  "readWorkspaceFilePreview",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentReadWorkspaceFilePreview(
        params.workspaceId,
        params.relativePath,
        params.worktreePath ?? null,
      ),
    ),
);

export const writeWorkspaceFile = bindCommand("writeWorkspaceFile", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentWriteWorkspaceFile(
      params.workspaceId,
      params.request,
      params.worktreePath ?? null,
    ),
  ),
);

export const createWorkspaceFile = bindCommand(
  "createWorkspaceFile",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentCreateWorkspaceFile(
        params.workspaceId,
        params.relativePath,
        params.worktreePath ?? null,
      ),
    ),
);

export const createWorkspaceDirectory = bindCommand(
  "createWorkspaceDirectory",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentCreateWorkspaceDirectory(
        params.workspaceId,
        params.relativePath,
        params.worktreePath ?? null,
      ),
    ),
);

export const renameWorkspaceEntry = bindCommand(
  "renameWorkspaceEntry",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentRenameWorkspaceEntry(
        params.workspaceId,
        params.fromRelativePath,
        params.toRelativePath,
        params.worktreePath ?? null,
      ),
    ),
);

export const trashWorkspaceEntry = bindCommand(
  "trashWorkspaceEntry",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentTrashWorkspaceEntry(
        params.workspaceId,
        params.relativePath,
        params.worktreePath ?? null,
      ),
    ),
);

export const watchWorkspaceDirectories = bindCommand(
  "watchWorkspaceDirectories",
  (params) =>
    unwrapVoidCommand(() =>
      ipcCommands.agentWatchWorkspaceDirectories(
        params.workspaceId,
        params.relativeDirs,
        params.worktreePath ?? null,
      ),
    ),
);

export const onWorkspaceDirectoriesChanged = bindCommand(
  "onWorkspaceDirectoriesChanged",
  (onEvent) => listenEvent(WORKSPACE_DIRS_CHANGED_EVENT, onEvent),
);

// Local Git & remote push
export const getGitStatus = bindCommand(
  "getGitStatus",
  (workspaceId, worktreePath) =>
    unwrapCommand(() =>
      ipcCommands.agentGitStatus(workspaceId, worktreePath ?? null),
    ),
);

export const getGitDiff = bindCommand("getGitDiff", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentGitDiff(
      params.workspaceId,
      params.path,
      params.scope,
      params.worktreePath ?? null,
    ),
  ),
);

export const stageGitFiles = bindCommand("stageGitFiles", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentGitStageFiles(
      params.workspaceId,
      params.paths,
      params.worktreePath ?? null,
    ),
  ),
);

export const unstageGitFiles = bindCommand("unstageGitFiles", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentGitUnstageFiles(
      params.workspaceId,
      params.paths,
      params.worktreePath ?? null,
    ),
  ),
);

export const discardGitFiles = bindCommand("discardGitFiles", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentGitDiscardFiles(
      params.workspaceId,
      params.paths,
      params.worktreePath ?? null,
    ),
  ),
);

export const stashPushGitChanges = bindCommand(
  "stashPushGitChanges",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentGitStashPush(
        params.workspaceId,
        params.message ?? null,
        params.includeUntracked ?? true,
        params.worktreePath ?? null,
      ),
    ),
);

export const stashPopGitChanges = bindCommand("stashPopGitChanges", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentGitStashPop(
      params.workspaceId,
      params.worktreePath ?? null,
    ),
  ),
);

export const fetchGitRemote = bindCommand("fetchGitRemote", (request) =>
  unwrapCommand(() => ipcCommands.agentGitFetch(request)),
);

export const pullGitRemote = bindCommand("pullGitRemote", (request) =>
  unwrapCommand(() => ipcCommands.agentGitPull(request)),
);

export const cancelGitRemoteSync = bindCommand(
  "cancelGitRemoteSync",
  (operationId) =>
    unwrapCommand(() => ipcCommands.agentGitCancelRemoteSync(operationId)),
);

export const commitGitChanges = bindCommand("commitGitChanges", (request) =>
  unwrapCommand(() => ipcCommands.agentGitCommit(request)),
);

export const generateCommitMessage = bindCommand(
  "generateCommitMessage",
  (request) =>
    unwrapCommand(() => ipcCommands.agentGitGenerateCommitMessage(request)),
);

export const generatePullRequestDraft = bindCommand(
  "generatePullRequestDraft",
  (request) => unwrapCommand(() => ipcCommands.agentPrGenerateDraft(request)),
);

export const cancelTextGeneration = bindCommand(
  "cancelTextGeneration",
  (requestId) =>
    unwrapVoidCommand(() => ipcCommands.agentCancelTextGeneration(requestId)),
);

export const listGitBranches = bindCommand(
  "listGitBranches",
  (workspaceId, worktreePath) =>
    unwrapCommand(() =>
      ipcCommands.agentGitListBranches(workspaceId, worktreePath ?? null),
    ),
);

export const switchGitBranch = bindCommand("switchGitBranch", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentGitSwitchBranch(
      params.workspaceId,
      params.branchName,
      params.worktreePath ?? null,
    ),
  ),
);

export const createGitBranch = bindCommand("createGitBranch", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentGitCreateBranch(
      params.workspaceId,
      params.branchName,
      params.startPoint ?? null,
      params.worktreePath ?? null,
    ),
  ),
);

export const deleteGitBranch = bindCommand("deleteGitBranch", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentGitDeleteBranch(
      params.workspaceId,
      params.branchName,
      params.force ?? false,
      params.worktreePath ?? null,
    ),
  ),
);

export const getGitLog = bindCommand("getGitLog", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentGitLog(
      params.workspaceId,
      params.cursor ?? null,
      params.limit ?? null,
      params.worktreePath ?? null,
    ),
  ),
);

export const getGitCommitFiles = bindCommand("getGitCommitFiles", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentGitCommitFiles(
      params.workspaceId,
      params.commitOid,
      params.worktreePath ?? null,
    ),
  ),
);

export const getGitCommitDiff = bindCommand("getGitCommitDiff", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentGitCommitDiff(
      params.workspaceId,
      params.commitOid,
      params.path,
      params.worktreePath ?? null,
    ),
  ),
);

export const watchWorkspaceGit = bindCommand(
  "watchWorkspaceGit",
  (workspaceId, worktreePath) =>
    unwrapVoidCommand(() =>
      ipcCommands.agentGitWatchWorkspace(workspaceId, worktreePath ?? null),
    ),
);

export const onGitChanged = bindCommand("onGitChanged", (onEvent) =>
  listenEvent(GIT_CHANGED_EVENT, onEvent),
);

export const previewGitPush = bindCommand("previewGitPush", (request) =>
  unwrapCommand(() => ipcCommands.agentGitPreviewPush(request)),
);

export const pushGitBranch = bindCommand("pushGitBranch", (request) =>
  unwrapCommand(() => ipcCommands.agentGitPushBranch(request)),
);

export const cancelGitPush = bindCommand("cancelGitPush", (operationId) =>
  unwrapCommand(() => ipcCommands.agentGitCancelPush(operationId)),
);

export const cloneGitRepository = bindCommand(
  "cloneGitRepository",
  (request, options) => {
    const channel = createChannel<GitCloneProgressEvent>();
    channel.onmessage = (event) => {
      options?.onProgress?.(event);
    };
    return unwrapCommand(() =>
      ipcCommands.agentGitCloneRepository(request, channel),
    );
  },
);

export const cancelGitClone = bindCommand("cancelGitClone", (operationId) =>
  unwrapCommand(() => ipcCommands.agentGitCancelClone(operationId)),
);

// Pull requests
export const getBranchPullRequestStatus = bindCommand(
  "getBranchPullRequestStatus",
  (request) => unwrapCommand(() => ipcCommands.agentPrGetBranchStatus(request)),
);

export const preparePullRequest = bindCommand("preparePullRequest", (request) =>
  unwrapCommand(() => ipcCommands.agentPrPrepareCreate(request)),
);

export const createPullRequest = bindCommand("createPullRequest", (request) =>
  unwrapCommand(() => ipcCommands.agentPrCreate(request)),
);

export const listThreadPullRequests = bindCommand(
  "listThreadPullRequests",
  (threadId) =>
    unwrapCommand(() => ipcCommands.agentPrListThreadLinks(threadId)),
);

export const listPullRequestLinkedThreads = bindCommand(
  "listPullRequestLinkedThreads",
  (request) =>
    unwrapCommand(() => ipcCommands.agentPrListLinkedThreads(request)),
);

export const listPullRequestReviewThreads = bindCommand(
  "listPullRequestReviewThreads",
  (request) =>
    unwrapCommand(() => ipcCommands.agentPrListReviewThreads(request)),
);

export const getPullRequestCheckLog = bindCommand(
  "getPullRequestCheckLog",
  (request) => unwrapCommand(() => ipcCommands.agentPrGetCheckLog(request)),
);

// Managed worktrees
export const listManagedWorktrees = bindCommand(
  "listManagedWorktrees",
  (workspaceId, options) => {
    const channel = createChannel<WorktreeProbeUpdate>();
    channel.onmessage = (update) => {
      options?.onProbeUpdate?.(update);
    };
    return unwrapCommand(() =>
      ipcCommands.agentListManagedWorktrees(
        workspaceId,
        options?.requestSeq ?? 0,
        channel,
      ),
    );
  },
);

export const listWorktreeStartRefs = bindCommand(
  "listWorktreeStartRefs",
  (workspaceId) =>
    unwrapCommand(() => ipcCommands.agentListWorktreeStartRefs(workspaceId)),
);

export const cancelWorktreeCreation = bindCommand(
  "cancelWorktreeCreation",
  (operationId) =>
    unwrapCommand(() => ipcCommands.agentCancelWorktreeCreation(operationId)),
);

export const listWorktreeCreations = bindCommand(
  "listWorktreeCreations",
  (workspaceId) =>
    unwrapCommand(() =>
      ipcCommands.agentListWorktreeCreations(workspaceId ?? null),
    ),
);

export const removeManagedWorktree = bindCommand(
  "removeManagedWorktree",
  (request) =>
    unwrapCommand(() => ipcCommands.agentRemoveManagedWorktree(request)),
);

export const pruneManagedWorktrees = bindCommand(
  "pruneManagedWorktrees",
  (workspaceId) =>
    unwrapCommand(() => ipcCommands.agentPruneManagedWorktrees(workspaceId)),
);

export const mergeBackManagedWorktree = bindCommand(
  "mergeBackManagedWorktree",
  (request) =>
    unwrapCommand(() => ipcCommands.agentMergeBackManagedWorktree(request)),
);

export const bulkCleanupManagedWorktrees = bindCommand(
  "bulkCleanupManagedWorktrees",
  (request) =>
    unwrapCommand(() => ipcCommands.agentBulkCleanupManagedWorktrees(request)),
);

export const rebuildThreadWorktree = bindCommand(
  "rebuildThreadWorktree",
  (threadId) =>
    unwrapCommand(() => ipcCommands.agentRebuildThreadWorktree(threadId)),
);

export const startWorktreeSetup = bindCommand("startWorktreeSetup", (request) =>
  unwrapCommand(() => ipcCommands.agentStartWorktreeSetup(request)),
);

export const waitWorktreeSetup = bindCommand(
  "waitWorktreeSetup",
  (terminalId) =>
    unwrapCommand(() => ipcCommands.agentWaitWorktreeSetup(terminalId)),
);

export const onWorktreeCreationProgress = bindCommand(
  "onWorktreeCreationProgress",
  (onEvent) => listenEvent(WORKTREE_CREATION_PROGRESS_EVENT, onEvent),
);

// Integrated terminal
export const createTerminal = bindCommand("createTerminal", (input) =>
  unwrapCommand(() => ipcCommands.agentTerminalCreate(input)),
);

export const createSetupTerminal = bindCommand("createSetupTerminal", (input) =>
  unwrapCommand(() => ipcCommands.agentTerminalCreateSetup(input)),
);

export const listTerminals = bindCommand(
  "listTerminals",
  (workspaceId, worktreePath) =>
    unwrapCommand(() =>
      ipcCommands.agentTerminalList(workspaceId ?? null, worktreePath ?? null),
    ),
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
      snapshot = await unwrapCommand(() =>
        ipcCommands.agentTerminalAttach(terminalId, subscriptionId, channel),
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
        await unwrapVoidCommand(() =>
          ipcCommands.agentTerminalDetach(subscriptionId),
        ).catch(() => {});
      },
    };
  },
);

export const writeTerminal = bindCommand("writeTerminal", (params) =>
  unwrapVoidCommand(() =>
    ipcCommands.agentTerminalWrite(params.terminalId, params.data),
  ),
);

export const resizeTerminal = bindCommand("resizeTerminal", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentTerminalResize(
      params.terminalId,
      params.cols,
      params.rows,
    ),
  ),
);

export const stopTerminal = bindCommand("stopTerminal", (terminalId) =>
  unwrapCommand(() => ipcCommands.agentTerminalStop(terminalId)),
);

export const restartTerminal = bindCommand("restartTerminal", (terminalId) =>
  unwrapCommand(() => ipcCommands.agentTerminalRestart(terminalId)),
);

export const clearTerminal = bindCommand("clearTerminal", (terminalId) =>
  unwrapVoidCommand(() => ipcCommands.agentTerminalClear(terminalId)),
);

export const closeTerminal = bindCommand("closeTerminal", (terminalId) =>
  unwrapVoidCommand(() => ipcCommands.agentTerminalClose(terminalId)),
);
