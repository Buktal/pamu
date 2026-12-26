//! Host-independent workspace extensions coordinator managing read-only project rule and skill
//! discovery (with an independent bounded LRU cache outside runtime `State`), digest-anchored
//! trust grants/revocations, workspace overrides, external MCP probing, and session MCP resolution.

use std::{
    collections::{BTreeSet, HashMap},
    num::NonZeroUsize,
    path::PathBuf,
    sync::{Arc, Mutex as StdMutex},
};

use lru::LruCache;
use pamu_provider_api::{
    CreateExternalMcpServerInput, ExternalMcpResolver, ExternalMcpServerConfig,
    NativeWorkspaceConfigNoticeRule, SlashCommandInfo,
};
use uuid::Uuid;

use crate::{
    ExtensionsError, RuntimeError,
    extensions::{
        DiscoveredProjectRules, DiscoveredSkills, DiscoveredWorkspaceMcp, ExternalMcpProber,
        GetWorkspaceExtensionsRequest, ImportNativeMcpServerRequest, McpProbeResult,
        McpServerState, McpServerStatus, ProviderNativeMcpEntry, SkillEntry, SkillScope,
        TrustWorkspaceExtensionItem, WorkspaceExtensionKind, WorkspaceExtensionOverride,
        WorkspaceExtensionTrustRecord, WorkspaceExtensionTrustStatus, WorkspaceExtensionsSnapshot,
        WorkspaceNativeConfigNotice, append_provider_native_skills_bounded,
        compute_untrusted_digest, discover_native_config_notices, discover_project_rules,
        discover_provider_native_mcps, discover_skills, discover_workspace_mcp_declarations,
        evaluate_declaration_trust_status, fingerprint_user_mcp_config, fingerprint_workspace_mcp,
        project_user_mcp_state, project_workspace_mcp_states, reconcile_conflict_states,
        resolve_native_mcp_import_input,
    },
    storage::StoreHandle,
    support::now_epoch_millis,
    workspace::ResolvedExecutionRoot,
};

/// Maximum cached `(provider_instance_id, execution_root)` rule/skill discovery snapshots retained.
pub const MAX_EXTENSIONS_DISCOVERY_CACHE_ENTRIES: usize = 32;

/// Capability- and adapter-derived policy passed by `AgentRuntime` into `ExtensionsCoordinator`
/// so extension snapshot projection never branches on provider names.
#[derive(Clone, Debug)]
pub(crate) struct ExtensionProviderPolicy {
    pub(crate) active_provider: Option<String>,
    pub(crate) provider_supports_external_mcp: bool,
    pub(crate) active_overrides_native_mcp: bool,
    pub(crate) native_override_providers: BTreeSet<String>,
    pub(crate) native_config_notice_rules: Vec<NativeWorkspaceConfigNoticeRule>,
}

/// Supplies live globally disabled user-level skill names owned by the host settings store.
pub trait DisabledUserSkillsProvider: Send + Sync {
    /// Returns the currently disabled `user_global` skill names.
    fn disabled_user_skills(&self) -> Vec<String>;
}

/// Default `DisabledUserSkillsProvider` treating no user skills as globally disabled.
pub(crate) struct NoopDisabledUserSkillsProvider;

impl DisabledUserSkillsProvider for NoopDisabledUserSkillsProvider {
    /// Returns an empty list of disabled user skills.
    fn disabled_user_skills(&self) -> Vec<String> {
        Vec::new()
    }
}

/// Self-contained coordinator owning the extensions discovery LRU cache, `ExternalMcpResolver`,
/// `ExternalMcpProber`, and direct `StoreHandle` access without routing through `AgentRuntime`.
pub(crate) struct ExtensionsCoordinator {
    pub(super) store: StoreHandle,
    pub(super) external_mcp_resolver: Arc<dyn ExternalMcpResolver>,
    pub(super) external_mcp_prober: Arc<ExternalMcpProber>,
    discovery_cache:
        StdMutex<LruCache<(String, String), (DiscoveredProjectRules, DiscoveredSkills)>>,
}

/// Discovers workspace `.mcp.json` declarations, native config notices, and provider native MCPs off-thread.
async fn discover_workspace_mcp_bundle(
    exec_path: Option<PathBuf>,
    active_provider: Option<&str>,
    notice_rules: Vec<NativeWorkspaceConfigNoticeRule>,
) -> Result<
    (
        DiscoveredWorkspaceMcp,
        Vec<WorkspaceNativeConfigNotice>,
        Vec<ProviderNativeMcpEntry>,
    ),
    RuntimeError,
> {
    let provider_owned = active_provider.map(str::to_string);
    tokio::task::spawn_blocking(move || {
        let home = pamu_platform::paths::user_home_dir();
        let native_mcps = discover_provider_native_mcps(home.as_deref(), provider_owned.as_deref());
        match exec_path {
            Some(path) => {
                let discovered = discover_workspace_mcp_declarations(&path);
                let notices = discover_native_config_notices(&path, &notice_rules);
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
    active_overrides_native_mcp: bool,
    native_override_providers: &BTreeSet<String>,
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
        active_overrides_native_mcp,
        native_override_providers,
    );
    (mcp_servers, untrusted_count, untrusted_digest)
}

/// Marks workspace skills disabled by persisted workspace extension overrides.
pub(crate) fn apply_disabled_workspace_skills(
    skills: &mut [SkillEntry],
    overrides: &[WorkspaceExtensionOverride],
) {
    let disabled_workspace_skills: BTreeSet<String> = overrides
        .iter()
        .filter(|ov| ov.extension_kind == WorkspaceExtensionKind::Skill && !ov.is_enabled)
        .map(|ov| ov.extension_key.to_ascii_lowercase())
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

impl ExtensionsCoordinator {
    /// Initializes an `ExtensionsCoordinator` owning an immutable `ExternalMcpResolver`, prober, and LRU cache.
    pub(crate) fn new(
        store: StoreHandle,
        external_mcp_resolver: Arc<dyn ExternalMcpResolver>,
    ) -> Arc<Self> {
        let external_mcp_prober = ExternalMcpProber::new(Arc::clone(&external_mcp_resolver));
        let discovery_cache = StdMutex::new(LruCache::new(
            NonZeroUsize::new(MAX_EXTENSIONS_DISCOVERY_CACHE_ENTRIES)
                .expect("extensions discovery cache cap must be non-zero"),
        ));
        Arc::new(Self {
            store,
            external_mcp_resolver,
            external_mcp_prober,
            discovery_cache,
        })
    }

    /// Returns the active `ExternalMcpResolver` bound to this coordinator.
    pub fn external_mcp_resolver(&self) -> Arc<dyn ExternalMcpResolver> {
        Arc::clone(&self.external_mcp_resolver)
    }

    /// Returns the coordinator-owned unified `ExternalMcpProber` handle.
    pub fn external_mcp_prober(&self) -> Arc<ExternalMcpProber> {
        Arc::clone(&self.external_mcp_prober)
    }

    /// Notifies the external MCP prober that a user-level server was disabled, updated, or deleted.
    pub async fn notify_user_external_mcp_changed(&self, server_id: &str) {
        self.external_mcp_prober
            .disable_server(None, server_id)
            .await;
    }

    /// Stops all prober-tracked state during runtime shutdown.
    pub async fn shutdown(&self) {
        self.external_mcp_prober.shutdown().await;
    }

    /// Invalidates cached rule/skill discovery snapshots (e.g. after workspace relocation).
    pub(crate) fn invalidate_discovery_cache(&self) {
        self.discovery_cache.lock().expect("lock poisoned").clear();
    }

    /// Loads persisted trust and override rows for an optional resolved workspace root.
    async fn load_workspace_policies(
        &self,
        resolved_root: Option<&ResolvedExecutionRoot>,
    ) -> Result<
        (
            Vec<WorkspaceExtensionTrustRecord>,
            Vec<WorkspaceExtensionOverride>,
        ),
        RuntimeError,
    > {
        let Some(root) = resolved_root else {
            return Ok((Vec::new(), Vec::new()));
        };
        let workspace_id = root.workspace_id;
        self.store
            .read(move |store| {
                // Validate persisted trust rows eagerly so corrupt trust state fails closed.
                let trusts = store.list_workspace_extension_trusts(workspace_id)?;
                let overrides = store.list_workspace_extension_overrides(workspace_id)?;
                Ok((trusts, overrides))
            })
            .await
    }

    /// Returns a passive, secret-free snapshot of workspace rules, skills, external MCP servers, and diagnostics.
    pub async fn get_workspace_extensions(
        &self,
        request: GetWorkspaceExtensionsRequest,
        resolved_root: Option<ResolvedExecutionRoot>,
        provider_policy: ExtensionProviderPolicy,
        catalog_native_commands: &[SlashCommandInfo],
    ) -> Result<WorkspaceExtensionsSnapshot, RuntimeError> {
        let active_provider = provider_policy.active_provider.as_deref();
        let (trusts, overrides) = self.load_workspace_policies(resolved_root.as_ref()).await?;
        let user_configs = self.external_mcp_resolver.list_configs();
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
                active_provider,
                request.force_refresh,
            )
            .await?;
        if !catalog_native_commands.is_empty() {
            append_provider_native_skills_bounded(
                &mut skills_res,
                catalog_native_commands,
                active_provider,
                resolved_root.as_ref().map(|r| r.workspace_id),
            );
        }
        let (workspace_mcp, native_config_notices, native_mcps) = discover_workspace_mcp_bundle(
            resolved_root.as_ref().map(|r| r.execution_path.clone()),
            active_provider,
            provider_policy.native_config_notice_rules,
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
            provider_policy.active_overrides_native_mcp,
            &provider_policy.native_override_providers,
        );
        let root_key = resolved_root
            .as_ref()
            .map(|r| r.execution_root_key.clone())
            .unwrap_or_default();
        self.external_mcp_prober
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
            active_provider: provider_policy.active_provider,
            provider_supports_external_mcp: provider_policy.provider_supports_external_mcp,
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

    /// Grants single or batch digest-anchored extension trust normalized to `parent_workspace_id`.
    pub async fn grant_workspace_extension_trust(
        &self,
        parent_workspace_id: Uuid,
        items: Vec<TrustWorkspaceExtensionItem>,
    ) -> Result<Vec<WorkspaceExtensionTrustRecord>, RuntimeError> {
        let now_ms = now_epoch_millis();
        self.store
            .write(move |store| {
                store.grant_workspace_extension_trusts(parent_workspace_id, &items, now_ms)
            })
            .await
    }

    /// Revokes one or all extension trust grants for `parent_workspace_id` and disables active prober bindings.
    pub async fn revoke_workspace_extension_trust(
        &self,
        parent_workspace_id: Uuid,
        extension_kind: Option<WorkspaceExtensionKind>,
        extension_key: Option<String>,
    ) -> Result<(), RuntimeError> {
        let extension_key_for_store = extension_key.clone();
        self.store
            .write(move |store| {
                let _ = store.revoke_workspace_extension_trust(
                    parent_workspace_id,
                    extension_kind,
                    extension_key_for_store.as_deref(),
                )?;
                Ok(())
            })
            .await?;
        self.external_mcp_prober
            .revoke_workspace_servers(parent_workspace_id, extension_key.as_deref())
            .await;
        Ok(())
    }

    /// Lists all persisted trust grants normalized to `parent_workspace_id`.
    pub async fn list_workspace_extension_trusts(
        &self,
        parent_workspace_id: Uuid,
    ) -> Result<Vec<WorkspaceExtensionTrustRecord>, RuntimeError> {
        self.store
            .read(move |store| store.list_workspace_extension_trusts(parent_workspace_id))
            .await
    }

    /// Sets a workspace-level enable/disable override normalized to `parent_workspace_id`.
    pub async fn set_workspace_extension_override(
        &self,
        parent_workspace_id: Uuid,
        extension_kind: WorkspaceExtensionKind,
        extension_key: String,
        is_enabled: bool,
    ) -> Result<WorkspaceExtensionOverride, RuntimeError> {
        let now_ms = now_epoch_millis();
        let extension_key_for_store = extension_key.clone();
        let saved = self
            .store
            .write(move |store| {
                store.set_workspace_extension_override(
                    parent_workspace_id,
                    extension_kind,
                    &extension_key_for_store,
                    is_enabled,
                    now_ms,
                )
            })
            .await?;
        if !is_enabled && extension_kind == WorkspaceExtensionKind::McpServer {
            self.external_mcp_prober
                .disable_server(Some(parent_workspace_id), &extension_key)
                .await;
        }
        Ok(saved)
    }

    /// Explicitly probes an authorized and enabled external MCP server under the global concurrency cap.
    pub async fn probe_external_mcp(
        &self,
        server_id: &str,
        resolved_root: Option<ResolvedExecutionRoot>,
    ) -> Result<McpProbeResult, RuntimeError> {
        let server_id = server_id.trim();
        if server_id.is_empty() {
            return Err(RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                "External MCP server ID must be non-empty".into(),
            )));
        }
        let (trusts, overrides) = self.load_workspace_policies(resolved_root.as_ref()).await?;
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
            let path_owned = path.to_path_buf();
            let discovered = tokio::task::spawn_blocking(move || {
                discover_workspace_mcp_declarations(&path_owned)
            })
            .await
            .map_err(|err| {
                RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                    format!("workspace MCP discovery task failed: {err}"),
                )))
            })?;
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
                        && entry.extension_key == decl.name
                })
                .is_none_or(|entry| entry.is_enabled);
            if !enabled {
                return Err(RuntimeError::Extensions(ExtensionsError::Disabled));
            }
            return Ok(self
                .external_mcp_prober
                .probe_server(server_id, workspace_id, Some(path), &root_key, Some(&decl))
                .await);
        }

        let configs = self.external_mcp_resolver.list_configs();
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
                    && entry.extension_key == cfg.id
            })
            .map_or(cfg.enabled, |entry| entry.is_enabled);
        if !effective_enabled {
            return Err(RuntimeError::Extensions(ExtensionsError::Disabled));
        }
        Ok(self
            .external_mcp_prober
            .probe_server(
                server_id,
                workspace_id,
                exec_path.as_deref(),
                &root_key,
                None,
            )
            .await)
    }

    /// Resolves and sanitizes one read-only native provider MCP entry into a secret-safe create input.
    pub async fn prepare_native_mcp_import(
        &self,
        request: ImportNativeMcpServerRequest,
    ) -> Result<(CreateExternalMcpServerInput, Vec<String>), RuntimeError> {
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

    /// Loads cached rules & skills from the independent LRU lock or runs read-only discovery off-thread.
    async fn load_or_discover_rules_and_skills(
        &self,
        cache_key: (String, String),
        workspace_id: Option<Uuid>,
        execution_path: Option<PathBuf>,
        active_provider: Option<&str>,
        force_refresh: bool,
    ) -> Result<(DiscoveredProjectRules, DiscoveredSkills), RuntimeError> {
        if !force_refresh
            && let Some(cached) = self
                .discovery_cache
                .lock()
                .expect("lock poisoned")
                .get(&cache_key)
                .cloned()
        {
            return Ok(cached);
        }
        let provider_owned = active_provider.map(str::to_string);
        let computed = tokio::task::spawn_blocking(move || {
            let home = pamu_platform::paths::user_home_dir();
            let rules = discover_project_rules(
                workspace_id,
                execution_path.as_deref(),
                provider_owned.as_deref(),
                home.as_deref(),
            );
            let skills = discover_skills(
                workspace_id,
                execution_path.as_deref(),
                home.as_deref(),
                &[],
                provider_owned.as_deref(),
            );
            (rules, skills)
        })
        .await
        .map_err(|_| {
            RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                "Extension discovery task interrupted".into(),
            ))
        })?;

        self.discovery_cache
            .lock()
            .expect("lock poisoned")
            .put(cache_key, computed.clone());
        Ok(computed)
    }
}
