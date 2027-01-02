/**
 * Host-shell transport seam (`ShellTransport`) separating desktop host IPC commands from the
 * runtime `AgentTransport` contract in `transport.ts`. Purely typed from `@pamu/contracts`.
 */
import type {
  AcpAuthenticateResult,
  AcpTerminalAuthCommand,
  AntigravityAuthEvent,
  AntigravityLoginStartResult,
  BrowserMoreMenuItem,
  BrowserPreviewEventPayload,
  BrowserViewportBounds,
  CliCommandGuidance,
  CliGuidanceAction,
  CliPathStatus,
  CreateExternalMcpServerInput,
  CreateProviderInstanceInput,
  CredentialsVaultResetResult,
  DatabaseRestoreRequest,
  DatabaseRestoreResult,
  DataExportResult,
  DesktopSettings,
  DesktopSettingsPatch,
  DesktopUpdateInstallOutcome,
  DesktopUpdateState,
  DiagnosticBundleExportResult,
  ExitPromptDismissedPayload,
  ExitPromptPayload,
  ExternalMcpServerConfig,
  HostInfo,
  HostWakeEvent,
  ImportNativeMcpServerRequest,
  ImportNativeMcpServerResult,
  LocalMcpClientConfigPreview,
  LocalMcpClientConfigWriteResult,
  LocalMcpClientTarget,
  LocalMcpSettingsPatch,
  LocalMcpStateSnapshot,
  LocalMcpTokenReadResult,
  LocalStorageInfo,
  ManagedWorktreeRootsInfo,
  MarketplaceAgentEntry,
  MarketplaceCatalogSnapshot,
  McpOAuthStatus,
  MenuAction,
  NotificationClickedEvent,
  PendingDeepLinkEvent,
  ProviderAuthChangedEvent,
  ProviderAuthStatus,
  ProviderCatalogSnapshot,
  ProviderInstanceConfig,
  RuntimeExitSummary,
  SettingsExportResult,
  SettingsImportPreview,
  SettingsImportPreviewRequest,
  SettingsImportRequest,
  SettingsImportResult,
  StartupRecoveryState,
  TerminalShellInfo,
  TestProviderConnectionInput,
  TestProviderConnectionResult,
  ThreadActivityEvent,
  ThreadsAutoArchivedEvent,
  UiFailure,
  UpdateExternalMcpServerInput,
  UpdateProviderInstanceInput,
  WorkspaceLaunchRequestedEvent,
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

/** Payload for native unfocused attention notifications dispatched by the desktop host. */
export interface UnfocusedAttentionNotification {
  title: string;
  body?: string;
  threadId?: string;
  workspaceId?: string;
}

/** Host-shell transport seam satisfied by the Tauri desktop adapter and scoped per-test transport stubs. */
export interface ShellTransport {
  getDesktopSettings(): Promise<DesktopSettings>;
  updateDesktopSettings(patch: DesktopSettingsPatch): Promise<DesktopSettings>;
  setShortcutRecording(recording: boolean): Promise<void>;
  getTerminalShellInfo(): Promise<TerminalShellInfo>;
  pickTerminalShell(): Promise<string | null>;
  getWorktreesDirectoryInfo(): Promise<ManagedWorktreeRootsInfo>;
  getCliPathStatus(): Promise<CliPathStatus>;
  installCliPath(): Promise<CliPathStatus>;
  uninstallCliPath(): Promise<CliPathStatus>;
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
  testProviderConnection(
    input: TestProviderConnectionInput,
  ): Promise<TestProviderConnectionResult>;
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
  startExternalMcpOAuthLogin(serverId: string): Promise<McpOAuthStatus>;
  cancelExternalMcpOAuthLogin(serverId: string): Promise<boolean>;
  signOutExternalMcpOAuth(serverId: string): Promise<void>;
  getLocalMcpState(): Promise<LocalMcpStateSnapshot>;
  updateLocalMcpSettings(
    patch: LocalMcpSettingsPatch,
  ): Promise<LocalMcpStateSnapshot>;
  rebindLocalMcpHttpPort(): Promise<LocalMcpStateSnapshot>;
  readLocalMcpHttpToken(): Promise<LocalMcpTokenReadResult>;
  regenerateLocalMcpHttpToken(): Promise<LocalMcpStateSnapshot>;
  previewLocalMcpClientConfig(
    client: LocalMcpClientTarget,
  ): Promise<LocalMcpClientConfigPreview>;
  writeLocalMcpClientConfig(
    client: LocalMcpClientTarget,
  ): Promise<LocalMcpClientConfigWriteResult>;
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
  pickSkillArchive(): Promise<string | null>;
  pickCaCertificate(): Promise<string | null>;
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
  isWindowMinimized(): Promise<boolean>;
  toggleMaximizeWindow(): Promise<boolean>;
  closeWindow(): Promise<void>;
  requestUnfocusedAttention(
    critical?: boolean,
    notification?: UnfocusedAttentionNotification,
  ): Promise<boolean>;
  setUnreadBadge(count: number): Promise<void>;
  setWindowTitle(title: string | null): Promise<void>;
  subscribeHostWake(
    onEvent: (event: HostWakeEvent) => void,
  ): Promise<UnlistenFn>;
  subscribeThreadActivity(
    onEvent: (event: ThreadActivityEvent) => void,
  ): Promise<UnlistenFn>;
  subscribeThreadsAutoArchived(
    onEvent: (event: ThreadsAutoArchivedEvent) => void,
  ): Promise<UnlistenFn>;
  subscribeNotificationClicked(
    onClick: (event: NotificationClickedEvent) => void,
  ): Promise<UnlistenFn>;
  takePendingWorkspaceLaunch(): Promise<WorkspaceLaunchRequestedEvent | null>;
  subscribeWorkspaceLaunchRequested(
    onEvent: (event: WorkspaceLaunchRequestedEvent) => void,
  ): Promise<UnlistenFn>;
  peekPendingDeepLink(): Promise<PendingDeepLinkEvent | null>;
  ackPendingDeepLink(seq: number): Promise<PendingDeepLinkEvent | null>;
  subscribeDeepLinkReceived(
    onEvent: (event: PendingDeepLinkEvent) => void,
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
  cancelAppExit(promptId: number): Promise<void>;
  confirmAppExit(promptId: number): Promise<void>;
  ackExitPrompt(promptId: number): Promise<void>;
  ackDraftsFlushed(): Promise<void>;
  subscribeExitPrompt(
    onPrompt: (payload: ExitPromptPayload) => void,
  ): Promise<UnlistenFn>;
  subscribeExitPromptDismissed(
    onDismissed: (payload: ExitPromptDismissedPayload) => void,
  ): Promise<UnlistenFn>;
  subscribeExitSettling(onSettling: () => void): Promise<UnlistenFn>;
  reportUiFailure(kind: UiFailure): Promise<string>;
  notifyMainWindowReady(): Promise<void>;
  getPendingExitSummary(): Promise<RuntimeExitSummary>;
  getLocalStorageInfo(): Promise<LocalStorageInfo>;
  openLocalDataDir(): Promise<void>;
  openSettingsFile(): Promise<void>;
  exportSettings(): Promise<SettingsExportResult>;
  pickSettingsImport(): Promise<string | null>;
  previewSettingsImport(
    request: SettingsImportPreviewRequest,
  ): Promise<SettingsImportPreview>;
  importSettings(request: SettingsImportRequest): Promise<SettingsImportResult>;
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
  }): Promise<boolean>;
  reloadBrowserPreview(tabId: string): Promise<void>;
  browserPreviewGoBack(tabId: string): Promise<void>;
  browserPreviewGoForward(tabId: string): Promise<void>;
  startBrowserElementPicker(tabId: string): Promise<void>;
  cancelBrowserElementPicker(tabId: string): Promise<void>;
  closeBrowserPreview(tabId: string): Promise<void>;
  popupBrowserMoreMenu(params: {
    tabId: string;
    x: number;
    y: number;
    items: BrowserMoreMenuItem[];
  }): Promise<void>;
  prepareBrowserWorkspaceFile(params: {
    workspaceId: string;
    relativePath: string;
    worktreePath?: string | null;
  }): Promise<string>;
  subscribeBrowserPreviewEvents(
    onEvent: (event: BrowserPreviewEventPayload) => void,
  ): Promise<UnlistenFn>;
}
