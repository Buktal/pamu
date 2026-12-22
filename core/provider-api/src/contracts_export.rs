//! Deterministic TypeScript contract exporter for `pamu-provider-api`.
//! Calls `TS::export` per type into `packages/contracts/provider.ts` (never `export_all`)
//! so cross-crate workspace test runs never truncate sibling contract files.

#![allow(clippy::too_many_lines)]

use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

use ts_rs::{Config, TS};

use crate::{
    AcpAuthMethodInfo, AcpAuthMethodKind, AcpDistributionKind, AcpInstanceConfig, AcpSourceKind,
    AntigravityAuthEvent, AntigravityAuthMethod, AntigravityInstanceConfig, CONTRACTS_FILE,
    ClaudeInstanceConfig, CodexInstanceConfig, CompactionTrigger, ContextUsage, CostConfidence,
    CreateExternalMcpServerInput, CreateProviderInstanceInput, ExecutionPlan,
    ExternalMcpAuthConfig, ExternalMcpAuthPatch, ExternalMcpHeaderEntry, ExternalMcpHeaderPatch,
    ExternalMcpRemoteTransportConfig, ExternalMcpRemoteTransportInput, ExternalMcpServerConfig,
    ExternalMcpTransportConfig, ExternalMcpTransportInput, ExternalMcpTransportKind,
    ExternalSessionLockStatus, FailureCategory, FailureDetail, Interaction, InteractionOption,
    InteractionReply, InteractionRequest, ModelInfo, NativeSessionListPage, NativeSessionSummary,
    OpenCodeInstanceConfig, PermissionMode, PiInstanceConfig, PlanStep, PlanStepStatus,
    ProviderAccentColor, ProviderAuthStatus, ProviderCapabilities, ProviderCatalog,
    ProviderCatalogSnapshot, ProviderCommand, ProviderDescription, ProviderDiagnosticItem,
    ProviderDiagnosticSeverity, ProviderDriverConfig, ProviderDriverKind, ProviderEnvVarEntry,
    ProviderEnvVarPatch, ProviderEvent, ProviderFailure, ProviderInstanceConfig,
    ProviderLaunchSpec, ProviderNotice, ProviderStatus, ProviderUnavailableKind, Question,
    QuestionAnswer, QuestionTextFormat, QuotaWindowSlot, SecretFieldPatch, SlashCommandInfo,
    SlashCommandSource, SubagentItemDelta, SubagentItemKind, SubagentLifecycleUpdate,
    SubagentOrigin, SubagentStatus, ToolCallStatus, ToolKind, TurnAttachmentDelivery,
    TurnAttachmentMeta, TurnAttachmentSource, TurnInput, TurnStatus, TurnUsageReport,
    UpdateExternalMcpServerInput, UpdateProviderInstanceInput, WorkspaceReference,
    WorkspaceReferenceKind,
};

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

/// Counts `#[ts(export_to = CONTRACTS_FILE)]` annotations in `src/` to catch unregistered TS types.
fn count_declared_ts_exports(src_dir: &Path) -> usize {
    let mut files = Vec::new();
    collect_rust_sources(src_dir, &mut files);
    files
        .into_iter()
        .filter(|path| path.file_name().and_then(|n| n.to_str()) != Some("contracts_export.rs"))
        .map(|path| {
            fs::read_to_string(path)
                .unwrap_or_default()
                .matches("export_to = CONTRACTS_FILE")
                .count()
        })
        .sum()
}

/// Exports all shared provider contract types deterministically into `packages/contracts/provider.ts`
/// and verifies every annotated type in `core/provider-api/src/` is present without duplicates.
#[test]
fn export_bindings() {
    let cfg = Config::from_env();

    macro_rules! export_all_provider_types {
        ($($ty:ty),+ $(,)?) => {{
            let mut exported_names = BTreeSet::new();
            $(
                <$ty>::export(&cfg).expect(concat!("export ", stringify!($ty)));
                assert!(
                    exported_names.insert(<$ty>::name(&cfg)),
                    "duplicate TS export name: {}",
                    <$ty>::name(&cfg)
                );
            )+
            exported_names
        }};
    }

    let exported = export_all_provider_types![
        AcpAuthMethodInfo,
        AcpAuthMethodKind,
        AcpDistributionKind,
        AcpInstanceConfig,
        AcpSourceKind,
        AntigravityAuthEvent,
        AntigravityAuthMethod,
        AntigravityInstanceConfig,
        ClaudeInstanceConfig,
        CodexInstanceConfig,
        CompactionTrigger,
        ContextUsage,
        CostConfidence,
        CreateExternalMcpServerInput,
        CreateProviderInstanceInput,
        ExecutionPlan,
        ExternalMcpAuthConfig,
        ExternalMcpAuthPatch,
        ExternalMcpHeaderEntry,
        ExternalMcpHeaderPatch,
        ExternalMcpRemoteTransportConfig,
        ExternalMcpRemoteTransportInput,
        ExternalMcpServerConfig,
        ExternalMcpTransportConfig,
        ExternalMcpTransportInput,
        ExternalMcpTransportKind,
        ExternalSessionLockStatus,
        FailureCategory,
        FailureDetail,
        Interaction,
        InteractionOption,
        InteractionReply,
        InteractionRequest,
        ModelInfo,
        NativeSessionListPage,
        NativeSessionSummary,
        OpenCodeInstanceConfig,
        PermissionMode,
        PiInstanceConfig,
        PlanStep,
        PlanStepStatus,
        ProviderAccentColor,
        ProviderAuthStatus,
        ProviderCapabilities,
        ProviderCatalog,
        ProviderCatalogSnapshot,
        ProviderCommand,
        ProviderDescription,
        ProviderDiagnosticItem,
        ProviderDiagnosticSeverity,
        ProviderDriverConfig,
        ProviderDriverKind,
        ProviderEnvVarEntry,
        ProviderEnvVarPatch,
        ProviderEvent,
        ProviderFailure,
        ProviderInstanceConfig,
        ProviderLaunchSpec,
        ProviderNotice,
        ProviderStatus,
        ProviderUnavailableKind,
        Question,
        QuestionAnswer,
        QuestionTextFormat,
        QuotaWindowSlot,
        SecretFieldPatch,
        SlashCommandInfo,
        SlashCommandSource,
        SubagentItemDelta,
        SubagentItemKind,
        SubagentLifecycleUpdate,
        SubagentOrigin,
        SubagentStatus,
        ToolCallStatus,
        ToolKind,
        TurnAttachmentDelivery,
        TurnAttachmentMeta,
        TurnAttachmentSource,
        TurnInput,
        TurnStatus,
        TurnUsageReport,
        UpdateExternalMcpServerInput,
        UpdateProviderInstanceInput,
        WorkspaceReference,
        WorkspaceReferenceKind,
    ];

    let declared_count =
        count_declared_ts_exports(Path::new(env!("CARGO_MANIFEST_DIR")).join("src").as_path());
    assert_eq!(
        exported.len(),
        declared_count,
        "every #[ts(export_to = CONTRACTS_FILE)] type in pamu-provider-api must be registered in export_bindings"
    );

    let output_path = cfg.out_dir().join(CONTRACTS_FILE);
    let content = fs::read_to_string(&output_path).expect("read generated provider.ts");
    for name in &exported {
        assert!(
            content.contains(&format!("export type {name} =")),
            "missing exported declaration for {name} in {}",
            output_path.display()
        );
    }
}
