/**
 * Runtime payload validation guards for desktop host IPC events delivered across `@tauri-apps/api/event`.
 * Pure leaf module depending only on `@pamu/contracts` types: the command shards of the single Tauri
 * adapter apply these guards at their event subscriptions, and the `ui/agent/` entry modules re-export
 * them for UI consumers, so both sides share one authoritative validator set with zero circular imports.
 */
import {
  type ActiveCheckpointRestoreSummary,
  type ActiveCompactionSummary,
  type ActiveGitDeliverySummary,
  type ActiveInstallerTaskSummary,
  type ActiveLocalGitWriteSummary,
  type ActiveMcpToolCallSummary,
  type ActiveTerminalSummary,
  type ActiveTurnSummary,
  type ActiveWorktreeCreationSummary,
  type AntigravityAuthEvent,
  COMMAND_FAILURE_CODES,
  type CompactionStatus,
  type DesktopUpdateDownloadProgress,
  type DesktopUpdateErrorContext,
  type DesktopUpdatePackagingKind,
  type DesktopUpdateState,
  type DesktopUpdateStatus,
  type GitChangedEvent,
  type InstallAction,
  type InstallStage,
  type LocalGitWriteKind,
  type ManualUpdateGuidance,
  type MenuAction,
  type PendingInteractionKind,
  type PendingInteractionSummary,
  type ProviderAuthChangedEvent,
  type ProviderAuthStatus,
  type ProviderInstallProgressEvent,
  type RuntimeDiskFullStatus,
  type RuntimeExitSummary,
  type StorageQuotaStatus,
  type TurnStatus,
  type UnsavedFileBufferSummary,
  type WorkspaceDirectoriesChangedEvent,
  type WorktreeCreationPhase,
  type WorktreeCreationProgressEvent,
  type WorktreeCreationRecord,
} from "@pamu/contracts";

const VALID_COMMAND_FAILURE_CODES = new Set<string>(COMMAND_FAILURE_CODES);

// Narrows an unknown event payload to a string-keyed record, or returns null when it is not an object.
function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object") return null;
  return value as Record<string, unknown>;
}

// Returns whether a payload field is null or a string.
function isNullableString(field: unknown): boolean {
  return field === null || typeof field === "string";
}

// Returns whether an optional payload field is undefined, null, or a string.
function isOptionalNullableString(field: unknown): boolean {
  return field === undefined || field === null || typeof field === "string";
}

// Validates a WorkspaceDirectoriesChangedEvent payload delivered across the Tauri host event seam.
export function isWorkspaceDirectoriesChangedEvent(
  value: unknown,
): value is WorkspaceDirectoriesChangedEvent {
  const payload = asRecord(value);
  return (
    payload !== null &&
    typeof payload.workspaceId === "string" &&
    isNullableString(payload.worktreePath) &&
    typeof payload.executionRootKey === "string" &&
    Array.isArray(payload.relativeDirs) &&
    payload.relativeDirs.every((entry) => typeof entry === "string")
  );
}

// Validates a GitChangedEvent payload delivered across the Tauri host event seam.
export function isGitChangedEvent(value: unknown): value is GitChangedEvent {
  const payload = asRecord(value);
  return (
    payload !== null &&
    typeof payload.workspaceId === "string" &&
    isNullableString(payload.worktreePath) &&
    typeof payload.executionRootKey === "string" &&
    typeof payload.repoRoot === "string" &&
    isNullableString(payload.currentBranch) &&
    typeof payload.detachedHead === "boolean" &&
    typeof payload.revision === "number"
  );
}

// Validates a StorageQuotaStatus payload delivered across the Tauri host event seam.
export function isStorageQuotaStatus(
  value: unknown,
): value is StorageQuotaStatus {
  const payload = asRecord(value);
  return (
    payload !== null &&
    (payload.level === "normal" ||
      payload.level === "warning" ||
      payload.level === "exceeded") &&
    typeof payload.usedBytes === "number" &&
    typeof payload.limitBytes === "number" &&
    typeof payload.warningBytes === "number" &&
    typeof payload.totalFileBytes === "number" &&
    typeof payload.reclaimableBytes === "number" &&
    typeof payload.usageRatio === "number" &&
    typeof payload.readOnly === "boolean"
  );
}

// Validates a RuntimeDiskFullStatus payload delivered across the Tauri host event seam.
export function isRuntimeDiskFullStatus(
  value: unknown,
): value is RuntimeDiskFullStatus {
  const payload = asRecord(value);
  return (
    payload !== null &&
    typeof payload.diskFull === "boolean" &&
    isOptionalNullableString(payload.message) &&
    (payload.requiredBytes === undefined ||
      payload.requiredBytes === null ||
      typeof payload.requiredBytes === "number") &&
    (payload.availableBytes === undefined ||
      payload.availableBytes === null ||
      typeof payload.availableBytes === "number") &&
    (payload.detectedAtMs === undefined ||
      payload.detectedAtMs === null ||
      typeof payload.detectedAtMs === "number")
  );
}

// Validates an incoming `pamu://provider-auth-changed` payload.
export function isProviderAuthChangedEvent(
  value: unknown,
): value is ProviderAuthChangedEvent {
  const record = asRecord(value);
  return (
    record !== null &&
    typeof record.instanceId === "string" &&
    typeof record.driver === "string"
  );
}

// Validates that an incoming menu action matches a known application command.
export function isMenuAction(value: unknown): value is MenuAction {
  return (
    value === "open-settings" ||
    value === "open-about" ||
    value === "toggle-sidebar"
  );
}

// Validates a TurnStatus union string delivered across the host event seam.
function isTurnStatus(value: unknown): value is TurnStatus {
  return (
    value === "queued" ||
    value === "starting" ||
    value === "running" ||
    value === "stopping" ||
    value === "completed" ||
    value === "interrupted" ||
    value === "failed"
  );
}

// Validates a PendingInteractionKind union string delivered across the host event seam.
function isPendingInteractionKind(
  value: unknown,
): value is PendingInteractionKind {
  return value === "approval" || value === "question";
}

// Validates an ActiveTurnSummary item delivered across the host event seam.
function isActiveTurnSummary(value: unknown): value is ActiveTurnSummary {
  const item = asRecord(value);
  return (
    item !== null &&
    typeof item.threadId === "string" &&
    isNullableString(item.threadTitle) &&
    typeof item.provider === "string" &&
    typeof item.turnId === "string" &&
    isTurnStatus(item.status) &&
    typeof item.pendingRequests === "number"
  );
}

// Validates a PendingInteractionSummary item delivered across the host event seam.
function isPendingInteractionSummary(
  value: unknown,
): value is PendingInteractionSummary {
  const item = asRecord(value);
  return (
    item !== null &&
    typeof item.threadId === "string" &&
    isNullableString(item.threadTitle) &&
    typeof item.turnId === "string" &&
    typeof item.requestId === "string" &&
    isPendingInteractionKind(item.kind) &&
    typeof item.summary === "string"
  );
}

// Validates a DesktopUpdateStatus literal delivered across the updater event seam.
function isDesktopUpdateStatus(value: unknown): value is DesktopUpdateStatus {
  return (
    value === "disabled" ||
    value === "idle" ||
    value === "checking" ||
    value === "up-to-date" ||
    value === "available" ||
    value === "downloading" ||
    value === "downloaded" ||
    value === "preparing" ||
    value === "installing" ||
    value === "error"
  );
}

// Validates a DesktopUpdateErrorContext literal delivered across the updater event seam.
function isDesktopUpdateErrorContext(
  value: unknown,
): value is DesktopUpdateErrorContext {
  return (
    value === "check" ||
    value === "download" ||
    value === "verify" ||
    value === "install"
  );
}

// Validates a DesktopUpdatePackagingKind literal delivered across the updater event seam.
function isDesktopUpdatePackagingKind(
  value: unknown,
): value is DesktopUpdatePackagingKind {
  return (
    value === "nsis" ||
    value === "dmg" ||
    value === "appimage" ||
    value === "deb" ||
    value === "dev" ||
    value === "unknown"
  );
}

// Validates a DesktopUpdateDownloadProgress object delivered across the updater event seam.
function isDesktopUpdateDownloadProgress(
  value: unknown,
): value is DesktopUpdateDownloadProgress {
  const record = asRecord(value);
  return (
    record !== null &&
    typeof record.downloadedBytes === "number" &&
    (record.totalBytes === null || typeof record.totalBytes === "number") &&
    (record.percent === null || typeof record.percent === "number")
  );
}

// Validates a DesktopUpdateState snapshot emitted over `pamu://updater-state`.
export function isDesktopUpdateState(
  value: unknown,
): value is DesktopUpdateState {
  const record = asRecord(value);
  return (
    record !== null &&
    isDesktopUpdateStatus(record.status) &&
    typeof record.currentVersion === "string" &&
    isNullableString(record.availableVersion) &&
    isNullableString(record.downloadedVersion) &&
    isNullableString(record.releaseNotes) &&
    isNullableString(record.releaseDate) &&
    isNullableString(record.downloadUrl) &&
    typeof record.inAppUpdateSupported === "boolean" &&
    isDesktopUpdatePackagingKind(record.packagingKind) &&
    isNullableString(record.checkedAt) &&
    (record.downloadProgress === null ||
      isDesktopUpdateDownloadProgress(record.downloadProgress)) &&
    isNullableString(record.message) &&
    (record.errorContext === null ||
      isDesktopUpdateErrorContext(record.errorContext)) &&
    isNullableString(record.errorId) &&
    typeof record.canRetry === "boolean" &&
    typeof record.endpointOverridden === "boolean"
  );
}

// Validates an UnsavedFileBufferSummary item delivered across the host exit barrier seam.
function isUnsavedFileBufferSummary(
  value: unknown,
): value is UnsavedFileBufferSummary {
  const item = asRecord(value);
  return (
    item !== null &&
    typeof item.workspaceId === "string" &&
    isOptionalNullableString(item.worktreePath) &&
    isOptionalNullableString(item.executionRootKey) &&
    isNullableString(item.workspaceName) &&
    typeof item.relativePath === "string" &&
    typeof item.hasConflict === "boolean" &&
    typeof item.missingOnDisk === "boolean"
  );
}

// Validates an ActiveWorktreeCreationSummary item delivered across the host exit barrier seam.
function isActiveWorktreeCreationSummary(
  value: unknown,
): value is ActiveWorktreeCreationSummary {
  const item = asRecord(value);
  return (
    item !== null &&
    typeof item.operationId === "string" &&
    typeof item.workspaceId === "string" &&
    isNullableString(item.workspaceName) &&
    isNullableString(item.branchName) &&
    isNullableString(item.worktreePath)
  );
}

// Validates an ActiveCheckpointRestoreSummary item delivered across the host exit barrier seam.
function isActiveCheckpointRestoreSummary(
  value: unknown,
): value is ActiveCheckpointRestoreSummary {
  const item = asRecord(value);
  return (
    item !== null &&
    typeof item.txId === "string" &&
    typeof item.threadId === "string" &&
    isNullableString(item.threadTitle) &&
    typeof item.targetTurnId === "string" &&
    typeof item.executionRoot === "string" &&
    typeof item.selectedFileCount === "number"
  );
}

// Validates an ActiveGitDeliverySummary item delivered across the host exit barrier seam.
function isActiveGitDeliverySummary(
  value: unknown,
): value is ActiveGitDeliverySummary {
  const item = asRecord(value);
  return (
    item !== null &&
    typeof item.operationId === "string" &&
    (item.kind === "push" || item.kind === "create_pull_request") &&
    typeof item.workspaceId === "string" &&
    isNullableString(item.workspaceName) &&
    typeof item.executionRoot === "string" &&
    isNullableString(item.branchName) &&
    isNullableString(item.remoteName)
  );
}

// Validates a CompactionStatus enum value inside an active compaction exit barrier entry.
function isCompactionStatus(value: unknown): value is CompactionStatus {
  return (
    value === "queued" ||
    value === "running" ||
    value === "completed" ||
    value === "failed" ||
    value === "cancelled"
  );
}

// Validates an ActiveCompactionSummary item inside a RuntimeExitSummary payload.
function isActiveCompactionSummary(
  value: unknown,
): value is ActiveCompactionSummary {
  const item = asRecord(value);
  return (
    item !== null &&
    typeof item.threadId === "string" &&
    isNullableString(item.threadTitle) &&
    typeof item.provider === "string" &&
    isNullableString(item.turnId) &&
    isCompactionStatus(item.status)
  );
}

// Validates an ActiveTerminalSummary item inside a RuntimeExitSummary payload.
function isActiveTerminalSummary(
  value: unknown,
): value is ActiveTerminalSummary {
  const item = asRecord(value);
  return (
    item !== null &&
    typeof item.terminalId === "string" &&
    typeof item.workspaceId === "string" &&
    isNullableString(item.workspaceName) &&
    typeof item.title === "string" &&
    typeof item.shell === "string"
  );
}

// Validates a LocalGitWriteKind enum value inside an active local Git write exit blocker.
function isLocalGitWriteKind(value: unknown): value is LocalGitWriteKind {
  return (
    value === "stage" ||
    value === "unstage" ||
    value === "commit" ||
    value === "switch_branch" ||
    value === "create_branch"
  );
}

// Validates an ActiveLocalGitWriteSummary item inside a RuntimeExitSummary payload.
function isActiveLocalGitWriteSummary(
  value: unknown,
): value is ActiveLocalGitWriteSummary {
  const item = asRecord(value);
  return (
    item !== null &&
    typeof item.operationId === "string" &&
    typeof item.workspaceId === "string" &&
    isNullableString(item.workspaceName) &&
    isLocalGitWriteKind(item.kind) &&
    isNullableString(item.detail)
  );
}

// Validates an ActiveMcpToolCallSummary item inside a RuntimeExitSummary payload.
function isActiveMcpToolCallSummary(
  value: unknown,
): value is ActiveMcpToolCallSummary {
  const item = asRecord(value);
  return (
    item !== null &&
    typeof item.callId === "string" &&
    typeof item.serverId === "string" &&
    typeof item.serverName === "string" &&
    typeof item.toolName === "string"
  );
}

// Validates an ActiveInstallerTaskSummary item inside a RuntimeExitSummary payload.
function isActiveInstallerTaskSummary(
  value: unknown,
): value is ActiveInstallerTaskSummary {
  const item = asRecord(value);
  return (
    item !== null &&
    typeof item.taskId === "string" &&
    typeof item.targetId === "string" &&
    typeof item.displayName === "string" &&
    isInstallAction(item.action) &&
    isInstallStage(item.stage)
  );
}

// Validates a RuntimeExitSummary payload emitted by the desktop host exit coordinator.
export function isRuntimeExitSummary(
  value: unknown,
): value is RuntimeExitSummary {
  const payload = asRecord(value);
  return (
    payload !== null &&
    typeof payload.shuttingDown === "boolean" &&
    Array.isArray(payload.activeTurns) &&
    payload.activeTurns.every(isActiveTurnSummary) &&
    Array.isArray(payload.pendingInteractions) &&
    payload.pendingInteractions.every(isPendingInteractionSummary) &&
    Array.isArray(payload.unsavedFiles) &&
    payload.unsavedFiles.every(isUnsavedFileBufferSummary) &&
    (payload.activeWorktreeCreations === undefined ||
      (Array.isArray(payload.activeWorktreeCreations) &&
        payload.activeWorktreeCreations.every(
          isActiveWorktreeCreationSummary,
        ))) &&
    (payload.activeCheckpointRestores === undefined ||
      (Array.isArray(payload.activeCheckpointRestores) &&
        payload.activeCheckpointRestores.every(
          isActiveCheckpointRestoreSummary,
        ))) &&
    Array.isArray(payload.activeGitDeliveries) &&
    payload.activeGitDeliveries.every(isActiveGitDeliverySummary) &&
    Array.isArray(payload.activeCompactions) &&
    payload.activeCompactions.every(isActiveCompactionSummary) &&
    (payload.activeTerminals === undefined ||
      (Array.isArray(payload.activeTerminals) &&
        payload.activeTerminals.every(isActiveTerminalSummary))) &&
    (payload.activeLocalGitWrites === undefined ||
      (Array.isArray(payload.activeLocalGitWrites) &&
        payload.activeLocalGitWrites.every(isActiveLocalGitWriteSummary))) &&
    (payload.activeMcpToolCalls === undefined ||
      (Array.isArray(payload.activeMcpToolCalls) &&
        payload.activeMcpToolCalls.every(isActiveMcpToolCallSummary))) &&
    (payload.activeInstallerTasks === undefined ||
      (Array.isArray(payload.activeInstallerTasks) &&
        payload.activeInstallerTasks.every(isActiveInstallerTaskSummary)))
  );
}

// Validates a WorktreeCreationPhase literal delivered over `pamu://worktree-creation-progress`.
function isWorktreeCreationPhase(
  value: unknown,
): value is WorktreeCreationPhase {
  return (
    value === "creating" ||
    value === "completed" ||
    value === "failed" ||
    value === "cancelled"
  );
}

// Validates a WorktreeCreationRecord embedded in a managed worktree creation progress event.
function isWorktreeCreationRecord(
  value: unknown,
): value is WorktreeCreationRecord {
  const item = asRecord(value);
  return (
    item !== null &&
    typeof item.operationId === "string" &&
    typeof item.workspaceId === "string" &&
    isWorktreeCreationPhase(item.phase) &&
    isNullableString(item.startRef) &&
    isNullableString(item.branchName) &&
    isNullableString(item.worktreePath) &&
    isNullableString(item.executionPath) &&
    typeof item.output === "string" &&
    (item.failureCode === null ||
      (typeof item.failureCode === "string" &&
        VALID_COMMAND_FAILURE_CODES.has(item.failureCode))) &&
    isNullableString(item.errorDetail) &&
    typeof item.startedAt === "number" &&
    typeof item.updatedAt === "number"
  );
}

// Validates an incoming `pamu://worktree-creation-progress` payload before dispatching to UI state.
export function isWorktreeCreationProgressEvent(
  value: unknown,
): value is WorktreeCreationProgressEvent {
  const payload = asRecord(value);
  return payload !== null && isWorktreeCreationRecord(payload.record);
}

// Validates an InstallAction literal received across the Tauri event seam.
function isInstallAction(value: unknown): value is InstallAction {
  return value === "install" || value === "upgrade" || value === "uninstall";
}

// Validates an InstallStage literal received across the Tauri event seam.
function isInstallStage(value: unknown): value is InstallStage {
  return (
    value === "queued" ||
    value === "running" ||
    value === "output" ||
    value === "succeeded" ||
    value === "failed" ||
    value === "cancelled"
  );
}

// Validates a ManualUpdateGuidance payload received from the desktop host.
export function isManualUpdateGuidance(
  value: unknown,
): value is ManualUpdateGuidance {
  const item = asRecord(value);
  return (
    item !== null &&
    typeof item.manager === "string" &&
    typeof item.command === "string" &&
    typeof item.reason === "string"
  );
}

// Validates an incoming `pamu://provider-install-progress` event payload before dispatching to UI state.
export function isProviderInstallProgressEvent(
  value: unknown,
): value is ProviderInstallProgressEvent {
  const item = asRecord(value);
  return (
    item !== null &&
    typeof item.taskId === "string" &&
    typeof item.driver === "string" &&
    isNullableString(item.instanceId) &&
    isInstallAction(item.action) &&
    isInstallStage(item.stage) &&
    isNullableString(item.message) &&
    isNullableString(item.error) &&
    (item.manualFallback === null ||
      isManualUpdateGuidance(item.manualFallback)) &&
    typeof item.timestampMs === "number"
  );
}

// Validates a ProviderAuthStatus payload embedded inside a completed auth event.
function isProviderAuthStatus(value: unknown): value is ProviderAuthStatus {
  const record = asRecord(value);
  if (record === null) return false;
  if (record.status === "authenticated") {
    return isNullableString(record.label) && isNullableString(record.account);
  }
  if (record.status === "unauthenticated" || record.status === "unknown") {
    return isNullableString(record.detail);
  }
  return false;
}

// Validates an incoming `pamu://antigravity-auth-event` payload.
export function isAntigravityAuthEvent(
  value: unknown,
): value is AntigravityAuthEvent {
  const payload = asRecord(value);
  if (payload === null || typeof payload.instanceId !== "string") return false;
  switch (payload.type) {
    case "started":
    case "cancelled":
      return true;
    case "authUrl":
      return typeof payload.url === "string";
    case "hint":
      return (
        typeof payload.code === "string" && typeof payload.message === "string"
      );
    case "completed":
      return isProviderAuthStatus(payload.auth);
    case "failed":
      return typeof payload.reason === "string";
    default:
      return false;
  }
}
