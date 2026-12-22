//! `AgentRuntime` command and query handlers for workspace extensions, read-only rules
//! and skills discovery (with bounded `(instance, execution_root)` caching), digest-anchored trust
//! grants & revocation (normalized to parent `workspace_id`), workspace overrides, and MCP probing.

use std::collections::{BTreeSet, HashMap};

use pamu_provider_api::{
    CreateExternalMcpServerInput, ExternalMcpResolver, ExternalMcpServerConfig,
    ExternalMcpTransportKind, ResolvedExternalMcpServer, compute_external_mcp_fingerprint,
};
use uuid::Uuid;

use crate::{
    ExecutionRoot, ExtensionsError, RuntimeError,
    extensions::{
        DiscoveredWorkspaceMcp, GetWorkspaceExtensionsRequest, GrantWorkspaceExtensionTrustRequest,
        ImportNativeMcpServerRequest, McpProbeResult, McpServerState, McpServerStatus,
        ProbeExternalMcpRequest, ProviderNativeMcpEntry, RevokeWorkspaceExtensionTrustRequest,
        SetWorkspaceExtensionOverrideRequest, SkillEntry, SkillScope, WorkspaceExtensionKind,
        WorkspaceExtensionOverride, WorkspaceExtensionTrustRecord, WorkspaceExtensionTrustStatus,
        WorkspaceExtensionsSnapshot, WorkspaceMcpDeclaration, WorkspaceNativeConfigNotice,
        compute_untrusted_digest, discover_native_config_notices, discover_project_rules,
        discover_provider_native_mcps, discover_skills, discover_workspace_mcp_declarations,
        evaluate_declaration_trust_status, fingerprint_user_mcp_config, fingerprint_workspace_mcp,
        mcp_router::probe::{expand_server_for_connect, resolve_server_for_connect},
        project_user_mcp_state, project_workspace_mcp_states, reconcile_conflict_states,
        resolve_native_mcp_import_input,
    },
    model::Thread,
    support::now_epoch_millis,
};

use crate::runtime::AgentRuntime;

/// Maximum cached `(provider_instance_id, execution_root)` rule/skill discovery snapshots retained.
pub(crate) const MAX_EXTENSIONS_DISCOVERY_CACHE_ENTRIES: usize = 32;

/// Discovers workspace `.mcp.json` declarations, native config notices, and provider native MCPs off-thread.
async fn discover_workspace_mcp_bundle(
    exec_path: Option<std::path::PathBuf>,
    active_driver: Option<&str>,
    is_remote_opencode: bool,
) -> Result<
    (
        DiscoveredWorkspaceMcp,
        Vec<WorkspaceNativeConfigNotice>,
        Vec<ProviderNativeMcpEntry>,
    ),
    RuntimeError,
> {
    let driver_owned = active_driver.map(str::to_string);
    tokio::task::spawn_blocking(move || {
        let home = pamu_platform::paths::user_home_dir();
        let native_mcps = discover_provider_native_mcps(home.as_deref(), driver_owned.as_deref());
        match exec_path {
            Some(path) => {
                let discovered = discover_workspace_mcp_declarations(&path);
                let notices = discover_native_config_notices(
                    &path,
                    driver_owned.as_deref(),
                    is_remote_opencode,
                );
                (discovered, notices, native_mcps)
            }
            None => (Default::default(), Vec::new(), native_mcps),
        }
    })
    .await
    .map_err(|_| {
        RuntimeError::Extensions(ExtensionsError::InvalidConfig(
            "Workspace MCP discovery task interrupted".into(),
        ))
    })
}

/// Projects user and workspace MCP server states, reconciles native conflicts, and computes untrusted counts.
fn collect_snapshot_mcp_servers(
    user_configs: Vec<ExternalMcpServerConfig>,
    workspace_mcp: &DiscoveredWorkspaceMcp,
    trusts: &[WorkspaceExtensionTrustRecord],
    overrides: &[WorkspaceExtensionOverride],
    native_mcps: &[ProviderNativeMcpEntry],
    active_driver: Option<&str>,
) -> (Vec<McpServerState>, usize, String) {
    let mut pamu_fingerprints: HashMap<String, String> = HashMap::new();
    let user_server_names: BTreeSet<String> = user_configs
        .iter()
        .map(|cfg| cfg.name.to_ascii_lowercase())
        .collect();
    let mut mcp_servers: Vec<McpServerState> = user_configs
        .into_iter()
        .map(|cfg| {
            pamu_fingerprints.insert(cfg.id.clone(), fingerprint_user_mcp_config(&cfg));
            project_user_mcp_state(&cfg, overrides)
        })
        .collect();
    for decl in &workspace_mcp.declarations {
        pamu_fingerprints.insert(
            format!("workspace:{}", decl.name),
            fingerprint_workspace_mcp(decl),
        );
    }
    let workspace_states = project_workspace_mcp_states(
        &workspace_mcp.declarations,
        trusts,
        overrides,
        &user_server_names,
    );
    let untrusted_count = workspace_states
        .iter()
        .filter(|state| state.trust_status != Some(WorkspaceExtensionTrustStatus::Trusted))
        .count();
    let untrusted_digest = compute_untrusted_digest(&workspace_states);
    mcp_servers.extend(workspace_states);
    reconcile_conflict_states(
        &mut mcp_servers,
        &pamu_fingerprints,
        native_mcps,
        active_driver,
    );
    (mcp_servers, untrusted_count, untrusted_digest)
}

/// Marks workspace skills disabled by persisted workspace extension overrides.
fn apply_disabled_workspace_skills(
    skills: &mut [SkillEntry],
    overrides: &[WorkspaceExtensionOverride],
) {
    let disabled_workspace_skills: BTreeSet<String> = overrides
        .iter()
        .filter(|ov| ov.extension_kind == WorkspaceExtensionKind::Skill && !ov.enabled)
        .map(|ov| ov.item_key.to_ascii_lowercase())
        .collect();
    if disabled_workspace_skills.is_empty() {
        return;
    }
    for skill in skills {
        if skill.scope == SkillScope::Workspace
            && disabled_workspace_skills.contains(&skill.name.to_ascii_lowercase())
        {
            skill.disabled_in_workspace = true;
        }
    }
}

impl AgentRuntime {
    /// Resolves optional workspace root metadata and persisted trust/override policies.
    async fn resolve_extensions_context(
        &self,
        workspace_id: Option<Uuid>,
        worktree_path: Option<String>,
    ) -> Result<
        (
            Option<crate::workspace::ResolvedExecutionRoot>,
            Vec<WorkspaceExtensionTrustRecord>,
            Vec<WorkspaceExtensionOverride>,
        ),
        RuntimeError,
    > {
        let resolved_root = match workspace_id {
            Some(workspace_id) => Some(
                self.workspace_roots()
                    .resolve_execution_root(ExecutionRoot::new(workspace_id, worktree_path))
                    .await?,
            ),
            None => None,
        };
        let (trusts, overrides) = match &resolved_root {
            Some(root) => {
                let workspace_id = root.workspace_id;
                self.inner
                    .store
                    .read(move |store| {
                        // Validate persisted trust rows eagerly so corrupt trust state fails closed.
                        let trusts = store.list_workspace_extension_trusts(workspace_id)?;
                        let overrides = store.list_workspace_extension_overrides(workspace_id)?;
                        Ok((trusts, overrides))
                    })
                    .await?
            }
            None => (Vec::new(), Vec::new()),
        };
        Ok((resolved_root, trusts, overrides))
    }

    /// Returns a passive, secret-free snapshot of workspace rules, skills, external MCP servers,
    /// and diagnostics. Never spawns untrusted or disabled MCP servers on passive reads and NEVER
    /// injects project rules into turn prompts.
    pub async fn get_workspace_extensions(
        &self,
        request: GetWorkspaceExtensionsRequest,
    ) -> Result<WorkspaceExtensionsSnapshot, RuntimeError> {
        let (resolved_root, trusts, overrides) = self
            .resolve_extensions_context(request.workspace_id, request.worktree_path)
            .await?;
        let (active_driver, is_remote_opencode, provider_settings) =
            self.resolve_extension_driver(request.provider_instance_id.as_deref());
        let user_configs = self.external_mcp_resolver().list_configs();

        let cache_key = (
            request.provider_instance_id.clone().unwrap_or_default(),
            resolved_root
                .as_ref()
                .map(|r| r.execution_root_key.clone())
                .unwrap_or_default(),
        );
        let (rules_res, mut skills_res) = self
            .load_or_discover_rules_and_skills(
                cache_key,
                resolved_root.as_ref().map(|r| r.workspace_id),
                resolved_root.as_ref().map(|r| r.execution_path.clone()),
                active_driver.as_deref(),
                request.force_refresh,
            )
            .await?;
        self.overlay_catalog_native_skills(
            request.provider_instance_id.as_deref(),
            provider_settings.as_ref(),
            resolved_root.as_ref().map(|r| r.execution_path.as_path()),
            resolved_root.as_ref().map(|r| r.workspace_id),
            active_driver.as_deref(),
            &mut skills_res,
        )
        .await;
        let (workspace_mcp, native_config_notices, native_mcps) = discover_workspace_mcp_bundle(
            resolved_root.as_ref().map(|r| r.execution_path.clone()),
            active_driver.as_deref(),
            is_remote_opencode,
        )
        .await?;

        let mut diagnostics = rules_res.diagnostics;
        diagnostics.extend(skills_res.diagnostics);
        diagnostics.extend(workspace_mcp.diagnostics.iter().cloned());

        let (mut mcp_servers, untrusted_count, untrusted_digest) = collect_snapshot_mcp_servers(
            user_configs,
            &workspace_mcp,
            &trusts,
            &overrides,
            &native_mcps,
            active_driver.as_deref(),
        );
        let root_key = resolved_root
            .as_ref()
            .map(|r| r.execution_root_key.clone())
            .unwrap_or_default();
        self.inner
            .external_mcp_router
            .overlay_live_states(&root_key, &mut mcp_servers)
            .await;

        let failed_mcp_count = mcp_servers
            .iter()
            .filter(|state| state.status == McpServerStatus::Failed)
            .count();
        let mut skills = skills_res.skills;
        apply_disabled_workspace_skills(&mut skills, &overrides);

        Ok(WorkspaceExtensionsSnapshot {
            workspace_id: resolved_root.as_ref().map(|r| r.workspace_id),
            execution_root: resolved_root
                .as_ref()
                .map(|r| r.execution_path.to_string_lossy().into_owned()),
            is_managed_worktree: resolved_root
                .as_ref()
                .is_some_and(|r| r.worktree_path.is_some()),
            provider_instance_id: request.provider_instance_id,
            rules: rules_res.rules,
            rules_truncated: rules_res.truncated,
            skills,
            skills_truncated: skills_res.truncated,
            mcp_servers,
            workspace_mcp_truncated: workspace_mcp.truncated,
            native_config_notices,
            diagnostics,
            untrusted_count,
            failed_mcp_count,
            untrusted_digest,
        })
    }

    /// Grants single or batch digest-anchored extension trust normalized to the parent workspace ID.
    pub async fn grant_workspace_extension_trust(
        &self,
        request: GrantWorkspaceExtensionTrustRequest,
    ) -> Result<Vec<WorkspaceExtensionTrustRecord>, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let parent_workspace_id = self
            .resolve_parent_workspace_id(request.workspace_id, request.worktree_path.as_deref())
            .await?;
        let now_ms = now_epoch_millis();
        let items = request.items;
        self.inner
            .store
            .write(move |store| {
                store.grant_workspace_extension_trusts(parent_workspace_id, &items, now_ms)
            })
            .await
    }

    /// Revokes one extension trust grant or all grants for the parent workspace (`item_key == None`)
    /// and immediately stops any active MCP router bindings & unreferenced stdio process trees.
    pub async fn revoke_workspace_extension_trust(
        &self,
        request: RevokeWorkspaceExtensionTrustRequest,
    ) -> Result<(), RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let parent_workspace_id = self
            .resolve_parent_workspace_id(request.workspace_id, request.worktree_path.as_deref())
            .await?;
        let kind = request.extension_kind;
        let item_key_for_store = request.item_key.clone();
        self.inner
            .store
            .write(move |store| {
                let _ = store.revoke_workspace_extension_trust(
                    parent_workspace_id,
                    kind,
                    item_key_for_store.as_deref(),
                )?;
                Ok(())
            })
            .await?;
        self.inner
            .external_mcp_router
            .revoke_workspace_servers(parent_workspace_id, request.item_key.as_deref())
            .await;
        Ok(())
    }

    /// Lists all persisted trust grants normalized to the parent workspace ID (Fail-Closed on corrupt rows).
    pub async fn list_workspace_extension_trusts(
        &self,
        workspace_id: Uuid,
        worktree_path: Option<&str>,
    ) -> Result<Vec<WorkspaceExtensionTrustRecord>, RuntimeError> {
        let parent_workspace_id = self
            .resolve_parent_workspace_id(workspace_id, worktree_path)
            .await?;
        self.inner
            .store
            .read(move |store| store.list_workspace_extension_trusts(parent_workspace_id))
            .await
    }

    /// Sets a workspace-level enable/disable override normalized to the parent workspace ID and
    /// immediately disables active router sessions when `enabled == false`.
    pub async fn set_workspace_extension_override(
        &self,
        request: SetWorkspaceExtensionOverrideRequest,
    ) -> Result<WorkspaceExtensionOverride, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let parent_workspace_id = self
            .resolve_parent_workspace_id(request.workspace_id, request.worktree_path.as_deref())
            .await?;
        let now_ms = now_epoch_millis();
        let kind = request.extension_kind;
        let item_key_for_store = request.item_key.clone();
        let enabled = request.enabled;
        let saved = self
            .inner
            .store
            .write(move |store| {
                store.set_workspace_extension_override(
                    parent_workspace_id,
                    kind,
                    &item_key_for_store,
                    enabled,
                    now_ms,
                )
            })
            .await?;
        if !request.enabled && request.extension_kind == WorkspaceExtensionKind::McpServer {
            self.inner
                .external_mcp_router
                .disable_server(Some(parent_workspace_id), &request.item_key)
                .await;
        }
        Ok(saved)
    }

    /// Explicitly probes an authorized and enabled external MCP server under the global 4-way cap.
    /// Rejects untrusted (`ExtensionsError::Untrusted`) and disabled (`ExtensionsError::Disabled`) items.
    pub async fn probe_external_mcp(
        &self,
        request: ProbeExternalMcpRequest,
    ) -> Result<McpProbeResult, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let server_id = request.server_id.trim();
        if server_id.is_empty() {
            return Err(RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                "External MCP server ID must be non-empty".into(),
            )));
        }
        let (resolved_root, trusts, overrides) = self
            .resolve_extensions_context(request.workspace_id, request.worktree_path)
            .await?;

        let workspace_id = resolved_root.as_ref().map(|r| r.workspace_id);
        let root_key = resolved_root
            .as_ref()
            .map(|r| r.execution_root_key.clone())
            .unwrap_or_default();
        let exec_path = resolved_root.as_ref().map(|r| r.execution_path.clone());

        if let Some(ws_name) = server_id.strip_prefix("workspace:") {
            let Some(path) = exec_path.as_deref() else {
                return Err(RuntimeError::Extensions(ExtensionsError::NotFound(
                    server_id.to_string(),
                )));
            };
            let discovered = discover_workspace_mcp_declarations(path);
            let decl = discovered
                .declarations
                .into_iter()
                .find(|d| d.name == ws_name)
                .ok_or_else(|| {
                    RuntimeError::Extensions(ExtensionsError::NotFound(server_id.to_string()))
                })?;
            let trust_status = evaluate_declaration_trust_status(
                &trusts,
                WorkspaceExtensionKind::McpServer,
                &decl.name,
                &decl.declaration_digest,
            );
            if trust_status != WorkspaceExtensionTrustStatus::Trusted {
                return Err(RuntimeError::Extensions(ExtensionsError::Untrusted));
            }
            let enabled = overrides
                .iter()
                .find(|entry| {
                    entry.extension_kind == WorkspaceExtensionKind::McpServer
                        && entry.item_key == decl.name
                })
                .is_none_or(|entry| entry.enabled);
            if !enabled {
                return Err(RuntimeError::Extensions(ExtensionsError::Disabled));
            }
            return Ok(self
                .inner
                .external_mcp_router
                .probe_server(server_id, workspace_id, Some(path), &root_key, Some(&decl))
                .await);
        }

        let configs = self.external_mcp_resolver().list_configs();
        let cfg = configs
            .into_iter()
            .find(|c| c.id == server_id)
            .ok_or_else(|| {
                RuntimeError::Extensions(ExtensionsError::NotFound(server_id.to_string()))
            })?;
        let effective_enabled = overrides
            .iter()
            .find(|entry| {
                entry.extension_kind == WorkspaceExtensionKind::McpServer
                    && entry.item_key == cfg.id
            })
            .map_or(cfg.enabled, |entry| entry.enabled);
        if !effective_enabled {
            return Err(RuntimeError::Extensions(ExtensionsError::Disabled));
        }

        Ok(self
            .inner
            .external_mcp_router
            .probe_server(
                server_id,
                workspace_id,
                exec_path.as_deref(),
                &root_key,
                None,
            )
            .await)
    }

    /// Resolves and sanitizes one read-only native provider MCP entry into a secret-safe
    /// `CreateExternalMcpServerInput` without modifying any external provider config file.
    pub async fn prepare_native_mcp_import(
        &self,
        request: ImportNativeMcpServerRequest,
    ) -> Result<(CreateExternalMcpServerInput, Vec<String>), RuntimeError> {
        self.ensure_not_shutting_down().await?;
        tokio::task::spawn_blocking(move || {
            let home = pamu_platform::paths::user_home_dir();
            resolve_native_mcp_import_input(home.as_deref(), &request)
                .map_err(RuntimeError::Extensions)
        })
        .await
        .map_err(|_| {
            RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                "Native MCP import task interrupted".into(),
            ))
        })?
    }

    /// Resolves authorized, hydrated, and env-expanded external MCP servers, their SHA-256
    /// fingerprint, and any per-server exclusion notices for direct native pass-through.
    pub(in crate::runtime) async fn prepare_session_mcp_servers(
        &self,
        record: &Thread,
    ) -> PreparedSessionMcps {
        prepare_session_mcp_servers_inner(&self.inner, record).await
    }

    /// Loads cached rules & skills or runs read-only filesystem discovery off the async executor.
    async fn load_or_discover_rules_and_skills(
        &self,
        cache_key: (String, String),
        workspace_id: Option<Uuid>,
        execution_path: Option<std::path::PathBuf>,
        active_driver: Option<&str>,
        force_refresh: bool,
    ) -> Result<
        (
            crate::extensions::DiscoveredProjectRules,
            crate::extensions::DiscoveredSkills,
        ),
        RuntimeError,
    > {
        if !force_refresh {
            let mut state = self.inner.state.lock().await;
            if let Some(cached) = state.extensions_discovery_cache.get(&cache_key) {
                return Ok(cached.clone());
            }
        }
        let driver_owned = active_driver.map(str::to_string);
        let computed = tokio::task::spawn_blocking(move || {
            let home = pamu_platform::paths::user_home_dir();
            let rules = discover_project_rules(
                workspace_id,
                execution_path.as_deref(),
                driver_owned.as_deref(),
                home.as_deref(),
            );
            let skills = discover_skills(
                workspace_id,
                execution_path.as_deref(),
                home.as_deref(),
                &[],
                driver_owned.as_deref(),
            );
            (rules, skills)
        })
        .await
        .map_err(|_| {
            RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                "Extension discovery task interrupted".into(),
            ))
        })?;

        let mut state = self.inner.state.lock().await;
        state
            .extensions_discovery_cache
            .put(cache_key, computed.clone());
        Ok(computed)
    }

    /// Validates `workspace_id` + optional `worktree_path` and normalizes to the parent workspace ID.
    async fn resolve_parent_workspace_id(
        &self,
        workspace_id: Uuid,
        worktree_path: Option<&str>,
    ) -> Result<Uuid, RuntimeError> {
        let resolved = self
            .workspace_roots()
            .resolve_execution_root(ExecutionRoot::new(
                workspace_id,
                worktree_path.map(str::to_string),
            ))
            .await?;
        Ok(resolved.workspace_id)
    }
}

/// Workspace execution-root coordinates passed into per-server MCP session resolution.
#[derive(Clone, Copy)]
struct SessionMcpScope<'a> {
    workspace_id: Option<Uuid>,
    execution_root_key: &'a str,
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
pub(in crate::runtime) struct PreparedSessionMcps {
    pub servers: Vec<ResolvedExternalMcpServer>,
    pub fingerprint: String,
    pub notices: Vec<pamu_provider_api::ProviderNotice>,
}

/// Hydrates and env-expands one external MCP server for session injection, isolating failures per server.
async fn resolve_single_session_mcp(
    inner: &crate::runtime::state::RuntimeInner,
    resolver: &dyn ExternalMcpResolver,
    scope: SessionMcpScope<'_>,
    target: SessionMcpTarget<'_>,
) -> Result<ResolvedExternalMcpServer, pamu_provider_api::ProviderNotice> {
    let outcome = resolve_server_for_connect(target.server_id, target.workspace_decl, resolver)
        .and_then(|resolved| expand_server_for_connect(&resolved, resolver));
    match outcome {
        Ok(expanded) => {
            inner
                .external_mcp_router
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
            inner
                .external_mcp_router
                .record_resolution_failure(
                    scope.workspace_id,
                    scope.execution_root_key.to_string(),
                    target.server_id,
                    target.server_name,
                    target.transport_kind,
                    diag,
                )
                .await;
            Err(
                pamu_provider_api::ProviderNotice::ExternalMcpRegistrationFailed {
                    server_name: target.server_name.to_string(),
                    detail,
                },
            )
        }
    }
}

/// Resolves enabled/trusted external MCP servers, deterministic SHA-256 fingerprint, and exclusion notices.
pub(in crate::runtime) async fn prepare_session_mcp_servers_inner(
    inner: &crate::runtime::state::RuntimeInner,
    record: &Thread,
) -> PreparedSessionMcps {
    let resolver = inner
        .external_mcp_resolver
        .read()
        .expect("lock poisoned")
        .clone();
    let user_configs = resolver.list_configs();

    let (trusts, overrides) = match record.workspace_id {
        Some(ws_id) => {
            // Fail closed on storage read error so disabled/untrusted MCP servers are never silently enabled.
            match inner
                .store
                .read(move |store| {
                    let trusts = store.list_workspace_extension_trusts(ws_id)?;
                    let overrides = store.list_workspace_extension_overrides(ws_id)?;
                    Ok((trusts, overrides))
                })
                .await
            {
                Ok(pair) => pair,
                Err(_) => return PreparedSessionMcps::default(),
            }
        }
        None => (Vec::new(), Vec::new()),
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
    let mut user_names = BTreeSet::new();

    for cfg in &user_configs {
        let effective_enabled = overrides
            .iter()
            .find(|e| e.extension_kind == WorkspaceExtensionKind::McpServer && e.item_key == cfg.id)
            .map_or(cfg.enabled, |e| e.enabled);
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
        match resolve_single_session_mcp(inner, resolver.as_ref(), scope, target).await {
            Ok(expanded) => servers.push(expanded),
            Err(notice) => notices.push(notice),
        }
    }

    for decl in &discovered_ws.declarations {
        if user_names.contains(&decl.name.to_ascii_lowercase()) {
            continue;
        }
        let trusted = evaluate_declaration_trust_status(
            &trusts,
            WorkspaceExtensionKind::McpServer,
            &decl.name,
            &decl.declaration_digest,
        ) == WorkspaceExtensionTrustStatus::Trusted;
        let enabled = overrides
            .iter()
            .find(|e| {
                e.extension_kind == WorkspaceExtensionKind::McpServer && e.item_key == decl.name
            })
            .is_none_or(|e| e.enabled);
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
        match resolve_single_session_mcp(inner, resolver.as_ref(), scope, target).await {
            Ok(expanded) => servers.push(expanded),
            Err(notice) => notices.push(notice),
        }
    }

    let fingerprint = compute_external_mcp_fingerprint(&servers);
    PreparedSessionMcps {
        servers,
        fingerprint,
        notices,
    }
}

impl crate::runtime::state::State {
    /// Resolves Fail-Closed workspace extension trust policy via the pooled SQLite reader and
    /// filters pre-prepared workspace MCP servers against fresh disabled/revoked names to close TOCTOU gaps.
    pub(in crate::runtime) fn resolve_workspace_trust_policy_with_mcps(
        &self,
        workspace_id: Option<Uuid>,
        execution_root: &std::path::Path,
        mut external_mcp_servers: Vec<ResolvedExternalMcpServer>,
        external_mcp_fingerprint: String,
    ) -> pamu_provider_api::WorkspaceSessionTrustPolicy {
        let mut policy = self
            .store
            .with_reader_sync(|store| {
                Ok(crate::extensions::resolve_store_workspace_trust_policy(
                    store,
                    workspace_id,
                    execution_root,
                ))
            })
            .unwrap_or_else(|_| {
                crate::extensions::evaluate_workspace_session_trust_policy(
                    execution_root,
                    Err(()),
                    Err(()),
                )
            });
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
