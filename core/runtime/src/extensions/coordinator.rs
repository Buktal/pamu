//! Host-independent workspace extensions coordinator managing read-only project rule and skill
//! discovery (with an independent bounded LRU cache outside runtime `State`), workspace
//! enable/disable overrides, external MCP probing, and session MCP resolution.

use std::{
    collections::{BTreeSet, HashMap},
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex},
    time::{Duration, Instant},
};

use lru::LruCache;
use pamu_provider_api::{
    CreateExternalMcpServerInput, ExternalMcpResolver, ExternalMcpServerConfig, SlashCommandInfo,
};
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

use crate::{
    ExtensionsError, RuntimeError,
    extensions::{
        DiscoveredProjectRules, DiscoveredSkills, DiscoveredWorkspaceMcp, ExternalMcpProber,
        GetWorkspaceExtensionsRequest, ImportLocalSkillRequest, ImportLocalSkillResult,
        ImportNativeMcpServerRequest, InstallRemoteSkillRequest, McpProbeResult, McpServerState,
        McpServerStatus, ProviderNativeMcpEntry, SearchRemoteSkillsRequest,
        SearchRemoteSkillsResult, SkillEntry, SkillScope, SyncSkillRequest, UninstallSkillRequest,
        UninstallSkillResult, WorkspaceExtensionKind, WorkspaceExtensionOverride,
        WorkspaceExtensionsSnapshot, append_provider_native_skills_bounded,
        discover_project_rules_with_roots, discover_skills_with_roots_and_manifest,
        discover_workspace_mcp_declarations, fingerprint_user_mcp_config,
        fingerprint_workspace_mcp, import_local_skill_with_roots, project_user_mcp_state,
        project_workspace_mcp_states, reconcile_conflict_states,
        resolve_native_mcp_import_input_with_roots, search_remote_skills,
        sync_canonical_skill_with_roots, uninstall_canonical_skill_with_roots,
    },
    storage::StoreHandle,
    support::now_epoch_millis,
    workspace::ResolvedExecutionRoot,
};

/// Maximum cached `(provider_instance_id, execution_root)` rule/skill discovery snapshots retained.
pub const MAX_EXTENSIONS_DISCOVERY_CACHE_ENTRIES: usize = 32;

/// Short TTL keeping rule and skill discovery snapshots fresh without spawning extra OS watchers.
pub const EXTENSIONS_DISCOVERY_CACHE_TTL_MS: u64 = 20_000;

/// Capability- and adapter-derived policy passed by `AgentRuntime` into `ExtensionsCoordinator`
/// so extension snapshot projection never branches on provider names.
#[derive(Clone, Debug)]
pub(crate) struct ExtensionProviderPolicy {
    pub(crate) active_provider: Option<String>,
    pub(crate) provider_supports_external_mcp: bool,
    pub(crate) active_overrides_native_mcp: bool,
    pub(crate) native_override_providers: BTreeSet<String>,
    pub(crate) config_roots: crate::extensions::ProviderConfigRoots,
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

type DiscoveryCacheValue = (Instant, DiscoveredProjectRules, DiscoveredSkills);

/// Self-contained coordinator owning the extensions discovery LRU cache, `ExternalMcpResolver`,
/// `ExternalMcpProber`, managed skill ownership manifest path, and direct `StoreHandle` access.
pub(crate) struct ExtensionsCoordinator {
    pub(super) store: StoreHandle,
    pub(super) external_mcp_resolver: Arc<dyn ExternalMcpResolver>,
    pub(super) external_mcp_prober: Arc<ExternalMcpProber>,
    discovery_cache: StdMutex<LruCache<(String, String), DiscoveryCacheValue>>,
    managed_skills_manifest_path: PathBuf,
    skill_mutation_lock: AsyncMutex<()>,
}

/// Discovers workspace MCP declarations and provider/IDE native MCPs off-thread.
async fn discover_workspace_mcp_bundle(
    exec_path: Option<PathBuf>,
    active_provider: Option<&str>,
    config_roots: crate::extensions::ProviderConfigRoots,
) -> Result<
    (
        DiscoveredWorkspaceMcp,
        Vec<ProviderNativeMcpEntry>,
        Vec<crate::extensions::ExtensionDiscoveryDiagnostic>,
    ),
    RuntimeError,
> {
    let provider_owned = active_provider.map(str::to_string);
    tokio::task::spawn_blocking(move || {
        let (native_mcps, native_diags) =
            crate::extensions::discover_provider_native_mcps_with_diagnostics(
                &config_roots,
                provider_owned.as_deref(),
            );
        match exec_path {
            Some(path) => (
                discover_workspace_mcp_declarations(&path),
                native_mcps,
                native_diags,
            ),
            None => (Default::default(), native_mcps, native_diags),
        }
    })
    .await
    .map_err(|_| {
        RuntimeError::Extensions(ExtensionsError::InvalidConfig(
            "Workspace MCP discovery task interrupted".into(),
        ))
    })
}

/// Projects user and workspace MCP server states and reconciles native conflicts.
fn collect_snapshot_mcp_servers(
    user_configs: Vec<ExternalMcpServerConfig>,
    workspace_mcp: &DiscoveredWorkspaceMcp,
    overrides: &[WorkspaceExtensionOverride],
    native_mcps: &[ProviderNativeMcpEntry],
    active_overrides_native_mcp: bool,
    native_override_providers: &BTreeSet<String>,
) -> Vec<McpServerState> {
    let mut pamu_fingerprints: HashMap<String, String> = HashMap::new();
    let mut mcp_servers: Vec<McpServerState> = user_configs
        .into_iter()
        .map(|cfg| {
            pamu_fingerprints.insert(cfg.id.clone(), fingerprint_user_mcp_config(&cfg));
            project_user_mcp_state(&cfg, overrides)
        })
        .collect();
    let enabled_user_names: BTreeSet<String> = mcp_servers
        .iter()
        .filter(|state| state.enabled)
        .map(|state| state.name.to_ascii_lowercase())
        .collect();
    for decl in &workspace_mcp.declarations {
        pamu_fingerprints.insert(
            format!("workspace:{}", decl.name),
            fingerprint_workspace_mcp(decl),
        );
    }
    let workspace_states =
        project_workspace_mcp_states(&workspace_mcp.declarations, overrides, &enabled_user_names);
    mcp_servers.extend(workspace_states);
    reconcile_conflict_states(
        &mut mcp_servers,
        &pamu_fingerprints,
        native_mcps,
        active_overrides_native_mcp,
        native_override_providers,
    );
    mcp_servers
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
    /// Initializes an `ExtensionsCoordinator` owning an immutable `ExternalMcpResolver`, prober,
    /// discovery LRU cache, and managed-skills ownership manifest path anchored beside `database_path`.
    pub(crate) fn new(
        store: StoreHandle,
        external_mcp_resolver: Arc<dyn ExternalMcpResolver>,
        database_path: &Path,
    ) -> Arc<Self> {
        let external_mcp_prober = ExternalMcpProber::new(Arc::clone(&external_mcp_resolver));
        let discovery_cache = StdMutex::new(LruCache::new(
            NonZeroUsize::new(MAX_EXTENSIONS_DISCOVERY_CACHE_ENTRIES)
                .expect("extensions discovery cache cap must be non-zero"),
        ));
        let data_dir = database_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        Arc::new(Self {
            store,
            external_mcp_resolver,
            external_mcp_prober,
            discovery_cache,
            managed_skills_manifest_path: data_dir.join("managed-skills.json"),
            skill_mutation_lock: AsyncMutex::new(()),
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

    /// Loads persisted workspace extension overrides for an optional resolved workspace root.
    async fn load_workspace_overrides(
        &self,
        resolved_root: Option<&ResolvedExecutionRoot>,
    ) -> Result<Vec<WorkspaceExtensionOverride>, RuntimeError> {
        let Some(root) = resolved_root else {
            return Ok(Vec::new());
        };
        let workspace_id = root.workspace_id;
        self.store
            .read(move |store| store.list_workspace_extension_overrides(workspace_id))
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
        let overrides = self
            .load_workspace_overrides(resolved_root.as_ref())
            .await?;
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
                provider_policy.config_roots.clone(),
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
        let (workspace_mcp, native_mcps, native_diags) = discover_workspace_mcp_bundle(
            resolved_root.as_ref().map(|r| r.execution_path.clone()),
            active_provider,
            provider_policy.config_roots,
        )
        .await?;

        let mut diagnostics = rules_res.diagnostics;
        diagnostics.extend(skills_res.diagnostics);
        diagnostics.extend(workspace_mcp.diagnostics.iter().cloned());
        diagnostics.extend(native_diags);

        let mut mcp_servers = collect_snapshot_mcp_servers(
            user_configs,
            &workspace_mcp,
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
        for state in &mut mcp_servers {
            if state.source == crate::extensions::McpServerSource::UserPamu {
                state.oauth_status = self.external_mcp_resolver.oauth_status(&state.id);
            }
        }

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
            diagnostics,
            failed_mcp_count,
        })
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

    /// Explicitly probes an enabled external MCP server under the global concurrency cap.
    /// User-managed OAuth servers route through Listener A `/mcp/up/<id>` via `internal_bridge`.
    pub async fn probe_external_mcp(
        &self,
        server_id: &str,
        resolved_root: Option<ResolvedExecutionRoot>,
        internal_bridge: Option<&Arc<dyn crate::mcp::InternalMcpBridge>>,
    ) -> Result<McpProbeResult, RuntimeError> {
        let server_id = server_id.trim();
        if server_id.is_empty() {
            return Err(RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                "External MCP server ID must be non-empty".into(),
            )));
        }
        let overrides = self
            .load_workspace_overrides(resolved_root.as_ref())
            .await?;
        let workspace_id = resolved_root.as_ref().map(|r| r.workspace_id);
        let root_key = resolved_root
            .as_ref()
            .map(|r| r.execution_root_key.clone())
            .unwrap_or_default();
        let exec_path = resolved_root.as_ref().map(|r| r.execution_path.clone());

        if let Some(ws_name) = server_id.strip_prefix("workspace:") {
            return self
                .probe_workspace_mcp_server(
                    server_id,
                    ws_name,
                    workspace_id,
                    exec_path.as_deref(),
                    &root_key,
                    &overrides,
                )
                .await;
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
        let gateway_override = match (cfg.uses_oauth(), internal_bridge) {
            (true, Some(bridge)) => bridge
                .provision_oauth_gateway_server(server_id, false)
                .await
                .map_err(|err| RuntimeError::Extensions(ExtensionsError::InvalidConfig(err)))?,
            _ => None,
        };
        Ok(self
            .external_mcp_prober
            .probe_server_with_override_and_budget(
                server_id,
                workspace_id,
                exec_path.as_deref(),
                &root_key,
                None,
                gateway_override,
                Duration::from_millis(pamu_provider_api::EXTERNAL_MCP_PROBE_TIMEOUT_MS),
            )
            .await)
    }

    /// Probes one enabled workspace-declared `.mcp.json` server under the shared deadline.
    async fn probe_workspace_mcp_server(
        &self,
        server_id: &str,
        ws_name: &str,
        workspace_id: Option<Uuid>,
        exec_path: Option<&std::path::Path>,
        root_key: &str,
        overrides: &[WorkspaceExtensionOverride],
    ) -> Result<McpProbeResult, RuntimeError> {
        let Some(path) = exec_path else {
            return Err(RuntimeError::Extensions(ExtensionsError::NotFound(
                server_id.to_string(),
            )));
        };
        let path_owned = path.to_path_buf();
        let discovered =
            tokio::task::spawn_blocking(move || discover_workspace_mcp_declarations(&path_owned))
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
        Ok(self
            .external_mcp_prober
            .probe_server(server_id, workspace_id, Some(path), root_key, Some(&decl))
            .await)
    }

    /// Resolves and sanitizes one read-only native provider MCP entry into a secret-safe create input.
    pub async fn prepare_native_mcp_import(
        &self,
        request: ImportNativeMcpServerRequest,
        config_roots: crate::extensions::ProviderConfigRoots,
    ) -> Result<(CreateExternalMcpServerInput, Vec<String>), RuntimeError> {
        tokio::task::spawn_blocking(move || {
            resolve_native_mcp_import_input_with_roots(&config_roots, &request)
                .map_err(RuntimeError::Extensions)
        })
        .await
        .map_err(|_| {
            RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                "Native MCP import task interrupted".into(),
            ))
        })?
    }

    /// Imports a local skill folder or `.zip` archive into `.agents/skills` and syncs non-native CLIs.
    pub async fn import_local_skill(
        &self,
        request: ImportLocalSkillRequest,
        resolved_root: Option<ResolvedExecutionRoot>,
        config_roots: crate::extensions::ProviderConfigRoots,
    ) -> Result<ImportLocalSkillResult, RuntimeError> {
        let _guard = self.skill_mutation_lock.lock().await;
        let manifest_path = self.managed_skills_manifest_path.clone();
        let exec_path = resolved_root.map(|r| r.execution_path);
        let result = tokio::task::spawn_blocking(move || {
            import_local_skill_with_roots(
                Path::new(&request.source_path),
                request.scope,
                exec_path.as_deref(),
                &config_roots,
                &manifest_path,
                request.overwrite_conflicts,
            )
            .map_err(RuntimeError::Extensions)
        })
        .await
        .map_err(|_| {
            RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                "Local skill import task interrupted".into(),
            ))
        })??;
        self.invalidate_discovery_cache();
        Ok(result)
    }

    /// Syncs an existing canonical `.agents/skills/<slug>` entry to all non-native CLIs.
    pub async fn sync_skill(
        &self,
        request: SyncSkillRequest,
        resolved_root: Option<ResolvedExecutionRoot>,
        config_roots: crate::extensions::ProviderConfigRoots,
    ) -> Result<ImportLocalSkillResult, RuntimeError> {
        let _guard = self.skill_mutation_lock.lock().await;
        let manifest_path = self.managed_skills_manifest_path.clone();
        let exec_path = resolved_root.map(|r| r.execution_path);
        let result = tokio::task::spawn_blocking(move || {
            sync_canonical_skill_with_roots(
                &request.skill_slug,
                request.scope,
                exec_path.as_deref(),
                &config_roots,
                &manifest_path,
                request.overwrite_conflicts,
            )
            .map_err(RuntimeError::Extensions)
        })
        .await
        .map_err(|_| {
            RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                "Skill sync task interrupted".into(),
            ))
        })??;
        self.invalidate_discovery_cache();
        Ok(result)
    }

    /// Removes managed CLI sync targets and moves a canonical `.agents/skills/<slug>` directory to OS Trash.
    pub async fn uninstall_skill(
        &self,
        request: UninstallSkillRequest,
        resolved_root: Option<ResolvedExecutionRoot>,
        config_roots: crate::extensions::ProviderConfigRoots,
    ) -> Result<UninstallSkillResult, RuntimeError> {
        let _guard = self.skill_mutation_lock.lock().await;
        let manifest_path = self.managed_skills_manifest_path.clone();
        let exec_path = resolved_root.map(|r| r.execution_path);
        let result = tokio::task::spawn_blocking(move || {
            uninstall_canonical_skill_with_roots(
                &request.skill_slug,
                request.scope,
                exec_path.as_deref(),
                &config_roots,
                &manifest_path,
                request.force,
            )
            .map_err(RuntimeError::Extensions)
        })
        .await
        .map_err(|_| {
            RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                "Skill uninstall task interrupted".into(),
            ))
        })??;
        self.invalidate_discovery_cache();
        Ok(result)
    }

    /// Searches the public skills directory (`skills.sh` or `PAMU_SKILLS_REGISTRY_URL`).
    pub async fn search_remote_skills(
        &self,
        request: SearchRemoteSkillsRequest,
    ) -> Result<SearchRemoteSkillsResult, RuntimeError> {
        search_remote_skills(&request)
            .await
            .map_err(RuntimeError::Extensions)
    }

    /// Downloads a public GitHub/GitLab archive off-lock, then installs into `.agents/skills` under lock.
    pub async fn install_remote_skill(
        &self,
        request: InstallRemoteSkillRequest,
        resolved_root: Option<ResolvedExecutionRoot>,
        config_roots: crate::extensions::ProviderConfigRoots,
    ) -> Result<ImportLocalSkillResult, RuntimeError> {
        let transport = crate::extensions::skills::ReqwestRemoteTransport;
        let downloaded =
            crate::extensions::skills::remote::download_remote_skill_archive(&request, &transport)
                .await
                .map_err(RuntimeError::Extensions)?;
        let _guard = self.skill_mutation_lock.lock().await;
        let manifest_path = self.managed_skills_manifest_path.clone();
        let exec_path = resolved_root.map(|r| r.execution_path);
        let result = tokio::task::spawn_blocking(move || {
            crate::extensions::skills::remote::install_downloaded_remote_skill_for_platform(
                &downloaded,
                &request,
                exec_path.as_deref(),
                &config_roots,
                &manifest_path,
                crate::extensions::HostPlatform::current(),
            )
            .map_err(RuntimeError::Extensions)
        })
        .await
        .map_err(|_| {
            RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                "Remote skill installation task interrupted".into(),
            ))
        })??;
        self.invalidate_discovery_cache();
        Ok(result)
    }

    /// Loads cached rules & skills from the independent LRU lock or runs read-only discovery off-thread.
    async fn load_or_discover_rules_and_skills(
        &self,
        cache_key: (String, String),
        workspace_id: Option<Uuid>,
        execution_path: Option<PathBuf>,
        active_provider: Option<&str>,
        config_roots: crate::extensions::ProviderConfigRoots,
        force_refresh: bool,
    ) -> Result<(DiscoveredProjectRules, DiscoveredSkills), RuntimeError> {
        let ttl = Duration::from_millis(EXTENSIONS_DISCOVERY_CACHE_TTL_MS);
        if !force_refresh
            && let Some((fetched_at, rules, skills)) = self
                .discovery_cache
                .lock()
                .expect("lock poisoned")
                .get(&cache_key)
                .cloned()
            && fetched_at.elapsed() < ttl
        {
            return Ok((rules, skills));
        }
        let provider_owned = active_provider.map(str::to_string);
        let manifest_path = self.managed_skills_manifest_path.clone();
        let computed = tokio::task::spawn_blocking(move || {
            let rules = discover_project_rules_with_roots(
                workspace_id,
                execution_path.as_deref(),
                provider_owned.as_deref(),
                &config_roots,
            );
            let skills = discover_skills_with_roots_and_manifest(
                workspace_id,
                execution_path.as_deref(),
                &config_roots,
                &[],
                provider_owned.as_deref(),
                Some(&manifest_path),
            );
            (rules, skills)
        })
        .await
        .map_err(|_| {
            RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                "Extension discovery task interrupted".into(),
            ))
        })?;

        self.discovery_cache.lock().expect("lock poisoned").put(
            cache_key,
            (Instant::now(), computed.0.clone(), computed.1.clone()),
        );
        Ok(computed)
    }
}
