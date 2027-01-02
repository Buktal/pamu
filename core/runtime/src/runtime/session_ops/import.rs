//! Runtime orchestration for external native session discovery (`list_native_sessions`)
//! and safe serial batch import (`import_native_sessions`): bounded pagination (100/page, 500 total,
//! 30s timeout), transactional ownership deduplication against `threads`, live external lock
//! enforcement with `import_as_copy` clone escape hatch, mandatory permission clamping (never
//! inheriting `full_access`), and bounded read-only history import.

use std::{path::PathBuf, sync::Arc, time::Duration};

use pamu_provider_api::{
    ExternalSessionLockStatus, ForkNativeSessionRequest, NativeSessionHistory,
    NativeSessionListRequest, NativeSessionOpError, NativeSessionSummary, PermissionMode,
    ProviderAdapter, ProviderLaunchSpec, ResolvedProviderInstance, WorkspaceBinding,
};
use tokio::time::timeout;
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{RuntimeCoreError, SessionOpsError},
    host_contracts::CommandFailureCode,
    model::Thread,
    session_ops::{
        ImportNativeSessionItem, ImportNativeSessionOutcome, ImportNativeSessionOutcomeKind,
        ImportNativeSessionsRequest, ImportNativeSessionsResult, ListNativeSessionsRequest,
        ListNativeSessionsResult, NATIVE_SESSION_IMPORT_MAX_BYTES, NATIVE_SESSION_IMPORT_MAX_TURNS,
        NATIVE_SESSION_SCAN_MAX_TOTAL, NATIVE_SESSION_SCAN_PAGE_SIZE,
        NATIVE_SESSION_SCAN_TIMEOUT_MS, NativeSessionImportCandidate,
    },
    storage::{MAX_THREAD_TITLE_CHARS, PersistImportedThreadInput, PersistImportedThreadOutcome},
    support::now_epoch_millis,
    workspace::{CanonicalWorkspace, canonicalize_local_workspace},
};

use crate::runtime::AgentRuntime;

/// Prefix framing cumulative runtime scan progress around opaque adapter pagination cursors.
const RUNTIME_SCAN_CURSOR_PREFIX: &str = "pamu:scan:";

/// Configurable capacity and timeout policy governing external native session discovery and import.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ImportPolicy {
    pub page_size: u32,
    pub max_scan_total: u32,
    pub scan_timeout: Duration,
    pub max_import_turns: usize,
    pub max_import_bytes: usize,
}

impl Default for ImportPolicy {
    /// Returns the production native session import limits (100/page, 500 max, 30s timeout, 200 turns, 4 MiB).
    fn default() -> Self {
        Self {
            page_size: NATIVE_SESSION_SCAN_PAGE_SIZE,
            max_scan_total: NATIVE_SESSION_SCAN_MAX_TOTAL,
            scan_timeout: Duration::from_millis(NATIVE_SESSION_SCAN_TIMEOUT_MS),
            max_import_turns: NATIVE_SESSION_IMPORT_MAX_TURNS,
            max_import_bytes: NATIVE_SESSION_IMPORT_MAX_BYTES,
        }
    }
}

/// Decodes a runtime pagination cursor into `(scanned_before, inner_adapter_cursor)`.
fn decode_runtime_cursor(cursor: Option<&str>) -> (u32, Option<String>) {
    let Some(raw) = cursor.map(str::trim).filter(|s| !s.is_empty()) else {
        return (0, None);
    };
    if let Some(rest) = raw.strip_prefix(RUNTIME_SCAN_CURSOR_PREFIX)
        && let Some((count_str, inner)) = rest.split_once(':')
        && let Ok(count) = count_str.parse::<u32>()
    {
        let inner_opt = (!inner.is_empty()).then(|| inner.to_string());
        return (count, inner_opt);
    }
    (0, Some(raw.to_string()))
}

/// Encodes `(scanned_so_far, inner_adapter_cursor)` into a stable runtime pagination token.
fn encode_runtime_cursor(scanned_so_far: u32, inner_cursor: &str) -> String {
    format!("{RUNTIME_SCAN_CURSOR_PREFIX}{scanned_so_far}:{inner_cursor}")
}

/// Preserves `ReadOnly` and `AutoEdit` while clamping `FullAccess` to `Ask`.
/// Returns `(effective_mode, permission_clamped)`.
fn clamp_imported_permission_mode(source_mode: Option<PermissionMode>) -> (PermissionMode, bool) {
    match source_mode {
        Some(PermissionMode::FullAccess) => (PermissionMode::Ask, true),
        Some(PermissionMode::AutoEdit) => (PermissionMode::AutoEdit, false),
        Some(PermissionMode::ReadOnly) => (PermissionMode::ReadOnly, false),
        Some(PermissionMode::Ask) | None => (PermissionMode::Ask, false),
    }
}

/// Validates that `adapter` supports native session listing (allowing dynamic capability peers
/// through to their live `initialize` handshake check).
fn validate_list_capability(adapter: &dyn ProviderAdapter) -> Result<(), RuntimeError> {
    let caps = adapter.description().capabilities;
    if caps.list_native_sessions || caps.dynamic_capabilities {
        return Ok(());
    }
    Err(RuntimeError::SessionOps(
        SessionOpsError::NativeSessionListUnsupported,
    ))
}

/// Maps adapter-level `NativeSessionOpError` onto `SessionOpsError` for top-level listing calls,
/// redacting any secrets or paths leaked in raw adapter error detail strings.
fn map_list_op_error(error: NativeSessionOpError, secret_values: &[String]) -> RuntimeError {
    let scrub = |raw: &str| crate::redaction::redact_secrets_with_values(raw, secret_values);
    match error {
        NativeSessionOpError::Unsupported => {
            RuntimeError::SessionOps(SessionOpsError::NativeSessionListUnsupported)
        }
        NativeSessionOpError::Timeout(detail) => {
            RuntimeError::SessionOps(SessionOpsError::NativeSessionScanTimeout(scrub(&detail)))
        }
        NativeSessionOpError::ExternalLockHeld { pid, process_name } => {
            RuntimeError::SessionOps(SessionOpsError::NativeSessionExternalLockHeld {
                pid,
                process_name,
            })
        }
        NativeSessionOpError::NotFound(detail) => {
            RuntimeError::SessionOps(SessionOpsError::NativeSessionNotFound(scrub(&detail)))
        }
        NativeSessionOpError::Protocol(detail) | NativeSessionOpError::Io(detail) => {
            RuntimeError::SessionOps(SessionOpsError::NativeSessionImportFailed(scrub(&detail)))
        }
    }
}

/// Maps adapter-level `NativeSessionOpError` onto `(CommandFailureCode, message)` for batch items,
/// redacting any secrets or paths leaked in raw adapter error detail strings.
fn map_item_op_error(
    error: NativeSessionOpError,
    secret_values: &[String],
) -> (CommandFailureCode, String) {
    let scrub = |raw: &str| crate::redaction::redact_secrets_with_values(raw, secret_values);
    match error {
        NativeSessionOpError::Unsupported => (
            CommandFailureCode::NativeSessionListUnsupported,
            "当前 Provider 不支持读取该原生会话".into(),
        ),
        NativeSessionOpError::Timeout(detail) => {
            (CommandFailureCode::NativeSessionScanTimeout, scrub(&detail))
        }
        NativeSessionOpError::ExternalLockHeld { pid, process_name } => (
            CommandFailureCode::NativeSessionExternalLockHeld,
            format_external_lock_message(pid, process_name.as_deref()),
        ),
        NativeSessionOpError::NotFound(detail) => {
            (CommandFailureCode::NativeSessionNotFound, scrub(&detail))
        }
        NativeSessionOpError::Protocol(detail) | NativeSessionOpError::Io(detail) => (
            CommandFailureCode::NativeSessionImportFailed,
            scrub(&detail),
        ),
    }
}

/// Builds a concise user-facing message explaining an active external CLI lock on a native session.
fn format_external_lock_message(pid: Option<u32>, process_name: Option<&str>) -> String {
    match (process_name, pid) {
        (Some(name), Some(pid)) => {
            format!("外部进程 {name} (PID {pid}) 正在占用该原生会话，可改用克隆副本导入")
        }
        (None, Some(pid)) => {
            format!("外部进程 (PID {pid}) 正在占用该原生会话，可改用克隆副本导入")
        }
        _ => "该原生会话正被外部终端占用，可改用克隆副本导入".into(),
    }
}

/// Clamps an optional imported title string to `MAX_THREAD_TITLE_CHARS` Unicode scalar values.
fn clamp_imported_title(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(MAX_THREAD_TITLE_CHARS).collect())
}

/// Constructs a `Failed` batch outcome entry for one native session item.
fn failed_outcome(
    native_session_id: String,
    code: CommandFailureCode,
    message: String,
) -> ImportNativeSessionOutcome {
    ImportNativeSessionOutcome {
        native_session_id,
        kind: ImportNativeSessionOutcomeKind::Failed,
        thread: None,
        existing_thread_id: None,
        imported_turn_count: 0,
        history_truncated: false,
        permission_clamped: false,
        failure_code: Some(code),
        message: Some(message),
    }
}

/// Resolved target workspace context for one imported native session item.
struct ResolvedImportWorkspace {
    workspace_id: Option<Uuid>,
    workspace_path: PathBuf,
    canonical_workspace: Option<CanonicalWorkspace>,
}

/// Constructs an imported `Thread` model prior to atomic SQLite persistence.
fn build_imported_thread_model(
    resolved: &ResolvedProviderInstance,
    sanitized_provider: ProviderLaunchSpec,
    target_workspace: &ResolvedImportWorkspace,
    bound_native_session: String,
    title: Option<String>,
    permission_mode: PermissionMode,
    now_ms: i64,
) -> Thread {
    Thread {
        id: Uuid::new_v4(),
        workspace_id: target_workspace.workspace_id,
        workspace: target_workspace.workspace_path.clone(),
        worktree_path: None,
        worktree_branch: None,
        execution_root_available: true,
        provider: sanitized_provider,
        instance_id: resolved.instance_id.clone(),
        instance_display_name: Some(resolved.display_name.clone()),
        instance_accent_color: resolved.accent_color,
        instance_deleted: false,
        title,
        is_title_locked: false,
        native_session_id: Some(bound_native_session),
        forked_from_thread_id: None,
        forked_from_turn_id: None,
        forked_from_turn_ordinal: None,
        side_chat_parent_thread_id: None,
        origin: crate::model::ThreadOrigin::Desktop,
        mcp_caller_label: None,
        mcp_parent_thread_id: None,
        import_source_provider_id: Some(resolved.runtime_launch.spec.provider.clone()),
        is_import_history_truncated: false,
        imported_at: Some(now_ms),
        context_usage: None,
        is_context_usage_pending: false,
        permission_mode,
        model_id: None,
        reasoning_effort: None,
        pinned_at: None,
        archived_at: None,
        tags: Vec::new(),
        created_at: now_ms,
        updated_at: now_ms,
    }
}

impl AgentRuntime {
    /// Resolves and validates an enabled provider instance plus its registered adapter for import operations.
    fn resolve_import_instance(
        &self,
        instance_id: &str,
    ) -> Result<(ResolvedProviderInstance, Arc<dyn ProviderAdapter>), RuntimeError> {
        let resolved = self.inner.instance_resolver.resolve_instance(instance_id)?;
        if !resolved.enabled {
            return Err(RuntimeError::Core(
                RuntimeCoreError::ProviderInstanceDisabled(resolved.display_name),
            ));
        }
        let adapter = self.provider(&resolved.runtime_launch.spec.provider)?;
        validate_list_capability(adapter.as_ref())?;
        Ok((resolved, adapter))
    }

    /// Enriches discovered adapter summaries with local native-session ownership and live external locks.
    async fn enrich_import_candidates(
        &self,
        resolved: &ResolvedProviderInstance,
        summaries: Vec<NativeSessionSummary>,
    ) -> Result<Vec<NativeSessionImportCandidate>, RuntimeError> {
        let instance_id = resolved.instance_id.clone();
        let owners = self
            .inner
            .store
            .read(move |store| {
                let mut found = Vec::with_capacity(summaries.len());
                for summary in summaries {
                    let owner = store
                        .find_native_session_owner(&instance_id, &summary.native_session_id)?;
                    found.push((summary, owner));
                }
                Ok(found)
            })
            .await?;
        let mut candidates = Vec::with_capacity(owners.len());
        for (summary, owner) in owners {
            let external_lock = match summary.external_lock_pid {
                Some(pid) => ExternalSessionLockStatus::Held {
                    pid: Some(pid),
                    process_name: Some(resolved.runtime_launch.spec.provider.clone()),
                },
                None => ExternalSessionLockStatus::Free,
            };
            candidates.push(NativeSessionImportCandidate {
                native_session_id: summary.native_session_id,
                instance_id: resolved.instance_id.clone(),
                provider: resolved.runtime_launch.spec.provider.clone(),
                title: summary.title,
                preview: summary.preview,
                workspace_path: summary.workspace_path,
                updated_at: summary.updated_at,
                created_at: summary.created_at,
                message_count: summary.message_count,
                model_id: summary.model_id,
                existing_thread_id: owner.as_ref().map(|m| m.thread_id),
                existing_thread_archived: owner.is_some_and(|m| m.archived),
                external_lock,
            });
        }
        Ok(candidates)
    }

    /// Scans discoverable external native sessions for `request.instance_id` with bounded cursor
    /// pagination (100/page, 500 max total, 30s wall-clock timeout) and enriches every candidate
    /// with local native-session ownership and live external lock status.
    pub async fn list_native_sessions(
        &self,
        request: ListNativeSessionsRequest,
    ) -> Result<ListNativeSessionsResult, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let (resolved, adapter) = self.resolve_import_instance(&request.instance_id)?;
        let policy = self.inner.options.import;

        let (scanned_before, inner_cursor) = decode_runtime_cursor(request.cursor.as_deref());
        let max_total = policy.max_scan_total.max(1);
        let remaining_budget = max_total.saturating_sub(scanned_before);
        if remaining_budget == 0 {
            return Ok(ListNativeSessionsResult {
                instance_id: resolved.instance_id,
                sessions: Vec::new(),
                next_cursor: None,
                truncated: true,
            });
        }

        let max_page = policy.page_size.max(1);
        let effective_limit = request
            .limit
            .unwrap_or(max_page)
            .clamp(1, max_page)
            .min(remaining_budget);

        let adapter_request = NativeSessionListRequest {
            workspace: request.workspace_path.clone(),
            limit: effective_limit,
            cursor: inner_cursor,
        };
        let list_future =
            adapter.list_native_sessions(adapter_request, resolved.runtime_launch.clone());
        let mut page = match timeout(policy.scan_timeout, list_future).await {
            Ok(Ok(page)) => page,
            Err(_) => {
                return Err(RuntimeError::SessionOps(
                    SessionOpsError::NativeSessionScanTimeout("扫描外部原生会话超时".into()),
                ));
            }
            Ok(Err(op_err)) => {
                return Err(map_list_op_error(
                    op_err,
                    &resolved.runtime_launch.runtime.secret_values,
                ));
            }
        };

        // Enforce both the 100-item per-page cap and the 500-item total budget even if an adapter over-returns.
        let page_cap = effective_limit.min(remaining_budget) as usize;
        let exceeded_cap = page.sessions.len() > page_cap;
        if exceeded_cap {
            page.sessions.truncate(page_cap);
        }
        let scanned_after = scanned_before.saturating_add(page.sessions.len() as u32);
        let hit_total_cap = scanned_after >= max_total;
        let has_more = page.next_cursor.is_some() || page.truncated || exceeded_cap;
        let truncated = if hit_total_cap {
            has_more
        } else {
            page.truncated || (exceeded_cap && page.next_cursor.is_none())
        };
        let next_cursor = if hit_total_cap {
            None
        } else {
            page.next_cursor
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|raw| encode_runtime_cursor(scanned_after, raw))
        };

        let candidates = self
            .enrich_import_candidates(&resolved, page.sessions)
            .await?;

        Ok(ListNativeSessionsResult {
            instance_id: resolved.instance_id,
            sessions: candidates,
            next_cursor,
            truncated,
        })
    }

    /// Serially imports selected external native sessions into Pamu threads while enforcing dual
    /// deduplication, external process lock checks, `import_as_copy` cloning, permission clamping,
    /// and bounded read-only history truncation.
    pub async fn import_native_sessions(
        &self,
        request: ImportNativeSessionsRequest,
    ) -> Result<ImportNativeSessionsResult, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
        }

        let (resolved, adapter) = self.resolve_import_instance(&request.instance_id)?;
        let mut outcomes = Vec::with_capacity(request.items.len());
        let mut imported_count = 0u32;
        let mut skipped_count = 0u32;
        let mut failed_count = 0u32;

        for item in request.items {
            self.ensure_not_shutting_down().await?;
            let outcome = self
                .import_single_native_session(&resolved, &adapter, item)
                .await?;
            match outcome.kind {
                ImportNativeSessionOutcomeKind::Imported => {
                    imported_count = imported_count.saturating_add(1);
                }
                ImportNativeSessionOutcomeKind::AlreadyImported
                | ImportNativeSessionOutcomeKind::Skipped => {
                    skipped_count = skipped_count.saturating_add(1);
                }
                ImportNativeSessionOutcomeKind::Failed => {
                    failed_count = failed_count.saturating_add(1);
                }
            }
            outcomes.push(outcome);
        }

        Ok(ImportNativeSessionsResult {
            outcomes,
            imported_count,
            skipped_count,
            failed_count,
        })
    }

    /// Pre-checks dual ownership and live external CLI locks before reading remote history.
    async fn preflight_import_guards(
        &self,
        resolved: &ResolvedProviderInstance,
        adapter: &Arc<dyn ProviderAdapter>,
        native_session: &str,
        item: &ImportNativeSessionItem,
    ) -> Result<Option<ImportNativeSessionOutcome>, RuntimeError> {
        if item.import_as_copy {
            return Ok(None);
        }
        let instance_id = resolved.instance_id.clone();
        let session_id = native_session.to_string();
        let existing = self
            .inner
            .store
            .read(move |store| store.find_native_session_owner(&instance_id, &session_id))
            .await?;
        if let Some(owner) = existing {
            return Ok(Some(ImportNativeSessionOutcome {
                native_session_id: native_session.to_string(),
                kind: ImportNativeSessionOutcomeKind::AlreadyImported,
                thread: None,
                existing_thread_id: Some(owner.thread_id),
                imported_turn_count: 0,
                history_truncated: false,
                permission_clamped: false,
                failure_code: None,
                message: None,
            }));
        }
        let lock_future = adapter.check_native_session_external_lock(
            native_session.to_string(),
            item.workspace_path.clone(),
            resolved.runtime_launch.clone(),
        );
        let lock_status = match timeout(self.inner.options.import.scan_timeout, lock_future).await {
            Ok(res) => res.unwrap_or(ExternalSessionLockStatus::Free),
            Err(_) => {
                return Ok(Some(failed_outcome(
                    native_session.to_string(),
                    CommandFailureCode::NativeSessionScanTimeout,
                    "检查原生会话外部占用超时".into(),
                )));
            }
        };
        if let ExternalSessionLockStatus::Held { pid, process_name } = lock_status {
            return Ok(Some(failed_outcome(
                native_session.to_string(),
                CommandFailureCode::NativeSessionExternalLockHeld,
                format_external_lock_message(pid, process_name.as_deref()),
            )));
        }
        Ok(None)
    }

    /// Reads bounded read-only history for one native session within the configured scan timeout.
    async fn read_import_history(
        &self,
        resolved: &ResolvedProviderInstance,
        adapter: &Arc<dyn ProviderAdapter>,
        native_session: &str,
        workspace_path: Option<PathBuf>,
    ) -> Result<NativeSessionHistory, Box<ImportNativeSessionOutcome>> {
        let future = adapter.read_native_session_history(
            native_session.to_string(),
            workspace_path,
            resolved.runtime_launch.clone(),
        );
        match timeout(self.inner.options.import.scan_timeout, future).await {
            Ok(Ok(history)) => Ok(history),
            Ok(Err(op_err)) => {
                let (code, msg) =
                    map_item_op_error(op_err, &resolved.runtime_launch.runtime.secret_values);
                Err(Box::new(failed_outcome(
                    native_session.to_string(),
                    code,
                    msg,
                )))
            }
            Err(_) => Err(Box::new(failed_outcome(
                native_session.to_string(),
                CommandFailureCode::NativeSessionScanTimeout,
                "读取原生会话历史超时".into(),
            ))),
        }
    }

    /// Resolves the bound native session ID, cloning an isolated copy when `import_as_copy` is set.
    async fn resolve_bound_native_session(
        &self,
        resolved: &ResolvedProviderInstance,
        adapter: &Arc<dyn ProviderAdapter>,
        native_session: &str,
        target_workspace: &ResolvedImportWorkspace,
        history: &NativeSessionHistory,
        import_as_copy: bool,
    ) -> Result<(String, Option<String>), Box<ImportNativeSessionOutcome>> {
        if !import_as_copy {
            return Ok((native_session.to_string(), None));
        }
        let fork_future = adapter.fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: native_session.to_string(),
                workspace: target_workspace.workspace_path.clone(),
                target_workspace: None,
                up_to_turn_ordinal: None,
                up_to_native_ref: None,
                title: history.title.clone(),
            },
            resolved.runtime_launch.clone(),
        );
        let cloned = match timeout(self.inner.options.fork.native_timeout, fork_future).await {
            Ok(Ok(res)) => res,
            Ok(Err(op_err)) => {
                let (code, msg) =
                    map_item_op_error(op_err, &resolved.runtime_launch.runtime.secret_values);
                return Err(Box::new(failed_outcome(
                    native_session.to_string(),
                    code,
                    msg,
                )));
            }
            Err(_) => {
                return Err(Box::new(failed_outcome(
                    native_session.to_string(),
                    CommandFailureCode::ForkTimeout,
                    "克隆原生会话副本超时".into(),
                )));
            }
        };
        let cloned_id = cloned.native_session_id.trim().to_string();
        if cloned_id.is_empty() || cloned_id == native_session {
            return Err(Box::new(failed_outcome(
                native_session.to_string(),
                CommandFailureCode::ForkFailed,
                "Provider 未返回独立的原生会话副本标识".into(),
            )));
        }
        Ok((cloned_id, cloned.title))
    }

    /// Executes the full safe-import pipeline for one external native session item.
    async fn import_single_native_session(
        &self,
        resolved: &ResolvedProviderInstance,
        adapter: &Arc<dyn ProviderAdapter>,
        item: ImportNativeSessionItem,
    ) -> Result<ImportNativeSessionOutcome, RuntimeError> {
        let native_session = item.native_session_id.trim().to_string();
        if native_session.is_empty() {
            return Ok(failed_outcome(
                native_session,
                CommandFailureCode::NativeSessionNotFound,
                "缺少有效的原生会话标识".into(),
            ));
        }
        if let Some(short_circuit) = self
            .preflight_import_guards(resolved, adapter, &native_session, &item)
            .await?
        {
            return Ok(short_circuit);
        }
        let history = match self
            .read_import_history(
                resolved,
                adapter,
                &native_session,
                item.workspace_path.clone(),
            )
            .await
        {
            Ok(history) => history,
            Err(outcome) => return Ok(*outcome),
        };

        let mut sanitized_provider: ProviderLaunchSpec = resolved.sanitized_spec.clone();
        sanitized_provider.instance_id = Some(resolved.instance_id.clone());
        let workspace_binding = adapter.workspace_binding(&sanitized_provider);
        let target_workspace = match self
            .resolve_import_workspace(workspace_binding, &item, history.workspace_path.as_ref())
            .await
        {
            Ok(ws) => ws,
            Err(err) => {
                return Ok(failed_outcome(
                    native_session,
                    err.code(),
                    err.summary().to_string(),
                ));
            }
        };

        let (bound_native_session, forked_title) = match self
            .resolve_bound_native_session(
                resolved,
                adapter,
                &native_session,
                &target_workspace,
                &history,
                item.import_as_copy,
            )
            .await
        {
            Ok(res) => res,
            Err(outcome) => return Ok(*outcome),
        };

        let (permission_mode, permission_clamped) =
            clamp_imported_permission_mode(history.source_permission_mode);
        let now_ms = now_epoch_millis();
        let thread = build_imported_thread_model(
            resolved,
            sanitized_provider,
            &target_workspace,
            bound_native_session,
            clamp_imported_title(forked_title.as_deref().or(history.title.as_deref())),
            permission_mode,
            now_ms,
        );

        {
            let state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
        }
        let max_turns = self.inner.options.import.max_import_turns;
        let max_bytes = self.inner.options.import.max_import_bytes;
        let continuation_identity = adapter.continuation_identity(&resolved.runtime_launch);
        let persisted = self
            .inner
            .store
            .write(move |store| {
                store.persist_imported_thread(
                    PersistImportedThreadInput {
                        thread,
                        continuation_identity,
                        canonical_workspace: target_workspace.canonical_workspace,
                        imported_turns: history.turns,
                        adapter_truncated: history.truncated,
                        max_turns,
                        max_bytes,
                    },
                    now_ms,
                )
            })
            .await?;

        Ok(self
            .finalize_import_outcome(native_session, permission_clamped, persisted)
            .await)
    }

    /// Converts a transactional storage import outcome into the public `ImportNativeSessionOutcome`.
    async fn finalize_import_outcome(
        &self,
        native_session_id: String,
        permission_clamped: bool,
        persisted: PersistImportedThreadOutcome,
    ) -> ImportNativeSessionOutcome {
        match persisted {
            PersistImportedThreadOutcome::Imported {
                thread,
                imported_turn_count,
                history_truncated,
            } => {
                let mut thread = *thread;
                self.annotate_thread_instance_status(&mut thread).await;
                ImportNativeSessionOutcome {
                    native_session_id,
                    kind: ImportNativeSessionOutcomeKind::Imported,
                    thread: Some(thread),
                    existing_thread_id: None,
                    imported_turn_count,
                    history_truncated,
                    permission_clamped,
                    failure_code: None,
                    message: None,
                }
            }
            PersistImportedThreadOutcome::AlreadyImported { existing_thread_id } => {
                ImportNativeSessionOutcome {
                    native_session_id,
                    kind: ImportNativeSessionOutcomeKind::AlreadyImported,
                    thread: None,
                    existing_thread_id: Some(existing_thread_id),
                    imported_turn_count: 0,
                    history_truncated: false,
                    permission_clamped: false,
                    failure_code: None,
                    message: None,
                }
            }
        }
    }

    /// Resolves the target workspace ID and canonical path for an imported native session item.
    async fn resolve_import_workspace(
        &self,
        binding: WorkspaceBinding,
        item: &ImportNativeSessionItem,
        history_workspace: Option<&PathBuf>,
    ) -> Result<ResolvedImportWorkspace, RuntimeError> {
        match binding {
            WorkspaceBinding::Remote => {
                let path = item
                    .workspace_path
                    .clone()
                    .or_else(|| history_workspace.cloned())
                    .filter(|p| !p.as_os_str().is_empty())
                    .ok_or(RuntimeError::Core(RuntimeCoreError::WorkspaceNotFound))?;
                Ok(ResolvedImportWorkspace {
                    workspace_id: None,
                    workspace_path: path,
                    canonical_workspace: None,
                })
            }
            WorkspaceBinding::Local => {
                if let Some(workspace_id) = item.workspace_id {
                    let stored = self
                        .inner
                        .store
                        .read(move |store| store.workspace(workspace_id))
                        .await?;
                    return Ok(ResolvedImportWorkspace {
                        workspace_id: Some(stored.id),
                        workspace_path: stored.path,
                        canonical_workspace: None,
                    });
                }
                let raw_path = item
                    .workspace_path
                    .as_ref()
                    .or(history_workspace)
                    .ok_or(RuntimeError::Core(RuntimeCoreError::WorkspaceNotFound))?;
                let canonical = canonicalize_local_workspace(raw_path)?;
                Ok(ResolvedImportWorkspace {
                    workspace_id: None,
                    workspace_path: canonical.path.clone(),
                    canonical_workspace: Some(canonical),
                })
            }
        }
    }
}
