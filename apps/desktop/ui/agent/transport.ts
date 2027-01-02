/**
 * Desktop transport seams separating `agent/` entry modules from the concrete Tauri IPC adapter.
 * `AgentTransport` and `ShellTransport` type the Runtime and desktop host command families purely
 * from `@pamu/contracts`; `DesktopTransport` is their union satisfied by the single production
 * adapter. The module also owns the per-test override slot read by `bindCommand`.
 */
import type {
  ArchivedThreadsPage,
  ArchivedThreadsQuery,
  BatchArchiveThreadsResult,
  BatchDeleteThreadsResult,
  BatchThreadDeletePreview,
  BatchUpdateThreadTagsResult,
  BranchPullRequestStatus,
  BranchPullRequestStatusRequest,
  BulkCleanupManagedWorktreesRequest,
  BulkCleanupManagedWorktreesResult,
  CheckoutPullRequestWorktreeRequest,
  CheckoutPullRequestWorktreeResult,
  CheckpointDiffRequest,
  CheckpointDiffResult,
  CheckpointRestorePreview,
  CommitProviderSwitchRequest,
  CommitProviderSwitchResult,
  CompactThreadRequest,
  CompactThreadResult,
  CreatePullRequestRequest,
  CreatePullRequestResult,
  CreateScheduledTaskInput,
  CreateSetupTerminalInput,
  CreateTerminalInput,
  CreateThreadInput,
  CreateThreadResult,
  DeleteThreadOptions,
  DeleteThreadResult,
  EnqueueThreadFollowupInput,
  FollowupReorderDirection,
  ForkThreadRequest,
  ForkThreadResult,
  GenerateCommitMessageRequest,
  GeneratedCommitMessage,
  GeneratedPullRequestDraft,
  GeneratePullRequestDraftRequest,
  GetWorkspaceExtensionsRequest,
  GitBranchDiffFilesResult,
  GitBranchListResult,
  GitBranchMutationResult,
  GitChangedEvent,
  GitCommitDiffResult,
  GitCommitFilesResult,
  GitCommitRequest,
  GitCommitResult,
  GitDiffResult,
  GitDiffScope,
  GitLogPage,
  GitPushBranchRequest,
  GitPushBranchResult,
  GitPushPreview,
  GitPushPreviewRequest,
  GitRemoteFetchRequest,
  GitRemotePullRequest,
  GitRemoteSyncResult,
  GitStatusSnapshot,
  HistoryPageDirection,
  ImportLocalSkillRequest,
  ImportLocalSkillResult,
  ImportNativeSessionsRequest,
  ImportNativeSessionsResult,
  InstallRemoteSkillRequest,
  InteractionReply,
  ListNativeSessionsRequest,
  ListNativeSessionsResult,
  ManagedWorktreeListResult,
  McpProbeResult,
  MergeBackManagedWorktreeRequest,
  MergeBackManagedWorktreeResult,
  PermissionMode,
  PreparePullRequestRequest,
  PreparePullRequestResult,
  PreviewCheckpointRestoreRequest,
  PricingSyncStatus,
  ProbeExternalMcpRequest,
  ProviderCatalogSnapshot,
  ProviderDescription,
  ProviderStatus,
  ProviderSwitchPreview,
  ProviderSwitchPreviewRequest,
  PruneManagedWorktreesResult,
  PullRequestCheckLogRequest,
  PullRequestCheckLogResult,
  PullRequestLinkedThread,
  PullRequestLinkedThreadsRequest,
  PullRequestReviewThreadsRequest,
  PullRequestReviewThreadsResult,
  RebuildThreadWorktreeResult,
  RegenerateTurnInput,
  RegenerateTurnResult,
  RemoveManagedWorktreeRequest,
  RemoveManagedWorktreeResult,
  RestoreCheckpointRequest,
  RestoreCheckpointResult,
  RewindThreadRequest,
  RewindThreadResult,
  RuntimeQuotaUpdatedEvent,
  RuntimeStatusSnapshot,
  ScheduledTask,
  ScheduledTaskRun,
  ScheduledTasksChangedEvent,
  SearchRemoteSkillsRequest,
  SearchRemoteSkillsResult,
  SetWorkspaceExtensionOverrideRequest,
  StageAttachmentInput,
  StagedAttachment,
  StartWorktreeSetupRequest,
  SteerTurnInput,
  SteerTurnResult,
  StreamMessage,
  SyncSkillRequest,
  TerminalSessionInfo,
  TerminalSnapshot,
  TerminalStreamEvent,
  Thread,
  ThreadContextHandoffRecord,
  ThreadDeletePreview,
  ThreadDraftRecord,
  ThreadExecutionSettingsPatch,
  ThreadExportFormat,
  ThreadExportResult,
  ThreadFollowupQueueState,
  ThreadHistoryPage,
  ThreadPullRequestLink,
  ThreadSearchQuery,
  ThreadSearchResponse,
  ThreadSnapshot,
  ThreadTraceSnapshot,
  ThreadUsageSummary,
  TurnInput,
  TurnItemDetail,
  UninstallSkillRequest,
  UninstallSkillResult,
  UpdateScheduledTaskInput,
  UpdateThreadFollowupInput,
  UpsertThreadDraftInput,
  UsageDashboardQuery,
  UsageDashboardSnapshot,
  UsageResetResult,
  Workspace,
  WorkspaceDirectoriesChangedEvent,
  WorkspaceDirectoryListing,
  WorkspaceEntryMutationResult,
  WorkspaceExtensionOverride,
  WorkspaceExtensionsSnapshot,
  WorkspaceFilePreview,
  WorkspaceFileSearchResponse,
  WorkspaceFileWriteRequest,
  WorkspaceGrepRequest,
  WorkspaceGrepResponse,
  WorkspaceReference,
  WorkspaceReferenceValidation,
  WorkspaceRemovePreview,
  WorktreeCreationProgressEvent,
  WorktreeCreationRecord,
  WorktreeProbeUpdate,
  WorktreeSetupStartResult,
  WorktreeSetupWaitResult,
  WorktreeStartRefsResult,
} from "@pamu/contracts";
import type {
  ShellTransport,
  UnfocusedAttentionNotification,
  UnlistenFn,
  WindowDragDropEvent,
} from "./shellTransport";

export type {
  ShellTransport,
  UnfocusedAttentionNotification,
  UnlistenFn,
  WindowDragDropEvent,
};

export interface ThreadSubscriptionHandle {
  subscriptionId: string;
  unsubscribe: () => Promise<void>;
}

export interface TerminalAttachmentHandle {
  subscriptionId: string;
  snapshot: TerminalSnapshot;
  detach: () => Promise<void>;
}

/** Transport seam satisfied by the Tauri IPC adapter and scoped per-test transport stubs. */
export interface AgentTransport {
  listProviders(): Promise<ProviderDescription[]>;
  probeProviderInstance(
    instanceId: string,
    options?: { refreshQuota?: boolean },
  ): Promise<ProviderStatus>;
  listProviderCatalog(params: {
    instanceId: string;
    workspacePath?: string | null;
    forceRefresh?: boolean;
  }): Promise<ProviderCatalogSnapshot>;
  listWorkspaces(): Promise<Workspace[]>;
  reorderWorkspaces(workspaceIds: string[]): Promise<Workspace[]>;
  registerWorkspace(path: string): Promise<Workspace>;
  relocateWorkspace(workspaceId: string, path: string): Promise<Workspace>;
  updateWorkspaceDefaults(params: {
    workspaceId: string;
    defaultInstanceId: string | null;
    defaultModelId: string | null;
    defaultPermissionMode: PermissionMode | null;
  }): Promise<Workspace>;
  setWorkspaceAutoRunWorktreeSetup(params: {
    workspaceId: string;
    autoRunWorktreeSetup: boolean;
  }): Promise<Workspace>;
  previewWorkspaceRemove(workspaceId: string): Promise<WorkspaceRemovePreview>;
  removeWorkspace(workspaceId: string): Promise<void>;
  searchWorkspaceFiles(params: {
    workspaceId: string;
    query: string;
    forceRescan?: boolean;
    limit?: number;
    worktreePath?: string | null;
  }): Promise<WorkspaceFileSearchResponse>;
  grepWorkspaceFiles(params: {
    workspaceId: string;
    request: WorkspaceGrepRequest;
    worktreePath?: string | null;
  }): Promise<WorkspaceGrepResponse>;
  validateWorkspaceReferences(params: {
    workspaceId: string;
    references: WorkspaceReference[];
    worktreePath?: string | null;
  }): Promise<WorkspaceReferenceValidation[]>;
  listWorkspaceDirectory(params: {
    workspaceId: string;
    relativeDir?: string | null;
    worktreePath?: string | null;
  }): Promise<WorkspaceDirectoryListing>;
  readWorkspaceFilePreview(params: {
    workspaceId: string;
    relativePath: string;
    worktreePath?: string | null;
  }): Promise<WorkspaceFilePreview>;
  writeWorkspaceFile(params: {
    workspaceId: string;
    request: WorkspaceFileWriteRequest;
    worktreePath?: string | null;
  }): Promise<WorkspaceFilePreview>;
  createWorkspaceFile(params: {
    workspaceId: string;
    relativePath: string;
    worktreePath?: string | null;
  }): Promise<WorkspaceEntryMutationResult>;
  createWorkspaceDirectory(params: {
    workspaceId: string;
    relativePath: string;
    worktreePath?: string | null;
  }): Promise<WorkspaceEntryMutationResult>;
  renameWorkspaceEntry(params: {
    workspaceId: string;
    fromRelativePath: string;
    toRelativePath: string;
    worktreePath?: string | null;
  }): Promise<WorkspaceEntryMutationResult>;
  trashWorkspaceEntry(params: {
    workspaceId: string;
    relativePath: string;
    worktreePath?: string | null;
  }): Promise<WorkspaceEntryMutationResult>;
  deleteWorkspaceEntryPermanently(params: {
    workspaceId: string;
    relativePath: string;
    worktreePath?: string | null;
  }): Promise<WorkspaceEntryMutationResult>;
  watchWorkspaceDirectories(params: {
    workspaceId: string | null;
    relativeDirs: string[];
    worktreePath?: string | null;
  }): Promise<void>;
  onWorkspaceDirectoriesChanged(
    onEvent: (event: WorkspaceDirectoriesChangedEvent) => void,
  ): Promise<UnlistenFn>;
  listThreads(): Promise<Thread[]>;
  listSideChats(parentThreadId: string): Promise<Thread[]>;
  searchThreads(query: ThreadSearchQuery): Promise<ThreadSearchResponse>;
  createThread(input: CreateThreadInput): Promise<CreateThreadResult>;
  getThreadDraft(threadId: string): Promise<ThreadDraftRecord | null>;
  upsertThreadDraft(input: UpsertThreadDraftInput): Promise<ThreadDraftRecord>;
  deleteThreadDraft(threadId: string): Promise<boolean>;
  enqueueThreadFollowup(params: {
    threadId: string;
    input: EnqueueThreadFollowupInput;
  }): Promise<ThreadFollowupQueueState>;
  updateThreadFollowup(params: {
    threadId: string;
    itemId: string;
    input: UpdateThreadFollowupInput;
  }): Promise<ThreadFollowupQueueState>;
  removeThreadFollowup(params: {
    threadId: string;
    itemId: string;
  }): Promise<ThreadFollowupQueueState>;
  reorderThreadFollowup(params: {
    threadId: string;
    itemId: string;
    direction: FollowupReorderDirection;
  }): Promise<ThreadFollowupQueueState>;
  promoteThreadFollowup(params: {
    threadId: string;
    itemId: string;
  }): Promise<ThreadFollowupQueueState>;
  resumeThreadFollowups(threadId: string): Promise<ThreadFollowupQueueState>;
  setThreadFollowupEditing(params: {
    threadId: string;
    editing: boolean;
  }): Promise<ThreadFollowupQueueState>;
  renameThread(params: { threadId: string; title: string }): Promise<Thread>;
  setThreadPinned(params: {
    threadId: string;
    pinned: boolean;
  }): Promise<Thread>;
  setThreadTags(params: { threadId: string; tags: string[] }): Promise<Thread>;
  batchUpdateThreadTags(params: {
    threadIds: string[];
    addTags: string[];
    removeTags: string[];
  }): Promise<BatchUpdateThreadTagsResult>;
  setThreadExecutionSettings(
    params: { threadId: string } & ThreadExecutionSettingsPatch,
  ): Promise<Thread>;
  archiveThread(threadId: string): Promise<Thread>;
  batchArchiveThreads(threadIds: string[]): Promise<BatchArchiveThreadsResult>;
  restoreThread(threadId: string): Promise<Thread>;
  listArchivedThreads(
    query: ArchivedThreadsQuery,
  ): Promise<ArchivedThreadsPage>;
  listArchivedThreadIds(query: ArchivedThreadsQuery): Promise<string[]>;
  listScheduledTasks(workspaceId: string | null): Promise<ScheduledTask[]>;
  createScheduledTask(input: CreateScheduledTaskInput): Promise<ScheduledTask>;
  updateScheduledTask(input: UpdateScheduledTaskInput): Promise<ScheduledTask>;
  setScheduledTaskEnabled(params: {
    taskId: string;
    enabled: boolean;
  }): Promise<ScheduledTask>;
  deleteScheduledTask(taskId: string): Promise<boolean>;
  runScheduledTaskNow(taskId: string): Promise<string>;
  listScheduledTaskRuns(taskId: string): Promise<ScheduledTaskRun[]>;
  onScheduledTasksChanged(
    onEvent: (event: ScheduledTasksChangedEvent) => void,
  ): Promise<UnlistenFn>;
  previewBatchThreadDelete(
    threadIds: string[],
  ): Promise<BatchThreadDeletePreview>;
  deleteArchivedThreads(threadIds: string[]): Promise<BatchDeleteThreadsResult>;
  deleteThreads(threadIds: string[]): Promise<BatchDeleteThreadsResult>;
  previewThreadDelete(threadId: string): Promise<ThreadDeletePreview>;
  deleteThread(
    threadId: string,
    options?: DeleteThreadOptions,
  ): Promise<DeleteThreadResult>;
  stageAttachment(params: {
    scopeKey: string;
    stagingId?: string | null;
    input: StageAttachmentInput;
  }): Promise<StagedAttachment>;
  cancelStagedAttachment(attachmentId: string): Promise<void>;
  getAttachmentPreview(params: {
    threadId: string | null;
    attachmentId: string;
  }): Promise<string | null>;
  sendTurn(params: {
    threadId: string;
    turnId: string;
    input: TurnInput;
  }): Promise<void>;
  respondInteraction(params: {
    threadId: string;
    requestId: string;
    reply: InteractionReply;
    generationId?: string | null;
    actionId?: string | null;
  }): Promise<void>;
  interruptTurn(params: { threadId: string; turnId: string }): Promise<void>;
  steerTurn(params: {
    threadId: string;
    input: SteerTurnInput;
  }): Promise<SteerTurnResult>;
  regenerateTurn(params: {
    threadId: string;
    input: RegenerateTurnInput;
  }): Promise<RegenerateTurnResult>;
  cancelSubagent(params: {
    threadId: string;
    nativeSubagentId: string;
  }): Promise<void>;
  fetchThreadSnapshot(threadId: string): Promise<ThreadSnapshot>;
  getThreadHistoryPage(params: {
    threadId: string;
    cursor: string;
    direction: HistoryPageDirection;
  }): Promise<ThreadHistoryPage>;
  getThreadHistoryAroundTurn(params: {
    threadId: string;
    turnId: string;
  }): Promise<ThreadHistoryPage>;
  getThreadTrace(threadId: string): Promise<ThreadTraceSnapshot>;
  getTurnItemDetail(params: {
    threadId: string;
    turnId: string;
    itemId: string;
  }): Promise<TurnItemDetail>;
  subscribeThread(
    threadId: string,
    onMessage: (message: StreamMessage) => void,
  ): Promise<ThreadSubscriptionHandle>;
  exportThread(params: {
    threadId: string;
    format: ThreadExportFormat;
  }): Promise<ThreadExportResult>;
  getGitStatus(
    workspaceId: string,
    worktreePath?: string | null,
  ): Promise<GitStatusSnapshot>;
  getGitBranchDiffFiles(
    workspaceId: string,
    worktreePath?: string | null,
  ): Promise<GitBranchDiffFilesResult>;
  getGitDiff(params: {
    workspaceId: string;
    path: string;
    scope: GitDiffScope;
    worktreePath?: string | null;
  }): Promise<GitDiffResult>;
  stageGitFiles(params: {
    workspaceId: string;
    paths: string[];
    worktreePath?: string | null;
  }): Promise<GitStatusSnapshot>;
  unstageGitFiles(params: {
    workspaceId: string;
    paths: string[];
    worktreePath?: string | null;
  }): Promise<GitStatusSnapshot>;
  discardGitFiles(params: {
    workspaceId: string;
    paths: string[];
    worktreePath?: string | null;
  }): Promise<GitStatusSnapshot>;
  stashPushGitChanges(params: {
    workspaceId: string;
    message?: string | null;
    includeUntracked?: boolean;
    worktreePath?: string | null;
  }): Promise<GitStatusSnapshot>;
  stashPopGitChanges(params: {
    workspaceId: string;
    worktreePath?: string | null;
  }): Promise<GitStatusSnapshot>;
  fetchGitRemote(request: GitRemoteFetchRequest): Promise<GitRemoteSyncResult>;
  pullGitRemote(request: GitRemotePullRequest): Promise<GitRemoteSyncResult>;
  cancelGitRemoteSync(operationId: string): Promise<boolean>;
  commitGitChanges(request: GitCommitRequest): Promise<GitCommitResult>;
  generateCommitMessage(
    request: GenerateCommitMessageRequest,
  ): Promise<GeneratedCommitMessage>;
  generatePullRequestDraft(
    request: GeneratePullRequestDraftRequest,
  ): Promise<GeneratedPullRequestDraft>;
  cancelTextGeneration(requestId: string): Promise<void>;
  listGitBranches(
    workspaceId: string,
    worktreePath?: string | null,
  ): Promise<GitBranchListResult>;
  switchGitBranch(params: {
    workspaceId: string;
    branchName: string;
    worktreePath?: string | null;
  }): Promise<GitBranchMutationResult>;
  createGitBranch(params: {
    workspaceId: string;
    branchName: string;
    startPoint?: string | null;
    worktreePath?: string | null;
  }): Promise<GitBranchMutationResult>;
  deleteGitBranch(params: {
    workspaceId: string;
    branchName: string;
    force?: boolean;
    worktreePath?: string | null;
  }): Promise<GitBranchMutationResult>;
  getGitLog(params: {
    workspaceId: string;
    cursor?: string | null;
    limit?: number | null;
    worktreePath?: string | null;
  }): Promise<GitLogPage>;
  getGitCommitFiles(params: {
    workspaceId: string;
    commitOid: string;
    worktreePath?: string | null;
  }): Promise<GitCommitFilesResult>;
  getGitCommitDiff(params: {
    workspaceId: string;
    commitOid: string;
    path: string;
    worktreePath?: string | null;
  }): Promise<GitCommitDiffResult>;
  watchWorkspaceGit(
    workspaceId: string | null,
    worktreePath?: string | null,
  ): Promise<void>;
  onGitChanged(onEvent: (event: GitChangedEvent) => void): Promise<UnlistenFn>;
  previewGitPush(request: GitPushPreviewRequest): Promise<GitPushPreview>;
  pushGitBranch(request: GitPushBranchRequest): Promise<GitPushBranchResult>;
  cancelGitPush(operationId: string): Promise<boolean>;
  getBranchPullRequestStatus(
    request: BranchPullRequestStatusRequest,
  ): Promise<BranchPullRequestStatus>;
  preparePullRequest(
    request: PreparePullRequestRequest,
  ): Promise<PreparePullRequestResult>;
  createPullRequest(
    request: CreatePullRequestRequest,
  ): Promise<CreatePullRequestResult>;
  listThreadPullRequests(threadId: string): Promise<ThreadPullRequestLink[]>;
  listPullRequestLinkedThreads(
    request: PullRequestLinkedThreadsRequest,
  ): Promise<PullRequestLinkedThread[]>;
  listPullRequestReviewThreads(
    request: PullRequestReviewThreadsRequest,
  ): Promise<PullRequestReviewThreadsResult>;
  getPullRequestCheckLog(
    request: PullRequestCheckLogRequest,
  ): Promise<PullRequestCheckLogResult>;
  checkoutPullRequestWorktree(
    request: CheckoutPullRequestWorktreeRequest,
  ): Promise<CheckoutPullRequestWorktreeResult>;
  listManagedWorktrees(
    workspaceId: string,
    options?: {
      requestSeq?: number;
      onProbeUpdate?: (update: WorktreeProbeUpdate) => void;
    },
  ): Promise<ManagedWorktreeListResult>;
  listWorktreeStartRefs(workspaceId: string): Promise<WorktreeStartRefsResult>;
  cancelWorktreeCreation(operationId: string): Promise<boolean>;
  listWorktreeCreations(
    workspaceId?: string | null,
  ): Promise<WorktreeCreationRecord[]>;
  removeManagedWorktree(
    request: RemoveManagedWorktreeRequest,
  ): Promise<RemoveManagedWorktreeResult>;
  pruneManagedWorktrees(
    workspaceId: string,
  ): Promise<PruneManagedWorktreesResult>;
  mergeBackManagedWorktree(
    request: MergeBackManagedWorktreeRequest,
  ): Promise<MergeBackManagedWorktreeResult>;
  bulkCleanupManagedWorktrees(
    request: BulkCleanupManagedWorktreesRequest,
  ): Promise<BulkCleanupManagedWorktreesResult>;
  rebuildThreadWorktree(threadId: string): Promise<RebuildThreadWorktreeResult>;
  startWorktreeSetup(
    request: StartWorktreeSetupRequest,
  ): Promise<WorktreeSetupStartResult>;
  waitWorktreeSetup(terminalId: string): Promise<WorktreeSetupWaitResult>;
  onWorktreeCreationProgress(
    onEvent: (event: WorktreeCreationProgressEvent) => void,
  ): Promise<UnlistenFn>;
  getCheckpointDiff(
    request: CheckpointDiffRequest,
  ): Promise<CheckpointDiffResult>;
  previewCheckpointRestore(
    request: PreviewCheckpointRestoreRequest,
  ): Promise<CheckpointRestorePreview>;
  restoreCheckpoint(
    request: RestoreCheckpointRequest,
  ): Promise<RestoreCheckpointResult>;
  createTerminal(input: CreateTerminalInput): Promise<TerminalSessionInfo>;
  createSetupTerminal(
    input: CreateSetupTerminalInput,
  ): Promise<TerminalSessionInfo>;
  listTerminals(
    workspaceId?: string | null,
    worktreePath?: string | null,
  ): Promise<TerminalSessionInfo[]>;
  attachTerminal(
    terminalId: string,
    onEvent: (event: TerminalStreamEvent) => void,
  ): Promise<TerminalAttachmentHandle>;
  writeTerminal(params: { terminalId: string; data: string }): Promise<void>;
  resizeTerminal(params: {
    terminalId: string;
    cols: number;
    rows: number;
  }): Promise<TerminalSessionInfo>;
  stopTerminal(terminalId: string): Promise<TerminalSessionInfo>;
  restartTerminal(terminalId: string): Promise<TerminalSessionInfo>;
  clearTerminal(terminalId: string): Promise<void>;
  closeTerminal(terminalId: string): Promise<void>;
  compactThread(request: CompactThreadRequest): Promise<CompactThreadResult>;
  cancelThreadCompaction(threadId: string): Promise<void>;
  forkThread(request: ForkThreadRequest): Promise<ForkThreadResult>;
  rewindThread(request: RewindThreadRequest): Promise<RewindThreadResult>;
  listNativeSessions(
    request: ListNativeSessionsRequest,
  ): Promise<ListNativeSessionsResult>;
  importNativeSessions(
    request: ImportNativeSessionsRequest,
  ): Promise<ImportNativeSessionsResult>;
  getThreadContextHandoff(params: {
    threadId: string;
    handoffId: string;
  }): Promise<ThreadContextHandoffRecord>;
  previewProviderSwitch(
    request: ProviderSwitchPreviewRequest,
  ): Promise<ProviderSwitchPreview>;
  commitProviderSwitch(
    request: CommitProviderSwitchRequest,
  ): Promise<CommitProviderSwitchResult>;
  getWorkspaceExtensions(
    request?: GetWorkspaceExtensionsRequest,
  ): Promise<WorkspaceExtensionsSnapshot>;
  setWorkspaceExtensionOverride(
    request: SetWorkspaceExtensionOverrideRequest,
  ): Promise<WorkspaceExtensionOverride>;
  probeExternalMcp(request: ProbeExternalMcpRequest): Promise<McpProbeResult>;
  importLocalSkill(
    request: ImportLocalSkillRequest,
  ): Promise<ImportLocalSkillResult>;
  syncSkill(request: SyncSkillRequest): Promise<ImportLocalSkillResult>;
  uninstallSkill(request: UninstallSkillRequest): Promise<UninstallSkillResult>;
  searchRemoteSkills(
    request: SearchRemoteSkillsRequest,
  ): Promise<SearchRemoteSkillsResult>;
  installRemoteSkill(
    request: InstallRemoteSkillRequest,
  ): Promise<ImportLocalSkillResult>;
  getUsageDashboard(
    query?: UsageDashboardQuery,
  ): Promise<UsageDashboardSnapshot>;
  getThreadUsageSummary(threadId: string): Promise<ThreadUsageSummary>;
  getRuntimeStatus(): Promise<RuntimeStatusSnapshot>;
  subscribeRuntimeQuotaUpdated(
    onUpdate: (event: RuntimeQuotaUpdatedEvent) => void,
  ): Promise<UnlistenFn>;
  resetUsageStats(): Promise<UsageResetResult>;
  syncModelPricing(): Promise<PricingSyncStatus>;
}

/** Full desktop transport contract satisfied by the single production Tauri adapter. */
export type DesktopTransport = AgentTransport & ShellTransport;

let desktopTransportOverride: DesktopTransport | null = null;

// Sets or clears the per-test DesktopTransport override and returns the previous override.
export function setDesktopTransportOverride(
  transport: DesktopTransport | null,
): DesktopTransport | null {
  const previous = desktopTransportOverride;
  desktopTransportOverride = transport;
  return previous;
}

// Binds one desktop command to its production bridge implementation while honoring scoped test overrides.
export function bindCommand<K extends keyof DesktopTransport>(
  key: K,
  prod: DesktopTransport[K],
): DesktopTransport[K] {
  return ((...args: unknown[]) => {
    const override = desktopTransportOverride;
    if (override) {
      return (override[key] as (...callArgs: unknown[]) => unknown)(...args);
    }
    return (prod as (...callArgs: unknown[]) => unknown)(...args);
  }) as DesktopTransport[K];
}
