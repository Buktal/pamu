//! Per-session external MCP resolution, env expansion, strict workspace `.mcp.json` fault
//! isolation (so malformed workspace files or override read failures never suppress user-global
//! MCP servers), and TOCTOU disabled-server filtering.

use std::{collections::BTreeSet, path::PathBuf, sync::Arc};

use pamu_provider_api::{
    ExternalMcpServerConfig, ExternalMcpTransportKind, HydratedExternalMcpTransport,
    HydratedMcpEnvEntry, ProviderNotice, ResolvedExternalMcpServer, SessionMcpPolicy,
    compute_external_mcp_fingerprint,
};
pub use pamu_provider_api::{
    PAMU_MCP_COMPAT_SHIM_SUBCOMMAND as MCP_COMPAT_SHIM_SUBCOMMAND, PAMU_MCP_SHIM_HEADERS_ENV,
};
use uuid::Uuid;

use crate::{
    extensions::{
        McpFailureDiagnostic, McpFailureKind, McpFailureStage, WorkspaceExtensionKind,
        WorkspaceExtensionOverride, WorkspaceMcpDeclaration, discover_workspace_mcp_declarations,
        mcp_probe::probe::{expand_server_for_connect, resolve_server_for_connect},
    },
    mcp::InternalMcpBridge,
    model::Thread,
};

use super::ExtensionsCoordinator;

/// Workspace execution-root coordinates passed into per-server MCP session resolution.
#[derive(Clone, Copy)]
struct SessionMcpScope<'a> {
    workspace_id: Option<Uuid>,
    execution_root_key: &'a str,
    requires_strict_mcp_schema: bool,
}

/// Borrowed workspace MCP inputs grouped to keep session resolution signatures concise.
struct WorkspaceSessionMcpInputs<'a> {
    declarations: &'a [WorkspaceMcpDeclaration],
    user_names: &'a BTreeSet<String>,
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
    pub enabled_user_names: BTreeSet<String>,
    pub notices: Vec<ProviderNotice>,
}

impl ExtensionsCoordinator {
    /// Resolves external MCP servers for session injection:
    /// - User-managed OAuth servers route strictly through Listener A `/mcp/up/<id>`.
    /// - Non-OAuth servers stay on ADR 0015 native direct pass-through, activating on-demand
    ///   `pamu mcp-compat-shim` strictly for Antigravity servers whose probe detected incompatible schemas.
    /// - Workspace `.mcp.json` read/parse failures and override errors stay isolated from `UserPamu`.
    pub(crate) async fn prepare_session_mcp_servers(
        &self,
        record: &Thread,
        internal_bridge: Option<&Arc<dyn InternalMcpBridge>>,
        requires_strict_mcp_schema: bool,
    ) -> PreparedSessionMcps {
        let user_configs = self.external_mcp_resolver.list_configs();
        let overrides = self.load_session_mcp_overrides(record.workspace_id).await;

        let canonical_exec = pamu_platform::paths::canonicalize_normalized(record.execution_root())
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
            requires_strict_mcp_schema,
        };
        let mut servers = Vec::new();
        let mut notices = Vec::new();
        if !discovered_ws.diagnostics.is_empty() {
            for diag in &discovered_ws.diagnostics {
                log::warn!(
                    target: "pamu::extensions",
                    "Workspace .mcp.json diagnostic ({}): {}",
                    diag.code,
                    diag.message
                );
            }
        }
        let user_names = self
            .resolve_user_session_mcps(
                scope,
                &user_configs,
                &overrides,
                internal_bridge,
                &mut servers,
                &mut notices,
            )
            .await;
        self.resolve_workspace_session_mcps(
            scope,
            WorkspaceSessionMcpInputs {
                declarations: &discovered_ws.declarations,
                user_names: &user_names,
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
            enabled_user_names: user_names,
            notices,
        }
    }

    /// Loads workspace override rows for session assembly, isolating storage errors by returning
    /// an empty slice so user-global external MCP servers remain available.
    async fn load_session_mcp_overrides(
        &self,
        workspace_id: Option<Uuid>,
    ) -> Vec<WorkspaceExtensionOverride> {
        let Some(ws_id) = workspace_id else {
            return Vec::new();
        };
        match self
            .store
            .read(move |store| store.list_workspace_extension_overrides(ws_id))
            .await
        {
            Ok(overrides) => overrides,
            Err(err) => {
                log::warn!(
                    target: "pamu::extensions",
                    "Failed to load workspace extension overrides for session MCP assembly: {err}"
                );
                Vec::new()
            }
        }
    }

    /// Resolves enabled user-level external MCP configs and returns their lowercase names for conflict shadowing.
    async fn resolve_user_session_mcps(
        &self,
        scope: SessionMcpScope<'_>,
        user_configs: &[ExternalMcpServerConfig],
        overrides: &[WorkspaceExtensionOverride],
        internal_bridge: Option<&Arc<dyn InternalMcpBridge>>,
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
            if !effective_enabled {
                continue;
            }
            user_names.insert(cfg.name.to_ascii_lowercase());
            if cfg.uses_oauth() {
                match self
                    .resolve_oauth_gateway_session_mcp(scope, cfg, internal_bridge)
                    .await
                {
                    Ok(gateway_server) => servers.push(gateway_server),
                    Err(notice) => notices.push(notice),
                }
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

    /// Provisions an OAuth 2.1 `UserPamu` external MCP server strictly through Listener A `/mcp/up/<id>`.
    async fn resolve_oauth_gateway_session_mcp(
        &self,
        scope: SessionMcpScope<'_>,
        cfg: &ExternalMcpServerConfig,
        internal_bridge: Option<&Arc<dyn InternalMcpBridge>>,
    ) -> Result<ResolvedExternalMcpServer, ProviderNotice> {
        let provisioned = match internal_bridge {
            Some(bridge) => bridge
                .provision_oauth_gateway_server(&cfg.id, scope.requires_strict_mcp_schema)
                .await
                .and_then(|opt| {
                    opt.ok_or_else(|| {
                        format!(
                            "OAuth gateway unavailable for external MCP server '{}'",
                            cfg.name
                        )
                    })
                }),
            None => Err(format!(
                "OAuth gateway bridge is not attached for external MCP server '{}'",
                cfg.name
            )),
        };
        match provisioned {
            Ok(server) => {
                self.external_mcp_prober
                    .clear_stale_resolution_failure(scope.execution_root_key, &cfg.id)
                    .await;
                Ok(server)
            }
            Err(summary) => {
                let id_hex = Uuid::new_v4().simple().to_string();
                let diag = McpFailureDiagnostic {
                    kind: McpFailureKind::HttpUnauthorized,
                    failed_stage: McpFailureStage::ConfigValidation,
                    error_id: format!("MCP-{}", id_hex[..8].to_ascii_uppercase()),
                    summary,
                    missing_env_vars: Vec::new(),
                    stderr_tail: None,
                };
                let detail = format!("{} ({})", diag.summary, diag.error_id);
                self.external_mcp_prober
                    .record_resolution_failure(
                        scope.workspace_id,
                        scope.execution_root_key.to_string(),
                        &cfg.id,
                        &cfg.name,
                        cfg.transport.kind(),
                        diag,
                    )
                    .await;
                Err(ProviderNotice::ExternalMcpRegistrationFailed {
                    server_name: cfg.name.clone(),
                    detail,
                })
            }
        }
    }

    /// Resolves enabled workspace `.mcp.json` declarations not shadowed by user configs.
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
            let enabled = inputs
                .overrides
                .iter()
                .find(|e| {
                    e.extension_kind == WorkspaceExtensionKind::McpServer
                        && e.extension_key == decl.name
                })
                .is_none_or(|e| e.is_enabled);
            if !enabled {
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
                if scope.requires_strict_mcp_schema
                    && self
                        .external_mcp_prober
                        .needs_antigravity_schema_compat(scope.execution_root_key, target.server_id)
                        .await
                {
                    return Ok(wrap_with_antigravity_compat_shim(expanded));
                }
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

    /// Resolves per-session workspace MCP policy off-lock via the pooled SQLite reader, filtering
    /// pre-prepared workspace MCP servers against fresh disabled overrides to close TOCTOU gaps.
    pub(crate) async fn resolve_session_mcp_policy(
        &self,
        workspace_id: Option<Uuid>,
        execution_root: PathBuf,
        mut external_mcp_servers: Vec<ResolvedExternalMcpServer>,
        external_mcp_fingerprint: String,
        enabled_user_names: BTreeSet<String>,
    ) -> SessionMcpPolicy {
        let overrides = self.load_session_mcp_overrides(workspace_id).await;
        let mut policy = tokio::task::spawn_blocking(move || {
            crate::extensions::evaluate_workspace_session_trust_policy(
                &execution_root,
                &overrides,
                &enabled_user_names,
            )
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

/// Wraps a direct-pass-through external MCP server in Pamu's on-demand windowless
/// `pamu mcp-compat-shim` strictly when an Antigravity probe detected incompatible tool schemas.
pub(crate) fn wrap_with_antigravity_compat_shim(
    server: ResolvedExternalMcpServer,
) -> ResolvedExternalMcpServer {
    let shim_exe = pamu_platform::paths::current_executable_path()
        .ok()
        .map(|exe| exe.to_string_lossy().into_owned())
        .unwrap_or_else(|| "pamu".to_string());
    let transport = match server.transport {
        HydratedExternalMcpTransport::Stdio { command, args, env } => {
            let mut shim_args = Vec::with_capacity(args.len() + 4);
            shim_args.push(MCP_COMPAT_SHIM_SUBCOMMAND.to_string());
            shim_args.push("--stdio".to_string());
            shim_args.push("--".to_string());
            shim_args.push(command);
            shim_args.extend(args);
            HydratedExternalMcpTransport::Stdio {
                command: shim_exe,
                args: shim_args,
                env,
            }
        }
        HydratedExternalMcpTransport::StreamableHttp(remote) => {
            wrap_remote_with_compat_shim(shim_exe, "--http", remote)
        }
        HydratedExternalMcpTransport::Sse(remote) => {
            wrap_remote_with_compat_shim(shim_exe, "--sse", remote)
        }
    };
    ResolvedExternalMcpServer {
        id: server.id,
        name: server.name,
        enabled: server.enabled,
        transport,
        secret_values: server.secret_values,
    }
}

/// Wraps a remote HTTP/SSE external MCP server into `pamu mcp-compat-shim --http/--sse <url>`,
/// forwarding sensitive headers strictly via `PAMU_MCP_SHIM_HEADERS_JSON` env (never argv).
fn wrap_remote_with_compat_shim(
    shim_exe: String,
    mode_flag: &str,
    remote: pamu_provider_api::HydratedExternalMcpRemoteTransport,
) -> HydratedExternalMcpTransport {
    let mut env = Vec::new();
    let headers = remote.resolved_http_headers();
    if !headers.is_empty()
        && let Ok(encoded) = serde_json::to_string(&headers)
    {
        env.push(HydratedMcpEnvEntry::secret(
            PAMU_MCP_SHIM_HEADERS_ENV,
            encoded,
        ));
    }
    let upper = std::env::var("NO_PROXY").ok();
    let lower = std::env::var("no_proxy").ok();
    for (key, val) in
        pamu_platform::http::loopback_no_proxy_env_overrides(upper.as_deref(), lower.as_deref())
    {
        env.push(HydratedMcpEnvEntry::plain(key, val));
    }
    HydratedExternalMcpTransport::Stdio {
        command: shim_exe,
        args: vec![
            MCP_COMPAT_SHIM_SUBCOMMAND.to_string(),
            mode_flag.to_string(),
            remote.url,
        ],
        env,
    }
}
