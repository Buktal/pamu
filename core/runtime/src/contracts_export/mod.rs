//! Deterministic TypeScript contract and constant exporter for `pamu-agent-runtime`.
//! Calls `TS::export` per type into `packages/contracts/runtime.ts` and `packages/contracts/host.ts`
//! (never `export_all`) and generates `packages/contracts/constants.ts` from Rust single sources
//! so cross-crate workspace test runs never truncate sibling contract files.

mod constants;

use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

use ts_rs::{Config, TS};

use self::constants::render_constants_ts;
use crate::{
    ExecutionRoot,
    attachments::{StageAttachmentInput, StagedAttachment},
    checkpoints::{
        ActiveCheckpointRestoreSummary, CheckpointDiffMode, CheckpointDiffRequest,
        CheckpointDiffResult, CheckpointFileChangeKind, CheckpointFileSummary,
        CheckpointRestoreBlockedReason, CheckpointRestoreFileClassification,
        CheckpointRestoreFileReason, CheckpointRestorePreview, CheckpointRestorePreviewFile,
        CheckpointRestoreScope, CheckpointRestoreTxStatus, CheckpointStatus,
        InterruptedCheckpointRestore, PreviewCheckpointRestoreRequest, RestoreCheckpointRequest,
        RestoreCheckpointResult, RollbackInterruptedRestoreResult, TurnCheckpointSummary,
    },
    diagnostics_bundle::{
        DiagnosticBundleExportResult, DiagnosticBundleFileEntry, DiagnosticBundleFileExcerpt,
        DiagnosticBundlePreview, DiagnosticBundleRedactionSummary, DiagnosticBundleTimeRange,
    },
    export::{ExportedThreadContent, ThreadExportFormat, ThreadExportResult},
    extensions::{
        ExtensionDiscoveryDiagnostic, GetWorkspaceExtensionsRequest,
        GrantWorkspaceExtensionTrustRequest, McpConflictState, McpFailureDiagnostic,
        McpFailureKind, McpFailureStage, McpProbeResult, McpServerSource, McpServerState,
        McpServerStatus, McpToolSummary, ProbeExternalMcpRequest, ProjectRuleEffectiveness,
        ProjectRuleEntry, ProjectRuleScope, RevokeWorkspaceExtensionTrustRequest,
        SetWorkspaceExtensionOverrideRequest, SkillEntry, SkillScope, TrustWorkspaceExtensionItem,
        WorkspaceExtensionKind, WorkspaceExtensionOverride, WorkspaceExtensionTrustRecord,
        WorkspaceExtensionTrustStatus, WorkspaceExtensionsSnapshot, WorkspaceNativeConfigNotice,
    },
    git::{
        GitBranchListResult, GitBranchMutationKind, GitBranchMutationResult, GitChangeEntry,
        GitChangeKind, GitChangedEvent, GitCommitRequest, GitCommitResult, GitDiffResult,
        GitDiffScope, GitLocalBranch, GitOperationInProgress, GitStatusSnapshot, GitStatusSummary,
        GitUnavailableReason,
    },
    host_contracts::{
        AcpAuthenticateRequest, AcpAuthenticateResult, AcpRegistryBinaryDist,
        AcpRegistryDistribution, AcpRegistryEntry, AcpRegistryNpxDist, AcpRegistryUvxDist,
        AcpTerminalAuthCommand, AntigravityAuthEventPayload, AntigravityLoginStartResult,
        BuiltinDriver, CommandFailureCode, CommandFailureEnvelope, DataExportResult,
        DatabaseRestoreRequest, DatabaseRestoreResult, DesktopSettings, DesktopSettingsPatch,
        DetectedCliLocation, HOST_CONTRACTS_FILE, HostInfo, HostPlatform, InstallAction,
        InstallExecutionPreview, InstallPlan, InstallPrerequisiteCheck, InstallSourceKind,
        InstallStage, InstallTaskHandle, InstallTaskSummary, InstallationConflictSummary,
        InstallerSnapshot, LanguagePreference, LocalStorageOverview, ManagedWorktreeRootsInfo,
        ManualUpdateGuidance, MarketplaceAgentEntry, MarketplaceCatalogSnapshot, MarketplaceOrigin,
        MarketplaceVersionState, MenuAction, PreUninstallCleanupRequest, PreUninstallCleanupResult,
        ProviderAuthChangedEvent, ProviderDefaultsPatch, ProviderInstallProgressEvent,
        ProviderPathPatch, QuarantineFreshStartResult, QuickCleanupResult, QuickCleanupTarget,
        RecommendedInstallAction, StartupRecoveryState, StorageBucketSummary,
        StorageDirectoryCategory, ThemePreference, UiFailure, WindowState,
        updater::{
            DesktopUpdateDownloadProgress, DesktopUpdateErrorContext, DesktopUpdateInstallOutcome,
            DesktopUpdatePackagingKind, DesktopUpdateState, DesktopUpdateStatus,
        },
    },
    model::{
        ActiveInstallerTaskSummary, ActiveLocalGitWriteSummary, ActiveMcpToolCallSummary,
        ActiveTerminalSummary, ActiveTurnSummary, ArchivedThreadSort, ArchivedThreadsQuery,
        BatchDeleteThreadsResult, BatchThreadDeletePreview, CONTRACTS_FILE, CreateThread,
        DeleteThreadResult, HistoryPageDirection, LocalGitWriteKind, PendingInteractionKind,
        PendingInteractionSummary, ReconciledTurn, RuntimeExitSummary, StreamMessage, Thread,
        ThreadChange, ThreadDeletePreview, ThreadEvent, ThreadExecutionSettingsPatch,
        ThreadHistoryPage, ThreadSnapshot, Turn, TurnItem, TurnItemDeltaField, TurnItemDetail,
        TurnQueueSummary, UnsavedFileBufferSummary, Workspace,
    },
    pull_requests::{
        ActiveGitDeliverySummary, BranchPullRequestStatus, BranchPullRequestStatusRequest,
        CreatePullRequestOutcome, CreatePullRequestRequest, CreatePullRequestResult,
        GitDeliveryKind, GitPushBranchRequest, GitPushBranchResult, GitPushCommitSummary,
        GitPushFailureKind, GitPushPreview, GitPushPreviewRequest, PreparePullRequestRequest,
        PreparePullRequestResult, PullRequestCheck, PullRequestCheckGroup, PullRequestCheckStatus,
        PullRequestChecksState, PullRequestForgeKind, PullRequestLinkSource,
        PullRequestLinkedThread, PullRequestLinkedThreadsRequest, PullRequestMergeability,
        PullRequestReviewDecision, PullRequestReviewer, PullRequestReviewerState,
        PullRequestSnapshot, PullRequestState, PullRequestUnavailableReason, ThreadPullRequestLink,
    },
    runtime::{StorageQuotaLevel, StorageQuotaStatus},
    session_ops::{
        ActiveCompactionSummary, CancelSubagentRequest, CommitProviderSwitchRequest,
        CommitProviderSwitchResult, CompactThreadRequest, CompactThreadResult, CompactionStatus,
        ContextHandoffDeliveryMode, ContextHandoffDeliveryStatus, ContextHandoffStrategy,
        ForkThreadRequest, ForkThreadResult, ForkThreadTarget, ImportNativeSessionItem,
        ImportNativeSessionOutcome, ImportNativeSessionOutcomeKind, ImportNativeSessionsRequest,
        ImportNativeSessionsResult, ListNativeSessionsRequest, ListNativeSessionsResult,
        ListThreadSubagentsResult, NativeSessionImportCandidate, ProviderSwitchPreview,
        ProviderSwitchPreviewRequest, SessionBindingOrigin, SubagentDetailItem,
        ThreadContextHandoffRecord, ThreadSessionBinding, ThreadSubagentDetail,
        ThreadSubagentSummary, TurnKind,
    },
    storage::{
        DatabaseBackupEntry, DatabaseBackupReason, RuntimeDiskFullStatus, StorageFailureKind,
        StorageOpenFailure, ThreadSearchHit, ThreadSearchMatchKind, ThreadSearchMode,
        ThreadSearchQuery, ThreadSearchResponse,
    },
    terminal::{
        CreateTerminalInput, TerminalSessionInfo, TerminalShellInfo, TerminalShellSource,
        TerminalSnapshot, TerminalStatus, TerminalStreamEvent,
    },
    usage::{
        ExternalScanStatus, PricingSyncStatus, ProviderRuntimeStatusItem, QuotaWindowSlot,
        RuntimeInstanceFailureSummary, RuntimeStatusSnapshot, ThreadUsageSummary, UsageCostSummary,
        UsageDailyPoint, UsageDashboardQuery, UsageDashboardSnapshot, UsageDateRange,
        UsageHeatmapDay, UsageModelBreakdown, UsageOriginFilter, UsageProviderBreakdown,
        UsageResetResult, UsageSummary, UsageThreadBreakdown, UsageTokenBuckets,
    },
    workspace_files::{
        WorkspaceDirectoriesChangedEvent, WorkspaceDirectoryEntry, WorkspaceDirectoryListing,
        WorkspaceFileConflictDiskContent, WorkspaceFileEntry, WorkspaceFilePathChangeReason,
        WorkspaceFilePreview, WorkspaceFileSearchResponse, WorkspaceFileWriteResult,
        WorkspaceLineEnding, WorkspaceReferenceIssue, WorkspaceReferenceValidation,
        WriteWorkspaceFileRequest,
    },
    worktrees::{
        ActiveWorktreeCreationSummary, CreateManagedWorktreeRequest, CreateManagedWorktreeResult,
        DeleteThreadOptions, ExclusiveWorktreeDeletePreview, ManagedWorktreeHealth,
        ManagedWorktreeInfo, ManagedWorktreeListResult, ManagedWorktreeThreadRef,
        PruneManagedWorktreesResult, RebuildThreadWorktreeResult, RemoveManagedWorktreeRequest,
        RemoveManagedWorktreeResult, RemoveManagedWorktreeStatus, ThreadWorktreeStrategy,
        WorktreeCreationPhase, WorktreeCreationProgressEvent, WorktreeCreationRecord,
        WorktreeDirtySummary, WorktreeRemovalBlocker, WorktreeRemovalBlockerKind,
        WorktreeStartHead, WorktreeStartRefsResult,
    },
};

const CONSTANTS_FILE: &str = "constants.ts";

/// Collects all `.rs` source files recursively under `dir`.
fn collect_rust_sources(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_rust_sources(&path, out);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}

/// Counts occurrences of `pattern` across all `.rs` files in `src_dir` excluding `contracts_export/`.
fn count_ts_annotations(src_dir: &Path, pattern: &str) -> usize {
    let mut files = Vec::new();
    collect_rust_sources(src_dir, &mut files);
    files
        .into_iter()
        .filter(|path| {
            !path
                .components()
                .any(|c| c.as_os_str() == "contracts_export")
        })
        .map(|path| {
            fs::read_to_string(path)
                .unwrap_or_default()
                .matches(pattern)
                .count()
        })
        .sum()
}

/// Exports every listed type through `cfg` into its output directory and inserts their TS names.
macro_rules! export_types_into {
    ($cfg:expr, $set:expr, $($ty:ty),+ $(,)?) => {{
        $(
            <$ty>::export($cfg).expect(concat!("export ", stringify!($ty)));
            assert!(
                $set.insert(<$ty>::name($cfg)),
                "duplicate TS export name: {}",
                <$ty>::name($cfg)
            );
        )+
    }};
}

/// Exports core thread, workspace, checkpoint, Git, and PR DTOs into `runtime.ts`.
fn export_core_runtime_types(cfg: &Config, names: &mut BTreeSet<String>) {
    export_types_into![
        cfg,
        names,
        ActiveCheckpointRestoreSummary,
        ActiveGitDeliverySummary,
        ActiveInstallerTaskSummary,
        ActiveLocalGitWriteSummary,
        ActiveMcpToolCallSummary,
        ActiveTerminalSummary,
        ActiveTurnSummary,
        ActiveWorktreeCreationSummary,
        LocalGitWriteKind,
        ArchivedThreadSort,
        ArchivedThreadsQuery,
        BatchDeleteThreadsResult,
        BatchThreadDeletePreview,
        BranchPullRequestStatus,
        BranchPullRequestStatusRequest,
        CheckpointDiffMode,
        CheckpointDiffRequest,
        CheckpointDiffResult,
        CheckpointFileChangeKind,
        CheckpointFileSummary,
        CheckpointRestoreBlockedReason,
        CheckpointRestoreFileClassification,
        CheckpointRestoreFileReason,
        CheckpointRestorePreview,
        CheckpointRestorePreviewFile,
        CheckpointRestoreScope,
        CheckpointRestoreTxStatus,
        CheckpointStatus,
        CreateManagedWorktreeRequest,
        CreateManagedWorktreeResult,
        CreatePullRequestOutcome,
        CreatePullRequestRequest,
        CreatePullRequestResult,
        CreateTerminalInput,
        CreateThread,
        DeleteThreadOptions,
        DeleteThreadResult,
        DesktopUpdateDownloadProgress,
        DesktopUpdateErrorContext,
        DesktopUpdateInstallOutcome,
        DesktopUpdatePackagingKind,
        DesktopUpdateState,
        DesktopUpdateStatus,
        DiagnosticBundleExportResult,
        DiagnosticBundleFileEntry,
        DiagnosticBundleFileExcerpt,
        DiagnosticBundlePreview,
        DiagnosticBundleRedactionSummary,
        DiagnosticBundleTimeRange,
        ExclusiveWorktreeDeletePreview,
        ExecutionRoot,
        ExportedThreadContent,
        GitBranchListResult,
        GitBranchMutationKind,
        GitBranchMutationResult,
        GitChangeEntry,
        GitChangeKind,
        GitChangedEvent,
        GitCommitRequest,
        GitCommitResult,
        GitDeliveryKind,
        GitDiffResult,
        GitDiffScope,
        GitLocalBranch,
        GitOperationInProgress,
        GitPushBranchRequest,
        GitPushBranchResult,
        GitPushCommitSummary,
        GitPushFailureKind,
        GitPushPreview,
        GitPushPreviewRequest,
        GitStatusSnapshot,
        GitStatusSummary,
        GitUnavailableReason,
        HistoryPageDirection,
        InterruptedCheckpointRestore,
        ManagedWorktreeHealth,
        ManagedWorktreeInfo,
        ManagedWorktreeListResult,
        ManagedWorktreeThreadRef,
        PendingInteractionKind,
        PendingInteractionSummary,
        PreparePullRequestRequest,
        PreparePullRequestResult,
        PreviewCheckpointRestoreRequest,
        PruneManagedWorktreesResult,
        PullRequestCheck,
        PullRequestCheckGroup,
        PullRequestCheckStatus,
        PullRequestChecksState,
        PullRequestForgeKind,
        PullRequestLinkSource,
        PullRequestLinkedThread,
        PullRequestLinkedThreadsRequest,
        PullRequestMergeability,
        PullRequestReviewDecision,
        PullRequestReviewer,
        PullRequestReviewerState,
        PullRequestSnapshot,
        PullRequestState,
        PullRequestUnavailableReason,
    ];
}

/// Exports remaining runtime stream, terminal, search, workspace-file, and worktree DTOs into `runtime.ts`.
fn export_secondary_runtime_types(cfg: &Config, names: &mut BTreeSet<String>) {
    export_types_into![
        cfg,
        names,
        RebuildThreadWorktreeResult,
        ReconciledTurn,
        RemoveManagedWorktreeRequest,
        RemoveManagedWorktreeResult,
        RemoveManagedWorktreeStatus,
        RestoreCheckpointRequest,
        RestoreCheckpointResult,
        RollbackInterruptedRestoreResult,
        DatabaseBackupEntry,
        DatabaseBackupReason,
        RuntimeDiskFullStatus,
        RuntimeExitSummary,
        StorageFailureKind,
        StorageOpenFailure,
        StageAttachmentInput,
        StagedAttachment,
        StorageQuotaLevel,
        StorageQuotaStatus,
        StreamMessage,
        TerminalSessionInfo,
        TerminalShellInfo,
        TerminalShellSource,
        TerminalSnapshot,
        TerminalStatus,
        TerminalStreamEvent,
        Thread,
        ThreadChange,
        ThreadDeletePreview,
        ThreadEvent,
        ThreadExecutionSettingsPatch,
        ThreadExportFormat,
        ThreadExportResult,
        ThreadHistoryPage,
        ThreadPullRequestLink,
        ThreadSearchHit,
        ThreadSearchMatchKind,
        ThreadSearchMode,
        ThreadSearchQuery,
        ThreadSearchResponse,
        ThreadSnapshot,
        ThreadWorktreeStrategy,
        Turn,
        TurnCheckpointSummary,
        TurnItem,
        TurnItemDeltaField,
        TurnItemDetail,
        TurnQueueSummary,
        UnsavedFileBufferSummary,
        Workspace,
        WorkspaceDirectoriesChangedEvent,
        WorkspaceDirectoryEntry,
        WorkspaceDirectoryListing,
        WorkspaceFileConflictDiskContent,
        WorkspaceFileEntry,
        WorkspaceFilePathChangeReason,
        WorkspaceFilePreview,
        WorkspaceFileSearchResponse,
        WorkspaceFileWriteResult,
        WorkspaceLineEnding,
        WorkspaceReferenceIssue,
        WorkspaceReferenceValidation,
        WorktreeCreationPhase,
        WorktreeCreationProgressEvent,
        WorktreeCreationRecord,
        WorktreeDirtySummary,
        WorktreeRemovalBlocker,
        WorktreeRemovalBlockerKind,
        WorktreeStartHead,
        WorktreeStartRefsResult,
        WriteWorkspaceFileRequest,
    ];
}

/// Exports native session operation DTOs into `runtime.ts`.
fn export_session_ops_types(cfg: &Config, names: &mut BTreeSet<String>) {
    export_types_into![
        cfg,
        names,
        ActiveCompactionSummary,
        CancelSubagentRequest,
        CommitProviderSwitchRequest,
        CommitProviderSwitchResult,
        CompactThreadRequest,
        CompactThreadResult,
        CompactionStatus,
        ContextHandoffDeliveryMode,
        ContextHandoffDeliveryStatus,
        ContextHandoffStrategy,
        ForkThreadRequest,
        ForkThreadResult,
        ForkThreadTarget,
        ImportNativeSessionItem,
        ImportNativeSessionOutcome,
        ImportNativeSessionOutcomeKind,
        ImportNativeSessionsRequest,
        ImportNativeSessionsResult,
        ListNativeSessionsRequest,
        ListNativeSessionsResult,
        ListThreadSubagentsResult,
        NativeSessionImportCandidate,
        ProviderSwitchPreview,
        ProviderSwitchPreviewRequest,
        SessionBindingOrigin,
        SubagentDetailItem,
        ThreadContextHandoffRecord,
        ThreadSessionBinding,
        ThreadSubagentDetail,
        ThreadSubagentSummary,
        TurnKind,
    ];
}

/// Exports workspace extension, trust, rule/skill, and external MCP DTOs into `runtime.ts`.
fn export_extensions_types(cfg: &Config, names: &mut BTreeSet<String>) {
    export_types_into![
        cfg,
        names,
        ExtensionDiscoveryDiagnostic,
        GetWorkspaceExtensionsRequest,
        GrantWorkspaceExtensionTrustRequest,
        McpConflictState,
        McpFailureDiagnostic,
        McpFailureKind,
        McpFailureStage,
        McpProbeResult,
        McpServerSource,
        McpServerState,
        McpServerStatus,
        McpToolSummary,
        ProbeExternalMcpRequest,
        ProjectRuleEffectiveness,
        ProjectRuleEntry,
        ProjectRuleScope,
        RevokeWorkspaceExtensionTrustRequest,
        SetWorkspaceExtensionOverrideRequest,
        SkillEntry,
        SkillScope,
        TrustWorkspaceExtensionItem,
        WorkspaceExtensionKind,
        WorkspaceExtensionOverride,
        WorkspaceExtensionTrustRecord,
        WorkspaceExtensionTrustStatus,
        WorkspaceExtensionsSnapshot,
        WorkspaceNativeConfigNotice,
    ];
}

/// Exports usage telemetry and runtime status DTOs into `runtime.ts`.
fn export_usage_types(cfg: &Config, names: &mut BTreeSet<String>) {
    export_types_into![
        cfg,
        names,
        ExternalScanStatus,
        PricingSyncStatus,
        ProviderRuntimeStatusItem,
        QuotaWindowSlot,
        RuntimeInstanceFailureSummary,
        RuntimeStatusSnapshot,
        ThreadUsageSummary,
        UsageCostSummary,
        UsageDailyPoint,
        UsageDashboardQuery,
        UsageDashboardSnapshot,
        UsageDateRange,
        UsageHeatmapDay,
        UsageModelBreakdown,
        UsageOriginFilter,
        UsageProviderBreakdown,
        UsageResetResult,
        UsageSummary,
        UsageThreadBreakdown,
        UsageTokenBuckets,
    ];
}

/// Exports all desktop host DTOs into `host.ts` and returns their TS names.
fn export_host_types(cfg: &Config) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    export_types_into![
        cfg,
        names,
        AcpAuthenticateRequest,
        AcpAuthenticateResult,
        AcpRegistryBinaryDist,
        AcpRegistryDistribution,
        AcpRegistryEntry,
        AcpRegistryNpxDist,
        AcpRegistryUvxDist,
        AcpTerminalAuthCommand,
        AntigravityAuthEventPayload,
        AntigravityLoginStartResult,
        BuiltinDriver,
        CommandFailureCode,
        CommandFailureEnvelope,
        DataExportResult,
        DatabaseRestoreRequest,
        DatabaseRestoreResult,
        DesktopSettings,
        DesktopSettingsPatch,
        DetectedCliLocation,
        HostInfo,
        HostPlatform,
        InstallAction,
        InstallExecutionPreview,
        InstallPlan,
        InstallPrerequisiteCheck,
        InstallSourceKind,
        InstallStage,
        InstallTaskHandle,
        InstallTaskSummary,
        InstallationConflictSummary,
        InstallerSnapshot,
        LanguagePreference,
        LocalStorageOverview,
        ManagedWorktreeRootsInfo,
        ManualUpdateGuidance,
        MarketplaceAgentEntry,
        MarketplaceCatalogSnapshot,
        MarketplaceOrigin,
        MarketplaceVersionState,
        MenuAction,
        PreUninstallCleanupRequest,
        PreUninstallCleanupResult,
        ProviderAuthChangedEvent,
        ProviderDefaultsPatch,
        ProviderInstallProgressEvent,
        ProviderPathPatch,
        QuarantineFreshStartResult,
        QuickCleanupResult,
        QuickCleanupTarget,
        RecommendedInstallAction,
        StartupRecoveryState,
        StorageBucketSummary,
        StorageDirectoryCategory,
        ThemePreference,
        UiFailure,
        WindowState,
    ];
    names
}

/// Collects the names of every type exported by the generated `provider.ts` shared contract.
fn provider_exported_type_names(out_dir: &Path) -> Vec<String> {
    let provider_ts =
        fs::read_to_string(out_dir.join("provider.ts")).expect("read generated provider.ts");
    provider_ts
        .lines()
        .filter_map(|line| {
            line.strip_prefix("export type ")
                .or_else(|| line.strip_prefix("export interface "))
        })
        .filter_map(|rest| rest.split([' ', '=']).next())
        .map(str::to_owned)
        .collect()
}

/// Exports all runtime DTOs (`runtime.ts`), desktop host DTOs (`host.ts`), and shared constants
/// (`constants.ts`), then verifies completeness and cross-crate import separation.
#[test]
fn export_bindings() {
    let cfg = Config::from_env();
    let out_dir = cfg.out_dir();
    fs::create_dir_all(out_dir).expect("create contract output directory");
    let mut runtime_exported = BTreeSet::new();
    export_core_runtime_types(&cfg, &mut runtime_exported);
    export_secondary_runtime_types(&cfg, &mut runtime_exported);
    export_session_ops_types(&cfg, &mut runtime_exported);
    export_extensions_types(&cfg, &mut runtime_exported);
    export_usage_types(&cfg, &mut runtime_exported);
    let host_exported = export_host_types(&cfg);
    fs::write(out_dir.join(CONSTANTS_FILE), render_constants_ts())
        .expect("write generated constants.ts");

    let src_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    assert_eq!(
        runtime_exported.len(),
        count_ts_annotations(&src_dir, "export_to = CONTRACTS_FILE"),
        "every #[ts(export_to = CONTRACTS_FILE)] type in core/runtime/src must be registered in export_bindings"
    );
    assert_eq!(
        host_exported.len(),
        count_ts_annotations(&src_dir, "export_to = HOST_CONTRACTS_FILE"),
        "every #[ts(export_to = HOST_CONTRACTS_FILE)] type in core/runtime/src must be registered in export_bindings"
    );
    let runtime_ts = fs::read_to_string(out_dir.join(CONTRACTS_FILE)).expect("read runtime.ts");
    let host_ts = fs::read_to_string(out_dir.join(HOST_CONTRACTS_FILE)).expect("read host.ts");
    for (file, ts, names) in [
        ("runtime.ts", &runtime_ts, &runtime_exported),
        ("host.ts", &host_ts, &host_exported),
    ] {
        for name in names {
            assert!(
                ts.contains(&format!("export type {name} =")),
                "missing exported declaration for {name} in {file}"
            );
        }
    }

    for (file, ts) in [("runtime.ts", &runtime_ts), ("host.ts", &host_ts)] {
        assert!(
            ts.contains("from \"./provider\""),
            "{file} must import shared provider types from ./provider"
        );
    }
    let provider_names = provider_exported_type_names(out_dir);
    assert!(
        !provider_names.is_empty(),
        "provider.ts must export shared provider types"
    );
    for (file, ts) in [("runtime.ts", &runtime_ts), ("host.ts", &host_ts)] {
        for name in &provider_names {
            assert!(
                !ts.contains(&format!("export type {name} ="))
                    && !ts.contains(&format!("export type {name}<")),
                "{file} must not re-declare provider type {name}; import it from ./provider"
            );
        }
    }
}

/// Verifies double-option patch DTOs distinguish omitted keys, explicit JSON `null`, and string values.
#[test]
fn double_option_patches_preserve_omitted_vs_null_semantics() {
    let omitted: ThreadExecutionSettingsPatch = serde_json::from_str("{}").unwrap();
    assert_eq!(omitted.permission_mode, None);
    assert_eq!(omitted.model_id, None);
    assert_eq!(omitted.reasoning_effort, None);

    let cleared: ThreadExecutionSettingsPatch =
        serde_json::from_str(r#"{"modelId": null, "reasoningEffort": "high"}"#).unwrap();
    assert_eq!(cleared.model_id, Some(None));
    assert_eq!(cleared.reasoning_effort, Some(Some("high".to_string())));

    let settings_omitted: DesktopSettingsPatch = serde_json::from_str("{}").unwrap();
    assert_eq!(settings_omitted.terminal_shell, None);

    let settings_cleared: DesktopSettingsPatch =
        serde_json::from_str(r#"{"terminalShell": null}"#).unwrap();
    assert_eq!(settings_cleared.terminal_shell, Some(None));

    let defaults_cleared: ProviderDefaultsPatch =
        serde_json::from_str(r#"{"provider": "codex", "lastModelId": null}"#).unwrap();
    assert_eq!(defaults_cleared.last_model_id, Some(None));
    assert_eq!(defaults_cleared.last_reasoning_effort, None);
}

/// Verifies wire JSON serialization format for desktop host enums and tagged events.
#[test]
fn host_contract_wire_formats_match_frontend_protocol() {
    assert_eq!(
        serde_json::to_string(&HostPlatform::Macos).unwrap(),
        r#""macos""#
    );
    assert_eq!(
        serde_json::to_string(&MenuAction::OpenSettings).unwrap(),
        r#""open-settings""#
    );
    assert_eq!(
        serde_json::to_string(&UiFailure::UnhandledRejection).unwrap(),
        r#""unhandled_rejection""#
    );
    assert_eq!(
        serde_json::to_string(&BuiltinDriver::OpenCode).unwrap(),
        r#""opencode""#
    );

    let auth_event = AntigravityAuthEventPayload::AuthUrl {
        instance_id: "ag-1".into(),
        url: "https://accounts.google.com/o/oauth2/auth".into(),
    };
    let value = serde_json::to_value(&auth_event).unwrap();
    assert_eq!(value["type"], "authUrl");
    assert_eq!(value["instanceId"], "ag-1");
    assert_eq!(value["url"], "https://accounts.google.com/o/oauth2/auth");

    let mut seen_codes = BTreeSet::new();
    for code in CommandFailureCode::ALL {
        let wire = serde_json::to_value(code).unwrap();
        assert_eq!(wire.as_str(), Some(code.as_str()));
        assert!(
            seen_codes.insert(code.as_str()),
            "duplicate CommandFailureCode wire value: {}",
            code.as_str()
        );
    }

    let envelope = CommandFailureEnvelope {
        code: CommandFailureCode::GitWriteLeaseBusy,
        error_id: "550e8400-e29b-41d4-a716-446655440000".into(),
        message: "当前工作区有正在执行的 Agent 写入轮次，暂不可执行 Git 写操作".into(),
    };
    let env_json = serde_json::to_value(&envelope).unwrap();
    assert_eq!(env_json["code"], "git_write_lease_busy");
    assert_eq!(env_json["errorId"], "550e8400-e29b-41d4-a716-446655440000");
}
