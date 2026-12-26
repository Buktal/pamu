//! Per-session external MCP resolution, env expansion, failure isolation, and Fail-Closed
//! workspace trust policy assembly with TOCTOU disabled/revoked server filtering.

use std::{collections::BTreeSet, path::PathBuf};

use pamu_provider_api::{
    ExternalMcpServerConfig, ExternalMcpTransportKind, ProviderNotice, ResolvedExternalMcpServer,
    WorkspaceSessionTrustPolicy, compute_external_mcp_fingerprint,
};
use uuid::Uuid;

use crate::{
    extensions::{
        WorkspaceExtensionKind, WorkspaceExtensionOverride, WorkspaceExtensionTrustRecord,
        WorkspaceExtensionTrustStatus, WorkspaceMcpDeclaration,
        discover_workspace_mcp_declarations, evaluate_declaration_trust_status,
        mcp_probe::probe::{expand_server_for_connect, resolve_server_for_connect},
    },
    model::Thread,
};

use super::ExtensionsCoordinator;

/// Workspace execution-root coordinates passed into per-server MCP session resolution.
#[derive(Clone, Copy)]
struct SessionMcpScope<'a> {
    workspace_id: Option<Uuid>,
    execution_root_key: &'a str,
}

/// Borrowed workspace MCP inputs grouped to keep session resolution signatures concise.
struct WorkspaceSessionMcpInputs<'a> {
    declarations: &'a [WorkspaceMcpDeclaration],
    user_names: &'a BTreeSet<String>,
    trusts: &'a [WorkspaceExtensionTrustRecord],
    overrides: &'a [WorkspaceExtensionOverride],
}

/// Target external MCP server descriptor evaluated during session assembly.
struct SessionMcpTarget<'a> {
    server_id: &'a str,
    server_name: &'a str,
    transport_kind: ExternalMcpTransportKind,
    workspace_decl: Option<&'a WorkspaceMcpDeclaration>,
}

/// Resolved session-level external MCP payload alongside non-fatal exclusion notices.
#[derive(Default)]
pub(crate) struct PreparedSessionMcps {
    pub servers: Vec<ResolvedExternalMcpServer>,
    pub fingerprint: String,
    pub notices: Vec<ProviderNotice>,
}

impl ExtensionsCoordinator {
    /// Resolves authorized, hydrated, and env-expanded external MCP servers for direct native pass-through.
    pub(crate) async fn prepare_session_mcp_servers(&self, record: &Thread) -> PreparedSessionMcps {
        let user_configs = self.external_mcp_resolver.list_configs();
        let (trusts, overrides) = match self.load_session_mcp_policies(record.workspace_id).await {
            Some(pair) => pair,
            None => return PreparedSessionMcps::default(),
        };

        let canonical_exec = dunce::canonicalize(record.execution_root())
            .unwrap_or_else(|_| record.execution_root().to_path_buf());
        let execution_root_key =
            crate::workspace::normalize_identity_key(&canonical_exec.to_string_lossy());
        let exec_root = record.execution_root().to_path_buf();
        let discovered_ws =
            tokio::task::spawn_blocking(move || discover_workspace_mcp_declarations(&exec_root))
                .await
                .unwrap_or_default();

        let scope = SessionMcpScope {
            workspace_id: record.workspace_id,
            execution_root_key: &execution_root_key,
        };
        let mut servers = Vec::new();
        let mut notices = Vec::new();
        let user_names = self
            .resolve_user_session_mcps(scope, &user_configs, &overrides, &mut servers, &mut notices)
            .await;
        self.resolve_workspace_session_mcps(
            scope,
            WorkspaceSessionMcpInputs {
                declarations: &discovered_ws.declarations,
                user_names: &user_names,
                trusts: &trusts,
                overrides: &overrides,
            },
            &mut servers,
            &mut notices,
        )
        .await;

        let fingerprint = compute_external_mcp_fingerprint(&servers);
        PreparedSessionMcps {
            servers,
            fingerprint,
            notices,
        }
    }

    /// Loads workspace trust and override rows for session assembly, returning `None` on storage error (fail closed).
    async fn load_session_mcp_policies(
        &self,
        workspace_id: Option<Uuid>,
    ) -> Option<(
        Vec<WorkspaceExtensionTrustRecord>,
        Vec<WorkspaceExtensionOverride>,
    )> {
        let Some(ws_id) = workspace_id else {
            return Some((Vec::new(), Vec::new()));
        };
        self.store
            .read(move |store| {
                let trusts = store.list_workspace_extension_trusts(ws_id)?;
                let overrides = store.list_workspace_extension_overrides(ws_id)?;
                Ok((trusts, overrides))
            })
            .await
            .ok()
    }

    /// Resolves enabled user-level external MCP configs and returns their lowercase names for conflict shadowing.
    async fn resolve_user_session_mcps(
        &self,
        scope: SessionMcpScope<'_>,
        user_configs: &[ExternalMcpServerConfig],
        overrides: &[WorkspaceExtensionOverride],
        servers: &mut Vec<ResolvedExternalMcpServer>,
        notices: &mut Vec<ProviderNotice>,
    ) -> BTreeSet<String> {
        let mut user_names = BTreeSet::new();
        for cfg in user_configs {
            let effective_enabled = overrides
                .iter()
                .find(|e| {
                    e.extension_kind == WorkspaceExtensionKind::McpServer
                        && e.extension_key == cfg.id
                })
                .map_or(cfg.enabled, |e| e.is_enabled);
            user_names.insert(cfg.name.to_ascii_lowercase());
            if !effective_enabled {
                continue;
            }
            let target = SessionMcpTarget {
                server_id: &cfg.id,
                server_name: &cfg.name,
                transport_kind: cfg.transport.kind(),
                workspace_decl: None,
            };
            match self.resolve_single_session_mcp(scope, target).await {
                Ok(expanded) => servers.push(expanded),
                Err(notice) => notices.push(notice),
            }
        }
        user_names
    }

    /// Resolves trusted and enabled workspace `.mcp.json` declarations not shadowed by user configs.
    async fn resolve_workspace_session_mcps(
        &self,
        scope: SessionMcpScope<'_>,
        inputs: WorkspaceSessionMcpInputs<'_>,
        servers: &mut Vec<ResolvedExternalMcpServer>,
        notices: &mut Vec<ProviderNotice>,
    ) {
        for decl in inputs.declarations {
            if inputs.user_names.contains(&decl.name.to_ascii_lowercase()) {
                continue;
            }
            let trusted = evaluate_declaration_trust_status(
                inputs.trusts,
                WorkspaceExtensionKind::McpServer,
                &decl.name,
                &decl.declaration_digest,
            ) == WorkspaceExtensionTrustStatus::Trusted;
            let enabled = inputs
                .overrides
                .iter()
                .find(|e| {
                    e.extension_kind == WorkspaceExtensionKind::McpServer
                        && e.extension_key == decl.name
                })
                .is_none_or(|e| e.is_enabled);
            if !trusted || !enabled {
                continue;
            }
            let server_id = format!("workspace:{}", decl.name);
            let target = SessionMcpTarget {
                server_id: &server_id,
                server_name: &decl.name,
                transport_kind: decl.transport_kind,
                workspace_decl: Some(decl),
            };
            match self.resolve_single_session_mcp(scope, target).await {
                Ok(expanded) => servers.push(expanded),
                Err(notice) => notices.push(notice),
            }
        }
    }

    /// Hydrates and env-expands one external MCP server for session injection, isolating failures per server.
    async fn resolve_single_session_mcp(
        &self,
        scope: SessionMcpScope<'_>,
        target: SessionMcpTarget<'_>,
    ) -> Result<ResolvedExternalMcpServer, ProviderNotice> {
        let resolver = self.external_mcp_resolver.as_ref();
        let outcome = resolve_server_for_connect(target.server_id, target.workspace_decl, resolver)
            .and_then(|resolved| expand_server_for_connect(&resolved, resolver));
        match outcome {
            Ok(expanded) => {
                self.external_mcp_prober
                    .clear_stale_resolution_failure(scope.execution_root_key, target.server_id)
                    .await;
                Ok(expanded)
            }
            Err(diag) => {
                let detail = format!("{} ({})", diag.summary, diag.error_id);
                log::warn!(
                    target: "pamu::extensions",
                    "Excluding external MCP '{}' ({}) from session injection: {}",
                    target.server_id,
                    diag.error_id,
                    diag.summary
                );
                self.external_mcp_prober
                    .record_resolution_failure(
                        scope.workspace_id,
                        scope.execution_root_key.to_string(),
                        target.server_id,
                        target.server_name,
                        target.transport_kind,
                        diag,
                    )
                    .await;
                Err(ProviderNotice::ExternalMcpRegistrationFailed {
                    server_name: target.server_name.to_string(),
                    detail,
                })
            }
        }
    }
    /// Resolves Fail-Closed workspace extension trust policy off-lock via the pooled SQLite reader
    /// and a blocking digest task, filtering pre-prepared workspace MCP servers against fresh
    /// disabled/revoked names to close TOCTOU gaps.
    pub(crate) async fn resolve_workspace_trust_policy_with_mcps(
        &self,
        workspace_id: Option<Uuid>,
        execution_root: PathBuf,
        mut external_mcp_servers: Vec<ResolvedExternalMcpServer>,
        external_mcp_fingerprint: String,
    ) -> WorkspaceSessionTrustPolicy {
        let store_rows = match workspace_id {
            Some(ws_id) => self
                .store
                .read(move |store| {
                    let trusts = store.list_workspace_extension_trusts(ws_id)?;
                    let overrides = store.list_workspace_extension_overrides(ws_id)?;
                    Ok((trusts, overrides))
                })
                .await
                .ok(),
            None => Some((Vec::new(), Vec::new())),
        };
        let mut policy = tokio::task::spawn_blocking(move || match store_rows {
            Some((trusts, overrides)) => {
                crate::extensions::evaluate_workspace_session_trust_policy(
                    &execution_root,
                    Ok(&trusts),
                    Ok(&overrides),
                )
            }
            None => crate::extensions::evaluate_workspace_session_trust_policy(
                &execution_root,
                Err(()),
                Err(()),
            ),
        })
        .await
        .unwrap_or_default();
        let orig_len = external_mcp_servers.len();
        external_mcp_servers.retain(|server| {
            server.id.strip_prefix("workspace:").is_none_or(|name| {
                !policy
                    .disabled_workspace_mcp_names
                    .iter()
                    .any(|disabled| disabled == name)
            })
        });
        policy.external_mcp_fingerprint = if external_mcp_servers.len() != orig_len {
            compute_external_mcp_fingerprint(&external_mcp_servers)
        } else {
            external_mcp_fingerprint
        };
        policy.external_mcp_servers = external_mcp_servers;
        policy
    }
}
