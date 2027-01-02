//! Runtime orchestration for native thread forking: pre-flight validation,
//! active native session resolution,
//! 30-second bounded native fork execution, and atomic child-thread SQLite persistence.

use std::{path::PathBuf, sync::Arc, time::Duration};

use pamu_provider_api::{
    ForkNativeSessionRequest, NativeSessionOpError, ProviderAdapter, ProviderCapabilities,
    ProviderLaunchSpec, ResolvedProviderInstance, TurnStatus, WorkspaceBinding,
};
use tokio::time::timeout;
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{RuntimeCoreError, SessionOpsError},
    model::{Thread, Turn, TurnItem},
    session_ops::{
        ForkThreadRequest, ForkThreadResult, ForkThreadTarget, THREAD_FORK_NATIVE_TIMEOUT_MS,
        TurnKind,
    },
    storage::{MAX_THREAD_TITLE_CHARS, PersistForkedThreadInput, normalize_and_validate_title},
    support::now_epoch_millis,
};

use crate::runtime::AgentRuntime;

/// Configurable timeout policy governing native provider session fork calls.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ForkPolicy {
    pub native_timeout: Duration,
}

impl Default for ForkPolicy {
    /// Returns the production 30-second upper bound for a single native session fork call.
    fn default() -> Self {
        Self {
            native_timeout: Duration::from_millis(THREAD_FORK_NATIVE_TIMEOUT_MS),
        }
    }
}

/// Newly created managed worktree destination supplied by `ManagedWorktreeService::fork_thread`.
#[derive(Clone, Debug)]
pub(crate) struct ForkWorktreeDestination {
    pub worktree_toplevel: PathBuf,
    pub execution_path: PathBuf,
    pub branch: Option<String>,
}

/// Validated, pre-flight fork execution plan produced before any managed worktree is created.
pub(crate) struct PreparedForkPlan {
    pub source_thread: Thread,
    pub source_turn_id: Option<Uuid>,
    pub source_turn_ordinal: Option<u32>,
    pub copied_turns: Vec<Turn>,
    pub target_instance: ResolvedProviderInstance,
    pub target_adapter: Arc<dyn ProviderAdapter>,
    pub source_native_session_id: String,
    pub is_earlier_turn: bool,
    pub up_to_turn_ordinal: Option<u32>,
    pub requested_title: Option<String>,
}

/// Builds the default derived child title when the caller did not specify a custom title.
fn derive_forked_title(source_title: Option<&str>, adapter_title: Option<&str>) -> String {
    if let Some(title) = adapter_title
        .map(str::trim)
        .filter(|s| !s.is_empty() && Some(*s) != source_title)
    {
        return clamp_title_chars(title);
    }
    match source_title.map(str::trim).filter(|s| !s.is_empty()) {
        Some(base) => {
            const SUFFIX: &str = " (分叉)";
            let suffix_chars = SUFFIX.chars().count();
            let max_base = MAX_THREAD_TITLE_CHARS.saturating_sub(suffix_chars);
            let truncated: String = base.chars().take(max_base).collect();
            format!("{truncated}{SUFFIX}")
        }
        None => "分叉线程".to_string(),
    }
}

/// Clamps a title string to `MAX_THREAD_TITLE_CHARS` Unicode scalar values.
fn clamp_title_chars(raw: &str) -> String {
    raw.chars().take(MAX_THREAD_TITLE_CHARS).collect()
}

/// Resolves the raw native session ID corresponding to `target_instance_id` on `source_thread`.
fn resolve_source_binding(
    source_thread: &Thread,
    target_instance_id: &str,
) -> Result<String, RuntimeError> {
    if target_instance_id == source_thread.instance_id
        && let Some(native_session_id) = source_thread
            .native_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        return Ok(native_session_id.to_string());
    }
    Err(RuntimeError::SessionOps(
        SessionOpsError::ForkSourceBindingMissing,
    ))
}

/// Returns whether `turn` belongs to the target instance segment being forked.
fn turn_belongs_to_instance(
    turn: &Turn,
    target_instance_id: &str,
    source_thread_instance_id: &str,
) -> bool {
    if turn.kind == TurnKind::Compaction {
        return false;
    }
    turn.instance_id
        .as_deref()
        .unwrap_or(source_thread_instance_id)
        == target_instance_id
}

/// Validates adapter capability gates against static or live negotiated capabilities.
fn validate_fork_capabilities(
    adapter: &dyn ProviderAdapter,
    negotiated: Option<ProviderCapabilities>,
    is_earlier_turn: bool,
) -> Result<(), RuntimeError> {
    let static_caps = adapter.description().capabilities;
    if let Some(caps) = negotiated {
        if !caps.fork_session {
            return Err(RuntimeError::SessionOps(SessionOpsError::ForkUnsupported));
        }
        if is_earlier_turn && !caps.fork_at_turn {
            return Err(RuntimeError::SessionOps(
                SessionOpsError::ForkAtTurnUnsupported,
            ));
        }
        return Ok(());
    }
    if is_earlier_turn && !static_caps.fork_at_turn {
        return Err(RuntimeError::SessionOps(
            SessionOpsError::ForkAtTurnUnsupported,
        ));
    }
    // Dynamic capability adapters discover `session/fork` during the live initialize handshake;
    // static adapters declare `fork_session` directly in their descriptor.
    if !static_caps.fork_session && !static_caps.dynamic_capabilities {
        return Err(RuntimeError::SessionOps(SessionOpsError::ForkUnsupported));
    }
    Ok(())
}

/// Maps provider-level `NativeSessionOpError` failures onto structured `SessionOpsError` variants,
/// redacting any secrets or paths leaked in raw adapter detail strings.
fn map_native_fork_error(
    error: NativeSessionOpError,
    is_earlier_turn: bool,
    secret_values: &[String],
) -> RuntimeError {
    let scrub = |raw: &str| crate::redaction::redact_secrets_with_values(raw, secret_values);
    match error {
        NativeSessionOpError::Unsupported => RuntimeError::SessionOps(if is_earlier_turn {
            SessionOpsError::ForkAtTurnUnsupported
        } else {
            SessionOpsError::ForkUnsupported
        }),
        NativeSessionOpError::Timeout(detail) => {
            RuntimeError::SessionOps(SessionOpsError::ForkTimeout(scrub(&detail)))
        }
        NativeSessionOpError::ExternalLockHeld { .. } => {
            RuntimeError::SessionOps(SessionOpsError::ForkFailed(scrub(&error.to_string())))
        }
        NativeSessionOpError::NotFound(detail)
        | NativeSessionOpError::Protocol(detail)
        | NativeSessionOpError::Io(detail) => {
            RuntimeError::SessionOps(SessionOpsError::ForkFailed(scrub(&detail)))
        }
    }
}

/// Selected turn prefix, fork boundary metadata, and target instance resolved before native fork.
struct SelectedForkTurnSlice {
    copied_turns: Vec<Turn>,
    source_turn_id: Option<Uuid>,
    source_turn_ordinal: Option<u32>,
    target_instance_id: String,
}

/// Locates `target_turn_id` in `all_turns` and ensures it is a terminal non-compaction turn.
pub(super) fn find_terminal_standard_turn(
    all_turns: &[Turn],
    target_turn_id: Uuid,
) -> Result<(usize, &Turn), RuntimeError> {
    let target_idx = all_turns
        .iter()
        .position(|turn| turn.id == target_turn_id)
        .ok_or(RuntimeError::Core(RuntimeCoreError::TurnNotFound))?;
    let target_turn = &all_turns[target_idx];
    if target_turn.kind == TurnKind::Compaction
        || !matches!(
            target_turn.status,
            TurnStatus::Completed | TurnStatus::Failed | TurnStatus::Interrupted
        )
    {
        return Err(RuntimeError::SessionOps(
            SessionOpsError::ForkActiveTurnBlocked,
        ));
    }
    Ok((target_idx, target_turn))
}

/// Selects the copied turn prefix, fork boundary metadata, and target instance for a fork request.
fn select_fork_turn_slice(
    source_thread: &Thread,
    all_turns: &[Turn],
    up_to_turn_id: Option<Uuid>,
) -> Result<SelectedForkTurnSlice, RuntimeError> {
    if let Some(target_turn_id) = up_to_turn_id {
        let (target_idx, target_turn) = find_terminal_standard_turn(all_turns, target_turn_id)?;
        let target_instance_id = target_turn
            .instance_id
            .clone()
            .unwrap_or_else(|| source_thread.instance_id.clone());
        Ok(SelectedForkTurnSlice {
            copied_turns: all_turns[..=target_idx].to_vec(),
            source_turn_id: Some(target_turn_id),
            source_turn_ordinal: Some(target_turn.ordinal),
            target_instance_id,
        })
    } else {
        Ok(SelectedForkTurnSlice {
            copied_turns: all_turns.to_vec(),
            source_turn_id: None,
            source_turn_ordinal: None,
            target_instance_id: source_thread.instance_id.clone(),
        })
    }
}

/// Shared parameters for building a derived child `Thread` record (fork or clean rewind).
pub(super) struct ChildThreadSpec<'a> {
    pub(super) source_thread: &'a Thread,
    pub(super) target_instance: &'a ResolvedProviderInstance,
    pub(super) requested_title: Option<String>,
    pub(super) adapter_title: Option<&'a str>,
    pub(super) worktree_dest: Option<&'a ForkWorktreeDestination>,
    pub(super) native_session_id: Option<String>,
    pub(super) source_turn_id: Option<Uuid>,
    pub(super) source_turn_ordinal: Option<u32>,
    pub(super) now_ms: i64,
}

/// Constructs a derived child `Thread` record shared between native fork and clean turn-1 rewind.
pub(super) fn build_child_thread_record(spec: ChildThreadSpec<'_>) -> Thread {
    let (child_workspace, child_worktree_path, child_worktree_branch) = match spec.worktree_dest {
        Some(dest) => (
            dest.execution_path.clone(),
            Some(dest.worktree_toplevel.clone()),
            dest.branch.clone(),
        ),
        None => (
            spec.source_thread.workspace.clone(),
            spec.source_thread.worktree_path.clone(),
            spec.source_thread.worktree_branch.clone(),
        ),
    };
    let (child_title, is_title_locked) = match spec.requested_title {
        Some(explicit) => (Some(explicit), true),
        None => (
            Some(derive_forked_title(
                spec.source_thread.title.as_deref(),
                spec.adapter_title,
            )),
            false,
        ),
    };
    let mut sanitized_provider: ProviderLaunchSpec = spec.target_instance.sanitized_spec.clone();
    sanitized_provider.instance_id = Some(spec.target_instance.instance_id.clone());
    let same_instance = spec.target_instance.instance_id == spec.source_thread.instance_id;
    Thread {
        id: Uuid::new_v4(),
        workspace_id: spec.source_thread.workspace_id,
        workspace: child_workspace,
        worktree_path: child_worktree_path,
        worktree_branch: child_worktree_branch,
        execution_root_available: true,
        provider: sanitized_provider,
        instance_id: spec.target_instance.instance_id.clone(),
        instance_display_name: Some(spec.target_instance.display_name.clone()),
        instance_accent_color: spec.target_instance.accent_color,
        instance_deleted: false,
        title: child_title,
        is_title_locked,
        native_session_id: spec.native_session_id,
        forked_from_thread_id: Some(spec.source_thread.id),
        forked_from_turn_id: spec.source_turn_id,
        forked_from_turn_ordinal: spec.source_turn_ordinal,
        side_chat_parent_thread_id: None,
        origin: crate::model::ThreadOrigin::Desktop,
        mcp_caller_label: None,
        mcp_parent_thread_id: None,
        import_source_provider_id: None,
        is_import_history_truncated: false,
        imported_at: None,
        context_usage: None,
        is_context_usage_pending: false,
        permission_mode: spec.source_thread.permission_mode,
        model_id: same_instance
            .then(|| spec.source_thread.model_id.clone())
            .flatten(),
        reasoning_effort: same_instance
            .then(|| spec.source_thread.reasoning_effort.clone())
            .flatten(),
        pinned_at: None,
        archived_at: None,
        tags: Vec::new(),
        created_at: spec.now_ms,
        updated_at: spec.now_ms,
    }
}

/// Constructs the child `Thread` record and trailing `TurnItem::ForkNotice` for a completed native fork.
fn build_forked_child_records(
    plan: &PreparedForkPlan,
    worktree_dest: Option<&ForkWorktreeDestination>,
    new_native_session: String,
    native_title: Option<&str>,
    now_ms: i64,
) -> (Thread, TurnItem) {
    let child_thread = build_child_thread_record(ChildThreadSpec {
        source_thread: &plan.source_thread,
        target_instance: &plan.target_instance,
        requested_title: plan.requested_title.clone(),
        adapter_title: native_title,
        worktree_dest,
        native_session_id: Some(new_native_session),
        source_turn_id: plan.source_turn_id,
        source_turn_ordinal: plan.source_turn_ordinal,
        now_ms,
    });
    let fork_notice = TurnItem::ForkNotice {
        id: format!("fork-notice-{}", Uuid::new_v4()),
        source_thread_id: plan.source_thread.id,
        source_thread_title: plan.source_thread.title.clone(),
        source_turn_id: plan.source_turn_id,
        source_turn_ordinal: plan.source_turn_ordinal,
        created_at: now_ms,
    };
    (child_thread, fork_notice)
}

/// Trims and validates an optional requested child thread title, treating blank strings as `None`.
pub(super) fn normalize_optional_title(
    title: Option<&str>,
) -> Result<Option<String>, RuntimeError> {
    title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(normalize_and_validate_title)
        .transpose()
}

/// Checks thread mutability, blocks compaction or live standard turns when `block_live_standard_turns`
/// is set, and returns negotiated capabilities plus whether a standard turn is currently live.
pub(super) async fn check_fork_turn_state(
    runtime: &AgentRuntime,
    source_thread_id: Uuid,
    block_live_standard_turns: bool,
) -> Result<(Option<ProviderCapabilities>, bool), RuntimeError> {
    let state = runtime.inner.state.lock().await;
    state.ensure_thread_mutable(source_thread_id)?;
    let work_status = state.thread_work_status(source_thread_id);
    let has_compaction_work = work_status.has_compaction_work();
    let live_work = work_status.has_any_blocking_work();
    // Whole-thread forks require idle state; historical turn forks and turn-1 rewinds may run
    // alongside a later standard turn as long as no compaction or pending interaction is active.
    if has_compaction_work
        || work_status.pending_interaction
        || (block_live_standard_turns && live_work)
    {
        return Err(RuntimeError::SessionOps(
            SessionOpsError::ForkActiveTurnBlocked,
        ));
    }
    Ok((
        state
            .connections
            .get(&source_thread_id)
            .and_then(|conn| conn.negotiated_capabilities),
        live_work,
    ))
}

impl AgentRuntime {
    /// Resolves the target provider instance and adapter for a fork or rewind, rejecting new
    /// worktrees on remote-bound workspaces.
    pub(super) fn resolve_fork_target_instance(
        &self,
        source_thread: &Thread,
        target_instance_id: &str,
        target: ForkThreadTarget,
    ) -> Result<(ResolvedProviderInstance, Arc<dyn ProviderAdapter>), RuntimeError> {
        let target_instance = self
            .inner
            .instance_resolver
            .resolve_for_fork(target_instance_id, source_thread)?;
        let target_adapter = self.provider(&target_instance.runtime_launch.spec.provider)?;
        if target == ForkThreadTarget::NewWorktree
            && target_adapter.workspace_binding(&target_instance.runtime_launch.spec)
                == WorkspaceBinding::Remote
        {
            return Err(RuntimeError::Core(RuntimeCoreError::InvalidExecutionRoot));
        }
        Ok((target_instance, target_adapter))
    }

    /// Validates fork capabilities using live negotiated capabilities (for same-instance targets)
    /// or cached probe capabilities before falling back to static adapter descriptors.
    pub(super) fn validate_effective_fork_capabilities(
        &self,
        source_instance_id: &str,
        target_instance_id: &str,
        target_instance: &ResolvedProviderInstance,
        target_adapter: &dyn ProviderAdapter,
        negotiated_caps: Option<ProviderCapabilities>,
        is_earlier_turn: bool,
    ) -> Result<(), RuntimeError> {
        let effective_negotiated = (target_instance_id == source_instance_id)
            .then_some(negotiated_caps)
            .flatten()
            .or_else(|| self.cached_probe_capabilities(&target_instance.runtime_launch));
        validate_fork_capabilities(target_adapter, effective_negotiated, is_earlier_turn)
    }

    /// Performs full pre-flight validation for `request` without mutating SQLite or disk state.
    /// Rejects active turns/compactions/interactions, missing bindings, deleted historical instances,
    /// unsupported capabilities, and invalid targets before any managed worktree is created.
    pub(crate) async fn prepare_fork_plan(
        &self,
        request: &ForkThreadRequest,
    ) -> Result<PreparedForkPlan, RuntimeError> {
        let requested_title = normalize_optional_title(request.title.as_deref())?;

        let (negotiated_caps, has_live_turn_work) = check_fork_turn_state(
            self,
            request.source_thread_id,
            request.up_to_turn_id.is_none(),
        )
        .await?;
        let source_thread_id = request.source_thread_id;
        self.flush_committing_turns(source_thread_id).await?;
        let full = self
            .inner
            .store
            .read(move |store| store.load_full_thread_for_export(source_thread_id))
            .await?;
        let (source_thread, all_turns) = (full.thread, full.turns);

        let SelectedForkTurnSlice {
            copied_turns,
            source_turn_id,
            source_turn_ordinal,
            target_instance_id,
        } = select_fork_turn_slice(&source_thread, &all_turns, request.up_to_turn_id)?;
        let source_native_session_id = resolve_source_binding(&source_thread, &target_instance_id)?;
        let (target_instance, target_adapter) =
            self.resolve_fork_target_instance(&source_thread, &target_instance_id, request.target)?;

        let segment_start = all_turns
            .iter()
            .rposition(|turn| {
                turn.kind != TurnKind::Compaction
                    && !turn_belongs_to_instance(
                        turn,
                        &target_instance_id,
                        &source_thread.instance_id,
                    )
            })
            .map_or(0, |idx| idx + 1);
        if request.up_to_turn_id.is_some() && copied_turns.len() <= segment_start {
            return Err(RuntimeError::SessionOps(
                SessionOpsError::ForkSourceBindingMissing,
            ));
        }
        let count_instance_turns = |slice: &[Turn]| {
            slice
                .iter()
                .filter(|turn| {
                    turn_belongs_to_instance(turn, &target_instance_id, &source_thread.instance_id)
                })
                .count()
        };
        let binding_total_turns = count_instance_turns(&all_turns[segment_start..]);
        let binding_copied_turns = count_instance_turns(&copied_turns[segment_start..]);
        let is_earlier_turn = request.up_to_turn_id.is_some()
            && (has_live_turn_work || binding_copied_turns < binding_total_turns);
        let up_to_turn_ordinal = is_earlier_turn.then_some(binding_copied_turns.max(1) as u32);
        self.validate_effective_fork_capabilities(
            &source_thread.instance_id,
            &target_instance_id,
            &target_instance,
            target_adapter.as_ref(),
            negotiated_caps,
            is_earlier_turn,
        )?;

        Ok(PreparedForkPlan {
            source_thread,
            source_turn_id,
            source_turn_ordinal,
            copied_turns,
            target_instance,
            target_adapter,
            source_native_session_id,
            is_earlier_turn,
            up_to_turn_ordinal,
            requested_title,
        })
    }

    /// Clones attachments off-lock and atomically persists the forked child thread, cleaning up
    /// cloned attachment files on any persistence or mutability failure.
    async fn clone_and_persist_forked_thread(
        &self,
        source_thread_id: Uuid,
        child_thread: Thread,
        continuation_identity: Option<String>,
        mut copied_turns: Vec<Turn>,
        fork_notice: crate::model::TurnItem,
        now_ms: i64,
    ) -> Result<Thread, RuntimeError> {
        let child_thread_id = child_thread.id;
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(source_thread_id)?;
        }
        let attachments_mgr = self.inner.attachments.clone();
        copied_turns = tokio::task::spawn_blocking(move || {
            attachments_mgr.clone_thread_attachments(
                source_thread_id,
                child_thread_id,
                &mut copied_turns,
            )?;
            Ok::<Vec<Turn>, RuntimeError>(copied_turns)
        })
        .await
        .map_err(|err| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                format!("fork attachment clone task failed: {err}"),
            )))
        })??;

        let mutability = {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(source_thread_id)
        };
        let persisted = match mutability {
            Ok(()) => {
                self.inner
                    .store
                    .write(move |store| {
                        store.persist_forked_thread(
                            PersistForkedThreadInput {
                                child_thread,
                                continuation_identity,
                                copied_turns,
                                fork_notice,
                            },
                            now_ms,
                        )
                    })
                    .await
            }
            Err(err) => Err(err),
        };
        match persisted {
            Ok(thread) => Ok(thread),
            Err(err) => {
                let attachments_cleanup = self.inner.attachments.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    attachments_cleanup.delete_thread_dir(child_thread_id);
                })
                .await;
                Err(err)
            }
        }
    }

    /// Executes only the 30-second bounded native provider session fork step without persisting to SQLite.
    pub(super) async fn run_native_fork_step(
        &self,
        plan: &PreparedForkPlan,
        worktree_dest: Option<&ForkWorktreeDestination>,
    ) -> Result<pamu_provider_api::ForkNativeSessionResult, RuntimeError> {
        let native_request = ForkNativeSessionRequest {
            workspace: plan.source_thread.execution_root().to_path_buf(),
            target_workspace: worktree_dest.map(|d| d.execution_path.clone()),
            source_native_session_id: plan.source_native_session_id.clone(),
            up_to_turn_ordinal: plan.up_to_turn_ordinal,
            up_to_native_ref: None,
            title: plan.requested_title.clone(),
        };
        let fork_future = plan
            .target_adapter
            .fork_native_session(native_request, plan.target_instance.runtime_launch.clone());
        let native_result = match timeout(self.inner.options.fork.native_timeout, fork_future).await
        {
            Ok(Ok(res)) => res,
            Ok(Err(op_err)) => {
                return Err(map_native_fork_error(
                    op_err,
                    plan.is_earlier_turn,
                    &plan.target_instance.runtime_launch.runtime.secret_values,
                ));
            }
            Err(_) => {
                return Err(RuntimeError::SessionOps(SessionOpsError::ForkTimeout(
                    format!(
                        "原生会话分叉超过 {} 秒上限",
                        self.inner.options.fork.native_timeout.as_secs().max(1)
                    ),
                )));
            }
        };
        let new_native_session = native_result.native_session_id.trim();
        if new_native_session.is_empty() || new_native_session == plan.source_native_session_id {
            return Err(RuntimeError::SessionOps(SessionOpsError::ForkFailed(
                "Provider 未返回独立的新原生会话标识".into(),
            )));
        }
        Ok(native_result)
    }

    /// Persists a completed native fork result into SQLite, cloning copied turn attachments and seeding caches.
    pub(super) async fn persist_forked_plan_result(
        &self,
        plan: PreparedForkPlan,
        worktree_dest: Option<ForkWorktreeDestination>,
        native_result: pamu_provider_api::ForkNativeSessionResult,
    ) -> Result<ForkThreadResult, RuntimeError> {
        let created_worktree = worktree_dest.is_some();
        let new_native_session = native_result.native_session_id.trim().to_string();
        let now_ms = now_epoch_millis();
        let (child_thread, fork_notice) = build_forked_child_records(
            &plan,
            worktree_dest.as_ref(),
            new_native_session,
            native_result.title.as_deref(),
            now_ms,
        );
        let continuation_identity = native_result.continuation_identity.or_else(|| {
            plan.target_adapter
                .continuation_identity(&plan.target_instance.runtime_launch)
        });
        let mut persisted = self
            .clone_and_persist_forked_thread(
                plan.source_thread.id,
                child_thread,
                continuation_identity,
                plan.copied_turns,
                fork_notice,
                now_ms,
            )
            .await?;
        {
            let mut state = self.inner.state.lock().await;
            state.seed_thread_seq(persisted.id, 0);
            state.cache_thread_meta(&persisted);
        }
        self.annotate_thread_instance_status(&mut persisted).await;

        Ok(ForkThreadResult {
            thread: persisted,
            source_thread_id: plan.source_thread.id,
            source_turn_id: plan.source_turn_id,
            source_turn_ordinal: plan.source_turn_ordinal,
            created_worktree,
            worktree_bootstrap: None,
        })
    }

    /// Executes a validated `PreparedForkPlan` against the target provider adapter (bounded by
    /// `ForkPolicy::native_timeout`) and atomically persists the forked child thread in SQLite.
    pub(crate) async fn execute_prepared_fork(
        &self,
        plan: PreparedForkPlan,
        worktree_dest: Option<ForkWorktreeDestination>,
    ) -> Result<ForkThreadResult, RuntimeError> {
        let native_result = self
            .run_native_fork_step(&plan, worktree_dest.as_ref())
            .await?;
        self.persist_forked_plan_result(plan, worktree_dest, native_result)
            .await
    }

    /// Directly executes a `CurrentRoot` thread fork on `AgentRuntime` (callers requesting
    /// `ForkThreadTarget::NewWorktree` must route through `ManagedWorktreeService::fork_thread`).
    pub async fn fork_thread(
        &self,
        request: ForkThreadRequest,
    ) -> Result<ForkThreadResult, RuntimeError> {
        if request.target == ForkThreadTarget::NewWorktree {
            return Err(RuntimeError::SessionOps(SessionOpsError::ForkFailed(
                "在新建受管 Worktree 中分叉需要通过受管 Worktree 服务执行".into(),
            )));
        }
        let plan = self.prepare_fork_plan(&request).await?;
        self.execute_prepared_fork(plan, None).await
    }
}
