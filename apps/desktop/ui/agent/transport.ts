/**
 * Desktop transport seams separating `agent/` entry modules from the concrete Tauri IPC adapter.
 * `AgentTransport` and `ShellTransport` type the Runtime and desktop host command families purely
 * from `@pamu/contracts`; `DesktopTransport` is their union satisfied by the single production
 * adapter. The module also owns the per-test override slot read by the binding in `./desktop`.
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
  CancelSubagentRequest,
  CheckpointDiffRequest,
  CheckpointDiffResult,
  CheckpointRestorePreview,
  CommitProviderSwitchRequest,
  CommitProviderSwitchResult,
  CompactThreadRequest,
  CompactThreadResult,
  CreateExternalMcpServerInput,
  CreateManagedWorktreeRequest,
  CreateManagedWorktreeResult,
  CreateProviderInstanceInput,
  CreatePullRequestRequest,
  CreatePullRequestResult,
  CreateTerminalInput,
  CreateThreadInput,
  DatabaseBackupEntry,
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
  DiagnosticBundlePreview,
  ExternalMcpServerConfig,
  ExternalScanStatus,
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
  ImportNativeSessionsRequest,
  ImportNativeSessionsResult,
  InstallAction,
  InstallExecutionPreview,
  InstallerSnapshot,
  InstallPlan,
  InstallTaskHandle,
  InteractionReply,
  ListNativeSessionsRequest,
  ListNativeSessionsResult,
  ListThreadSubagentsResult,
  LocalStorageOverview,
  ManagedWorktreeListResult,
  ManagedWorktreeRootsInfo,
  MarketplaceAgentEntry,
  MarketplaceCatalogSnapshot,
  McpProbeResult,
  MenuAction,
  PermissionMode,
  PreparePullRequestRequest,
  PreparePullRequestResult,
  PreUninstallCleanupRequest,
  PreUninstallCleanupResult,
  PreviewCheckpointRestoreRequest,
  PricingSyncStatus,
  ProbeExternalMcpRequest,
  ProviderAuthChangedEvent,
  ProviderAuthStatus,
  ProviderCatalogSnapshot,
  ProviderDescription,
  ProviderInstallProgressEvent,
  ProviderInstanceConfig,
  ProviderSettings,
  ProviderStatus,
  ProviderSwitchPreview,
  ProviderSwitchPreviewRequest,
  PruneManagedWorktreesResult,
  PullRequestLinkedThread,
  PullRequestLinkedThreadsRequest,
  QuarantineFreshStartResult,
  QuickCleanupResult,
  QuickCleanupTarget,
  RebuildThreadWorktreeResult,
  ReconciledTurn,
  RemoveManagedWorktreeRequest,
  RemoveManagedWorktreeResult,
  RestoreCheckpointRequest,
  RestoreCheckpointResult,
  RevokeWorkspaceExtensionTrustRequest,
  RollbackInterruptedRestoreResult,
  RuntimeDiskFullStatus,
  RuntimeExitSummary,
  RuntimeStatusSnapshot,
  SetWorkspaceExtensionOverrideRequest,
  StageAttachmentInput,
  StagedAttachment,
  StartupRecoveryState,
  StorageQuotaStatus,
  StreamMessage,
  TerminalSessionInfo,
  TerminalShellInfo,
  TerminalSnapshot,
  TerminalStreamEvent,
  Thread,
  ThreadContextHandoffRecord,
  ThreadDeletePreview,
  ThreadExecutionSettingsPatch,
  ThreadExportFormat,
  ThreadExportResult,
  ThreadHistoryPage,
  ThreadPullRequestLink,
  ThreadSearchQuery,
  ThreadSearchResponse,
  ThreadSessionBinding,
  ThreadSnapshot,
  ThreadSubagentDetail,
  ThreadUsageSummary,
  TurnInput,
  TurnItemDetail,
  UiFailure,
  UnsavedFileBufferSummary,
  UpdateExternalMcpServerInput,
  UpdateProviderInstanceInput,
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
  WorkspaceFileWriteResult,
  WorkspaceReference,
  WorkspaceReferenceValidation,
  WorktreeCreationProgressEvent,
  WorktreeCreationRecord,
  WorktreeStartRefsResult,
  WriteWorkspaceFileRequest,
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
  probeProvider(settings: ProviderSettings): Promise<ProviderStatus>;
  probeProviderInstance(instanceId: string): Promise<ProviderStatus>;
  listProviderCatalog(params: {
    settings: ProviderSettings;
    workspacePath: string;
    forceRefresh?: boolean;
  }): Promise<ProviderCatalogSnapshot>;
  listInstanceCatalog(params: {
    instanceId: string;
    workspacePath: string;
    forceRefresh?: boolean;
  }): Promise<ProviderCatalogSnapshot>;
  listWorkspaces(): Promise<Workspace[]>;
  registerWorkspace(path: string): Promise<Workspace>;
  relocateWorkspace(workspaceId: string, path: string): Promise<Workspace>;
  removeWorkspace(workspaceId: string): Promise<void>;
  searchWorkspaceFiles(params: {
    workspaceId: string;
    query: string;
    forceRescan?: boolean;
    limit?: number;
    worktreePath?: string | null;
  }): Promise<WorkspaceFileSearchResponse>;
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
  writeWorkspaceFile(
    request: WriteWorkspaceFileRequest,
  ): Promise<WorkspaceFileWriteResult>;
  watchWorkspaceDirectories(params: {
    workspaceId: string | null;
    relativeDirs: string[];
    worktreePath?: string | null;
  }): Promise<void>;
  onWorkspaceDirectoriesChanged(
    onEvent: (event: WorkspaceDirectoriesChangedEvent) => void,
  ): Promise<UnlistenFn>;
  listThreads(): Promise<Thread[]>;
  searchThreads(query: ThreadSearchQuery): Promise<ThreadSearchResponse>;
  createThread(input: CreateThreadInput): Promise<Thread>;
  renameThread(params: { threadId: string; title: string }): Promise<Thread>;
  setThreadPinned(params: {
    threadId: string;
    pinned: boolean;
  }): Promise<Thread>;
  setThreadPermissionMode(params: {
    threadId: string;
    permissionMode: PermissionMode;
  }): Promise<Thread>;
  setThreadExecutionSettings(
    params: { threadId: string } & ThreadExecutionSettingsPatch,
  ): Promise<Thread>;
  archiveThread(threadId: string): Promise<Thread>;
  restoreThread(threadId: string): Promise<Thread>;
  listArchivedThreads(query: ArchivedThreadsQuery): Promise<Thread[]>;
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
    prompt: string;
    input?: TurnInput;
  }): Promise<void>;
  respondInteraction(params: {
    threadId: string;
    requestId: string;
    reply: InteractionReply;
  }): Promise<void>;
  interruptTurn(params: { threadId: string; turnId: string }): Promise<void>;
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
  getTurnItemDetail(params: {
    threadId: string;
    turnId: string;
    itemId: string;
  }): Promise<TurnItemDetail>;
  subscribeThread(
    threadId: string,
    onMessage: (message: StreamMessage) => void,
  ): Promise<ThreadSubscriptionHandle>;
  getStorageQuota(): Promise<StorageQuotaStatus>;
  subscribeStorageQuota(
    onStatus: (status: StorageQuotaStatus) => void,
  ): Promise<UnlistenFn>;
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
  createManagedWorktree(
    request: CreateManagedWorktreeRequest,
  ): Promise<CreateManagedWorktreeResult>;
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
  rollbackInterruptedRestore(params: {
    threadId: string;
    txId: string;
  }): Promise<RollbackInterruptedRestoreResult>;
  dismissInterruptedRestore(params: {
    threadId: string;
    txId: string;
  }): Promise<void>;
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
  listThreadSubagents(threadId: string): Promise<ListThreadSubagentsResult>;
  getThreadSubagentDetail(params: {
    threadId: string;
    subagentId: string;
  }): Promise<ThreadSubagentDetail>;
  cancelThreadSubagent(request: CancelSubagentRequest): Promise<void>;
  listThreadSessionBindings(threadId: string): Promise<ThreadSessionBinding[]>;
  listThreadContextHandoffs(
    threadId: string,
  ): Promise<ThreadContextHandoffRecord[]>;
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
  resetUsageStats(): Promise<UsageResetResult>;
  syncModelPricing(): Promise<PricingSyncStatus>;
  scanExternalUsage(): Promise<ExternalScanStatus>;
}

/** Host-shell transport seam satisfied by the Tauri desktop adapter and scoped per-test transport stubs. */
export interface ShellTransport {
  getDesktopSettings(): Promise<DesktopSettings>;
  updateDesktopSettings(patch: DesktopSettingsPatch): Promise<DesktopSettings>;
  getTerminalShellInfo(): Promise<TerminalShellInfo>;
  pickTerminalShell(): Promise<string | null>;
  getWorktreesDirectoryInfo(): Promise<ManagedWorktreeRootsInfo>;
  pickWorktreesDirectory(): Promise<string | null>;
  listProviderInstances(): Promise<ProviderInstanceConfig[]>;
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
  inspectProviderInstallPlan(params: {
    driver: string;
    instanceId?: string | null;
  }): Promise<InstallPlan>;
  startProviderInstall(params: {
    driver: string;
    instanceId?: string | null;
  }): Promise<InstallTaskHandle>;
  startProviderUpgrade(params: {
    driver: string;
    instanceId?: string | null;
  }): Promise<InstallTaskHandle>;
  cancelProviderInstall(taskId: string): Promise<boolean>;
  getProviderInstallStatus(): Promise<InstallerSnapshot>;
  subscribeProviderInstallProgress(
    onEvent: (event: ProviderInstallProgressEvent) => void,
  ): Promise<UnlistenFn>;
  listMarketplaceCatalog(options?: {
    forceRefresh?: boolean;
  }): Promise<MarketplaceCatalogSnapshot>;
  refreshMarketplaceAgent(agentId: string): Promise<MarketplaceAgentEntry>;
  previewMarketplaceAction(params: {
    agentId: string;
    action: InstallAction;
    instanceId?: string | null;
  }): Promise<InstallExecutionPreview>;
  startMarketplaceInstall(params: {
    agentId: string;
    instanceId?: string | null;
  }): Promise<InstallTaskHandle>;
  startMarketplaceUpgrade(params: {
    agentId: string;
    instanceId?: string | null;
  }): Promise<InstallTaskHandle>;
  startMarketplaceUninstall(params: {
    agentId: string;
    instanceId?: string | null;
  }): Promise<InstallTaskHandle>;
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
  openWorkspacePath(params: {
    workspaceId: string;
    relativePath: string;
    worktreePath?: string | null;
  }): Promise<void>;
  revealWorkspacePath(params: {
    workspaceId: string;
    relativePath: string;
    worktreePath?: string | null;
  }): Promise<void>;
  getHostInfo(): Promise<HostInfo>;
  openLocalLogDir(): Promise<void>;
  previewDiagnosticBundle(): Promise<DiagnosticBundlePreview>;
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
  subscribeWindowMaximized(
    onChange: (maximized: boolean) => void,
  ): Promise<UnlistenFn>;
  subscribeMenuActions(
    onAction: (action: MenuAction) => void,
  ): Promise<UnlistenFn>;
  getStartupRecovery(): Promise<ReconciledTurn[]>;
  requestAppExit(): Promise<void>;
  cancelAppExit(): Promise<void>;
  confirmAppExit(): Promise<void>;
  syncUnsavedBuffers(files: UnsavedFileBufferSummary[]): Promise<void>;
  subscribeExitPrompt(
    onPrompt: (summary: RuntimeExitSummary) => void,
  ): Promise<UnlistenFn>;
  subscribeExitSettling(onSettling: () => void): Promise<UnlistenFn>;
  reportUiFailure(kind: UiFailure): Promise<string>;
  notifyMainWindowReady(): Promise<void>;
  getStartupRecoveryState(): Promise<StartupRecoveryState | null>;
  getPendingExitSummary(): Promise<RuntimeExitSummary>;
  openUserDataDirectory(): Promise<void>;
  getDiskFullStatus(): Promise<RuntimeDiskFullStatus>;
  retryDiskSpaceCheck(): Promise<RuntimeDiskFullStatus>;
  subscribeDiskFull(
    onStatus: (status: RuntimeDiskFullStatus) => void,
  ): Promise<UnlistenFn>;
  getLocalStorageOverview(): Promise<LocalStorageOverview>;
  createDatabaseBackup(): Promise<DatabaseBackupEntry>;
  exportDatabaseSnapshot(): Promise<DataExportResult>;
  deleteDatabaseBackup(filename: string): Promise<number>;
  runQuickCleanup(target: QuickCleanupTarget): Promise<QuickCleanupResult>;
  pickDatabaseSnapshot(): Promise<string | null>;
  recoveryQuarantineAndFreshStart(): Promise<QuarantineFreshStartResult>;
  restoreDatabaseSnapshot(
    request: DatabaseRestoreRequest,
  ): Promise<DatabaseRestoreResult>;
  runPreUninstallCleanup(
    request: PreUninstallCleanupRequest,
  ): Promise<PreUninstallCleanupResult>;
  recoveryRetryRestart(): Promise<void>;
}

/** Full desktop transport contract satisfied by the single production Tauri adapter. */
export type DesktopTransport = AgentTransport & ShellTransport;

let desktopTransportOverride: DesktopTransport | null = null;

// Returns the active per-test DesktopTransport override, or null when the production adapter is bound.
export function getDesktopTransportOverride(): DesktopTransport | null {
  return desktopTransportOverride;
}

// Sets or clears the per-test DesktopTransport override and returns the previous override.
export function setDesktopTransportOverride(
  transport: DesktopTransport | null,
): DesktopTransport | null {
  const previous = desktopTransportOverride;
  desktopTransportOverride = transport;
  return previous;
}
