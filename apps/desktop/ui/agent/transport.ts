/**
 * Desktop transport seams separating `agent/` entry modules from the concrete Tauri IPC adapter.
 * `AgentTransport` and `ShellTransport` type the Runtime and desktop host command families purely
 * from `@pamu/contracts`; `DesktopTransport` is their union satisfied by the single production
 * adapter. The module also owns the per-test override slot read by `bindCommand`.
 */
import type {
  AcpAuthenticateResult,
  AcpTerminalAuthCommand,
  AntigravityAuthEvent,
  AntigravityLoginStartResult,
  ArchivedThreadsQuery,
  BatchDeleteThreadsResult,
  BatchThreadDeletePreview,
  BranchPullRequestStatus,
  BranchPullRequestStatusRequest,
  BrowserPreviewEventPayload,
  BrowserViewportBounds,
  CheckpointDiffRequest,
  CheckpointDiffResult,
  CheckpointRestorePreview,
  CliCommandGuidance,
  CliGuidanceAction,
  CommitProviderSwitchRequest,
  CommitProviderSwitchResult,
  CompactThreadRequest,
  CompactThreadResult,
  ComposerDraftRecord,
  CreateExternalMcpServerInput,
  CreateProviderInstanceInput,
  CreatePullRequestRequest,
  CreatePullRequestResult,
  CreateScheduledTaskInput,
  CreateTerminalInput,
  CreateThreadInput,
  CredentialsVaultResetResult,
  DatabaseRestoreRequest,
  DatabaseRestoreResult,
  DataExportResult,
  DeleteThreadOptions,
  DeleteThreadResult,
  DesktopSettings,
  DesktopSettingsPatch,
  DesktopUpdateInstallOutcome,
  DesktopUpdateState,
  DiagnosticBundleExportResult,
  ExternalMcpServerConfig,
  ForkThreadRequest,
  ForkThreadResult,
  GetWorkspaceExtensionsRequest,
  GitBranchListResult,
  GitBranchMutationResult,
  GitChangedEvent,
  GitCommitRequest,
  GitCommitResult,
  GitDiffResult,
  GitDiffScope,
  GitPushBranchRequest,
  GitPushBranchResult,
  GitPushPreview,
  GitPushPreviewRequest,
  GitStatusSnapshot,
  GrantWorkspaceExtensionTrustRequest,
  HistoryPageDirection,
  HostInfo,
  ImportNativeMcpServerRequest,
  ImportNativeMcpServerResult,
  ImportNativeSessionsRequest,
  ImportNativeSessionsResult,
  InteractionReply,
  ListNativeSessionsRequest,
  ListNativeSessionsResult,
  LocalStorageInfo,
  ManagedWorktreeListResult,
  ManagedWorktreeRootsInfo,
  MarketplaceAgentEntry,
  MarketplaceCatalogSnapshot,
  McpProbeResult,
  MenuAction,
  NotificationClickedEvent,
  PermissionMode,
  PreparePullRequestRequest,
  PreparePullRequestResult,
  PreviewCheckpointRestoreRequest,
  PricingSyncStatus,
  ProbeExternalMcpRequest,
  ProviderAuthChangedEvent,
  ProviderAuthStatus,
  ProviderCatalogSnapshot,
  ProviderDescription,
  ProviderInstanceConfig,
  ProviderStatus,
  ProviderSwitchPreview,
  ProviderSwitchPreviewRequest,
  PruneManagedWorktreesResult,
  PullRequestLinkedThread,
  PullRequestLinkedThreadsRequest,
  RebuildThreadWorktreeResult,
  RemoveManagedWorktreeRequest,
  RemoveManagedWorktreeResult,
  RestoreCheckpointRequest,
  RestoreCheckpointResult,
  RevokeWorkspaceExtensionTrustRequest,
  RuntimeExitSummary,
  RuntimeQuotaUpdatedEvent,
  RuntimeStatusSnapshot,
  ScheduledTask,
  ScheduledTaskRun,
  ScheduledTasksChangedEvent,
  SetWorkspaceExtensionOverrideRequest,
  StageAttachmentInput,
  StagedAttachment,
  StartupRecoveryState,
  StreamMessage,
  TerminalSessionInfo,
  TerminalShellInfo,
  TerminalSnapshot,
  TerminalStreamEvent,
  Thread,
  ThreadActivityEvent,
  ThreadContextHandoffRecord,
  ThreadDeletePreview,
  ThreadExecutionSettingsPatch,
  ThreadExportFormat,
  ThreadExportResult,
  ThreadHistoryPage,
  ThreadPullRequestLink,
  ThreadSearchQuery,
  ThreadSearchResponse,
  ThreadSnapshot,
  ThreadsAutoArchivedEvent,
  ThreadTraceSnapshot,
  ThreadUsageSummary,
  TurnInput,
  TurnItemDetail,
  UiFailure,
  UpdateExternalMcpServerInput,
  UpdateProviderInstanceInput,
  UpdateScheduledTaskInput,
  UpsertComposerDraftInput,
  UsageDashboardQuery,
  UsageDashboardSnapshot,
  UsageResetResult,
  Workspace,
  WorkspaceDirectoriesChangedEvent,
  WorkspaceDirectoryListing,
  WorkspaceExtensionOverride,
  WorkspaceExtensionsSnapshot,
  WorkspaceExtensionTrustRecord,
  WorkspaceFilePreview,
  WorkspaceFileSearchResponse,
  WorkspaceGrepRequest,
  WorkspaceGrepResponse,
  WorkspaceReference,
  WorkspaceReferenceValidation,
  WorktreeCreationProgressEvent,
  WorktreeCreationRecord,
  WorktreeStartRefsResult,
} from "@pamu/contracts";

export type UnlistenFn = () => void;

/**
 * UI-facing drag-and-drop contract normalized by the Tauri adapter's `subscribeDragDrop` from the
 * upstream `DragDropEvent` payload: every non-`leave` variant carries `paths` (`over` carries `[]`).
 */
export type WindowDragDropEvent =
  | {
      type: "enter" | "over" | "drop";
      paths: string[];
      position: { x: number; y: number };
    }
  | { type: "leave" };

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
  probeProviderInstance(instanceId: string): Promise<ProviderStatus>;
  listProviderCatalog(params: {
    instanceId: string;
    workspacePath?: string | null;
    forceRefresh?: boolean;
  }): Promise<ProviderCatalogSnapshot>;
  listWorkspaces(): Promise<Workspace[]>;
  registerWorkspace(path: string): Promise<Workspace>;
  relocateWorkspace(workspaceId: string, path: string): Promise<Workspace>;
  updateWorkspaceDefaults(params: {
    workspaceId: string;
    defaultInstanceId: string | null;
    defaultModelId: string | null;
    defaultPermissionMode: PermissionMode | null;
  }): Promise<Workspace>;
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
  createThread(input: CreateThreadInput): Promise<Thread>;
  getComposerDraft(threadId: string): Promise<ComposerDraftRecord | null>;
  upsertComposerDraft(
    input: UpsertComposerDraftInput,
  ): Promise<ComposerDraftRecord>;
  deleteComposerDraft(threadId: string): Promise<boolean>;
  renameThread(params: { threadId: string; title: string }): Promise<Thread>;
  setThreadPinned(params: {
    threadId: string;
    pinned: boolean;
  }): Promise<Thread>;
  setThreadExecutionSettings(
    params: { threadId: string } & ThreadExecutionSettingsPatch,
  ): Promise<Thread>;
  archiveThread(threadId: string): Promise<Thread>;
  restoreThread(threadId: string): Promise<Thread>;
  listArchivedThreads(query: ArchivedThreadsQuery): Promise<Thread[]>;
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
  }): Promise<void>;
  interruptTurn(params: { threadId: string; turnId: string }): Promise<void>;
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
  fetchGitRemote(params: {
    workspaceId: string;
    worktreePath?: string | null;
  }): Promise<GitStatusSnapshot>;
  pullGitRemote(params: {
    workspaceId: string;
    worktreePath?: string | null;
  }): Promise<GitStatusSnapshot>;
  commitGitChanges(request: GitCommitRequest): Promise<GitCommitResult>;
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
  listManagedWorktrees(workspaceId: string): Promise<ManagedWorktreeListResult>;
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
  rebuildThreadWorktree(threadId: string): Promise<RebuildThreadWorktreeResult>;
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
  grantWorkspaceExtensionTrust(
    request: GrantWorkspaceExtensionTrustRequest,
  ): Promise<WorkspaceExtensionTrustRecord[]>;
  revokeWorkspaceExtensionTrust(
    request: RevokeWorkspaceExtensionTrustRequest,
  ): Promise<void>;
  setWorkspaceExtensionOverride(
    request: SetWorkspaceExtensionOverrideRequest,
  ): Promise<WorkspaceExtensionOverride>;
  probeExternalMcp(request: ProbeExternalMcpRequest): Promise<McpProbeResult>;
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

/** Host-shell transport seam satisfied by the Tauri desktop adapter and scoped per-test transport stubs. */
export interface UnfocusedAttentionNotification {
  title: string;
  body?: string;
  threadId?: string;
  workspaceId?: string;
}

export interface ShellTransport {
  getDesktopSettings(): Promise<DesktopSettings>;
  updateDesktopSettings(patch: DesktopSettingsPatch): Promise<DesktopSettings>;
  getTerminalShellInfo(): Promise<TerminalShellInfo>;
  pickTerminalShell(): Promise<string | null>;
  getWorktreesDirectoryInfo(): Promise<ManagedWorktreeRootsInfo>;
  createProviderInstance(
    input: CreateProviderInstanceInput,
  ): Promise<ProviderInstanceConfig>;
  updateProviderInstance(
    input: UpdateProviderInstanceInput,
  ): Promise<ProviderInstanceConfig>;
  deleteProviderInstance(instanceId: string): Promise<void>;
  setDefaultProviderInstance(
    instanceId: string | null,
  ): Promise<DesktopSettings>;
  listExternalMcpServers(): Promise<ExternalMcpServerConfig[]>;
  createExternalMcpServer(
    input: CreateExternalMcpServerInput,
  ): Promise<ExternalMcpServerConfig>;
  updateExternalMcpServer(
    input: UpdateExternalMcpServerInput,
  ): Promise<ExternalMcpServerConfig>;
  cloneExternalMcpServer(params: {
    serverId: string;
    newName?: string | null;
  }): Promise<ExternalMcpServerConfig>;
  deleteExternalMcpServer(serverId: string): Promise<void>;
  importNativeMcpServer(
    request: ImportNativeMcpServerRequest,
  ): Promise<ImportNativeMcpServerResult>;
  startAntigravityLogin(
    instanceId: string,
  ): Promise<AntigravityLoginStartResult>;
  cancelAntigravityLogin(instanceId: string): Promise<boolean>;
  logoutAntigravity(instanceId: string): Promise<ProviderAuthStatus>;
  refreshAntigravityModels(params: {
    instanceId: string;
    workspacePath: string;
  }): Promise<ProviderCatalogSnapshot>;
  subscribeAntigravityAuthEvents(
    onEvent: (event: AntigravityAuthEvent) => void,
  ): Promise<UnlistenFn>;
  subscribeProviderAuthChanged(
    onEvent: (event: ProviderAuthChangedEvent) => void,
  ): Promise<UnlistenFn>;
  listMarketplaceCatalog(options?: {
    forceRefresh?: boolean;
  }): Promise<MarketplaceCatalogSnapshot>;
  refreshMarketplaceAgent(agentId: string): Promise<MarketplaceAgentEntry>;
  getMarketplaceCommandGuidance(params: {
    agentId: string;
    action: CliGuidanceAction;
  }): Promise<CliCommandGuidance>;
  authenticateAcpInstance(params: {
    instanceId: string;
    methodId: string;
  }): Promise<AcpAuthenticateResult>;
  prepareAcpTerminalAuth(params: {
    instanceId: string;
    methodId: string;
  }): Promise<AcpTerminalAuthCommand>;
  pickProviderExecutable(): Promise<string | null>;
  pickWorkspaceDirectory(): Promise<string | null>;
  pickAttachments(): Promise<string[]>;
  subscribeDragDrop(
    onEvent: (event: WindowDragDropEvent) => void,
  ): Promise<UnlistenFn>;
  openProviderDocs(providerId: string): Promise<void>;
  openExternalUrl(validatedUrl: string): Promise<void>;
  revealWorkspacePath(params: {
    workspaceId: string;
    relativePath: string;
    worktreePath?: string | null;
  }): Promise<void>;
  openInExternalEditor(
    params:
      | {
          workspaceId: string;
          relativePath?: string | null;
          line?: number | null;
          column?: number | null;
          worktreePath?: string | null;
        }
      | {
          userExtensionPath: string;
          line?: number | null;
          column?: number | null;
        },
  ): Promise<void>;
  getHostInfo(): Promise<HostInfo>;
  openLocalLogDir(): Promise<void>;
  exportDiagnosticBundle(): Promise<DiagnosticBundleExportResult>;
  getUpdateState(): Promise<DesktopUpdateState>;
  checkForUpdates(): Promise<DesktopUpdateState>;
  downloadUpdate(): Promise<DesktopUpdateState>;
  installUpdateAndRestart(options?: {
    confirmed?: boolean;
  }): Promise<DesktopUpdateInstallOutcome>;
  subscribeUpdateState(
    onState: (state: DesktopUpdateState) => void,
  ): Promise<UnlistenFn>;
  minimizeWindow(): Promise<void>;
  toggleMaximizeWindow(): Promise<boolean>;
  closeWindow(): Promise<void>;
  requestUnfocusedAttention(
    critical?: boolean,
    notification?: UnfocusedAttentionNotification,
  ): Promise<boolean>;
  subscribeThreadActivity(
    onEvent: (event: ThreadActivityEvent) => void,
  ): Promise<UnlistenFn>;
  subscribeThreadsAutoArchived(
    onEvent: (event: ThreadsAutoArchivedEvent) => void,
  ): Promise<UnlistenFn>;
  subscribeNotificationClicked(
    onClick: (event: NotificationClickedEvent) => void,
  ): Promise<UnlistenFn>;
  subscribeWindowMaximized(
    onChange: (maximized: boolean) => void,
  ): Promise<UnlistenFn>;
  subscribeMenuActions(
    onAction: (action: MenuAction) => void,
  ): Promise<UnlistenFn>;
  getStartupRecovery(): Promise<StartupRecoveryState>;
  dismissUncleanExit(): Promise<void>;
  requestAppExit(): Promise<void>;
  cancelAppExit(): Promise<void>;
  confirmAppExit(): Promise<void>;
  subscribeExitPrompt(
    onPrompt: (summary: RuntimeExitSummary) => void,
  ): Promise<UnlistenFn>;
  subscribeExitSettling(onSettling: () => void): Promise<UnlistenFn>;
  reportUiFailure(kind: UiFailure): Promise<string>;
  notifyMainWindowReady(): Promise<void>;

  getPendingExitSummary(): Promise<RuntimeExitSummary>;
  getLocalStorageInfo(): Promise<LocalStorageInfo>;
  openLocalDataDir(): Promise<void>;
  exportDatabaseSnapshot(): Promise<DataExportResult>;
  resetLocalData(): Promise<void>;
  resetCredentialsVault(): Promise<CredentialsVaultResetResult>;
  pickDatabaseSnapshot(): Promise<string | null>;

  restoreDatabaseSnapshot(
    request: DatabaseRestoreRequest,
  ): Promise<DatabaseRestoreResult>;

  navigateBrowserPreview(params: {
    tabId: string;
    url: string;
    bounds: BrowserViewportBounds;
  }): Promise<string>;
  syncBrowserPreviewBounds(params: {
    tabId: string;
    bounds: BrowserViewportBounds;
  }): Promise<void>;
  reloadBrowserPreview(tabId: string): Promise<void>;
  browserPreviewGoBack(tabId: string): Promise<void>;
  browserPreviewGoForward(tabId: string): Promise<void>;
  startBrowserElementPicker(tabId: string): Promise<void>;
  cancelBrowserElementPicker(tabId: string): Promise<void>;
  closeBrowserPreview(tabId: string): Promise<void>;
  prepareBrowserWorkspaceFile(params: {
    workspaceId: string;
    relativePath: string;
    worktreePath?: string | null;
  }): Promise<string>;
  subscribeBrowserPreviewEvents(
    onEvent: (event: BrowserPreviewEventPayload) => void,
  ): Promise<UnlistenFn>;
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
