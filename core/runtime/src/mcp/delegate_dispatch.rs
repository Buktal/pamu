//! Workspace/agent resolution, Managed Worktree planning, busy checks, and under-lock TOCTOU
//! thread/turn dispatch for `pamu_delegate` and shared workspace resolution for `pamu_ask`.

use std::path::{Path, PathBuf};

use pamu_provider_api::{PermissionMode, TurnInput};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{
    AgentRuntime,
    host_contracts::LocalMcpSettings,
    mcp::{
        config::{MCP_MAX_PARENT_DEPTH, clamp_permission_mode, permission_mode_rank},
        payload::{ToolResult, runtime_err, tool_err},
        server::McpServerSession,
        state::{EphemeralWorktreeState, IdempotencyRecord},
        tools_delegate::{ValidatedDelegateInput, check_idempotency_cache},
    },
    model::{CreateThread, Workspace},
    runtime::ThreadProvenance,
    workspace::normalize_identity_key,
    worktrees::CreateManagedWorktreeRequest,
};

/// Prepared execution plan (either continuing a thread or starting a new thread + optional worktree).
pub(crate) struct PreparedDelegatePlan {
    pub workspace: Workspace,
    pub existing_thread_id: Option<Uuid>,
    pub instance_id: Option<String>,
    pub worktree_path: Option<PathBuf>,
    pub worktree_branch: Option<String>,
    pub ephemeral_head_oid: Option<String>,
    pub worktree_isolated: bool,
    pub non_git_ceiling: Option<PermissionMode>,
    pub isolation_note: Option<String>,
    pub base_requested_mode: PermissionMode,
}

/// Dispatched thread/turn outcome returned when a new delegation actually starts.
pub(crate) struct DispatchedDelegate {
    pub record: IdempotencyRecord,
    pub wait_events: tokio::sync::broadcast::Receiver<crate::model::ThreadEvent>,
    pub worktree_reclaimed_rx: Option<tokio::sync::oneshot::Receiver<bool>>,
    pub cursor: u64,
}

/// Outcome of the under-lock TOCTOU dispatch step (either freshly dispatched or deduplicated).
pub(crate) enum DelegateDispatchOutcome {
    Dispatched(Box<DispatchedDelegate>),
    Deduplicated(IdempotencyRecord),
}

/// Trims an optional string slice and maps empty/whitespace-only values to `None`.
pub(crate) fn trim_non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|v| !v.is_empty())
}

/// Checks subagent recursion limits, policy enablement, and external model override rules
/// shared by `pamu_ask` and `pamu_delegate` entry paths.
pub(crate) fn check_dispatch_entry_policy(
    session: &McpServerSession,
    tool_name: &str,
    model_id: Option<&str>,
) -> ToolResult<LocalMcpSettings> {
    if session.scope.is_subagent() {
        return Err(tool_err(
            "recursion_depth_exceeded",
            format!("Internal subagents cannot invoke {tool_name} (maximum recursion depth is 1)."),
            None,
        ));
    }
    let policy = session.core.policy_provider.local_mcp_settings();
    if !session.scope.is_enabled_by_policy(&policy) {
        return Err(tool_err(
            "local_mcp_disabled",
            "Local MCP service is currently disabled in Pamu settings.",
            None,
        ));
    }
    if session.scope.is_external() && model_id.is_some() && !policy.allow_model_override {
        return Err(tool_err(
            "model_override_disabled",
            "Model override is disabled in Pamu local MCP settings.",
            None,
        ));
    }
    Ok(policy)
}

/// Resolves a workspace reference (UUID or local path) Fail-Closed against Pamu's registered workspaces.
pub(crate) async fn resolve_registered_workspace(
    runtime: &AgentRuntime,
    raw_ref: &str,
) -> ToolResult<Workspace> {
    let trimmed = raw_ref.trim();
    if trimmed.is_empty() {
        return Err(tool_err(
            "invalid_request",
            "Workspace identifier or path cannot be empty.",
            None,
        ));
    }
    let workspaces = runtime
        .workspaces()
        .await
        .map_err(|err| runtime_err(&err))?;

    let matched = if let Ok(uuid) = Uuid::parse_str(trimmed) {
        workspaces.into_iter().find(|item| item.id == uuid)
    } else {
        let candidate_path = PathBuf::from(trimmed);
        if pamu_platform::paths::is_network_path(&candidate_path) {
            return Err(tool_err(
                "workspace_not_registered",
                "Network or UNC paths cannot be used as registered Pamu workspaces.",
                None,
            ));
        }
        let raw_key = normalize_identity_key(trimmed);
        if let Some(exact) = workspaces
            .iter()
            .find(|ws| normalize_identity_key(&ws.path.to_string_lossy()) == raw_key)
            .cloned()
        {
            Some(exact)
        } else {
            let ws_paths: Vec<(Uuid, PathBuf)> = workspaces
                .iter()
                .map(|ws| (ws.id, ws.path.clone()))
                .collect();
            let matched_id = tokio::task::spawn_blocking(move || {
                let canonical_candidate =
                    dunce::canonicalize(&candidate_path).unwrap_or(candidate_path);
                let wanted_key = normalize_identity_key(&canonical_candidate.to_string_lossy());
                ws_paths.into_iter().find_map(|(id, path)| {
                    let ws_canon = dunce::canonicalize(&path).unwrap_or(path);
                    (normalize_identity_key(&ws_canon.to_string_lossy()) == wanted_key)
                        .then_some(id)
                })
            })
            .await
            .ok()
            .flatten();
            matched_id.and_then(|id| workspaces.into_iter().find(|ws| ws.id == id))
        }
    };

    let Some(ws) = matched else {
        return Err(tool_err(
            "workspace_not_registered",
            "Target directory is not a registered Pamu workspace. Register it in Pamu before delegating tasks.",
            None,
        ));
    };
    if !ws.available {
        return Err(tool_err(
            "workspace_unavailable",
            "Registered workspace directory is currently unavailable on disk.",
            None,
        ));
    }
    Ok(ws)
}

/// Resolves the effective provider instance ID from explicit override, MCP default, workspace
/// default, or first enabled instance.
pub(crate) fn resolve_provider_instance_id(
    runtime: &AgentRuntime,
    requested_agent: Option<&str>,
    policy_default: Option<&str>,
    workspace_default: Option<&str>,
) -> ToolResult<String> {
    let descriptors = runtime.list_provider_instance_descriptors();
    let candidate = trim_non_empty(requested_agent)
        .or_else(|| trim_non_empty(policy_default))
        .or_else(|| trim_non_empty(workspace_default))
        .map(str::to_string)
        .or_else(|| {
            descriptors
                .iter()
                .find(|d| d.enabled)
                .map(|d| d.instance_id.clone())
        });
    let Some(instance_id) = candidate else {
        return Err(tool_err(
            "agent_unavailable",
            "No enabled Pamu provider instance is available.",
            None,
        ));
    };
    if let Some(desc) = descriptors.iter().find(|d| d.instance_id == instance_id)
        && !desc.enabled
    {
        return Err(tool_err(
            "agent_unavailable",
            format!("Provider instance `{instance_id}` is currently disabled."),
            None,
        ));
    }
    Ok(instance_id)
}

/// Prepares workspace validation, non-Git rules, busy checks, and optional Managed Worktree creation.
pub(crate) async fn prepare_delegate_plan(
    session: &McpServerSession,
    input: &ValidatedDelegateInput,
    policy: &LocalMcpSettings,
) -> ToolResult<PreparedDelegatePlan> {
    if let Some(target_thread_id) = input.thread_id {
        return prepare_continue_thread_plan(session, target_thread_id, input).await;
    }
    prepare_new_thread_plan(session, input, policy).await
}

/// Validates continuing an existing thread (self/ancestor guard, archived check, busy check).
async fn prepare_continue_thread_plan(
    session: &McpServerSession,
    target_thread_id: Uuid,
    input: &ValidatedDelegateInput,
) -> ToolResult<PreparedDelegatePlan> {
    let runtime = &session.core.services.runtime;
    if let Some(caller_id) = session.scope.caller_thread_id()
        && runtime
            .is_ancestor_or_self_thread(caller_id, target_thread_id, MCP_MAX_PARENT_DEPTH)
            .await
            .map_err(|err| runtime_err(&err))?
    {
        return Err(tool_err(
            "forbidden_target_thread",
            "Internal MCP scopes cannot delegate to their own thread or an ancestor thread.",
            None,
        ));
    }

    let thread = runtime
        .thread_by_id(target_thread_id)
        .await
        .map_err(|err| runtime_err(&err))?;
    if thread.archived_at.is_some() {
        return Err(tool_err(
            "archived_thread_read_only",
            "Archived threads are read-only and cannot accept new delegated turns.",
            None,
        ));
    }
    let Some(ws_id) = thread.workspace_id else {
        return Err(tool_err(
            "workspace_not_registered",
            "Target thread is not bound to a registered Pamu workspace.",
            None,
        ));
    };
    let workspace = resolve_registered_workspace(runtime, &ws_id.to_string()).await?;
    ensure_thread_not_busy(runtime, target_thread_id).await?;

    let non_git_ceiling =
        (!workspace.is_git_repo && thread.worktree_path.is_none()).then_some(PermissionMode::Ask);
    let isolation_note = non_git_ceiling.map(|_| {
        "Target workspace is not a Git repository; running directly in workspace without managed worktree isolation and permission ceiling narrowed to ask.".to_string()
    });
    let base_requested_mode = input.requested_mode.unwrap_or(thread.permission_mode);
    Ok(PreparedDelegatePlan {
        worktree_path: thread.worktree_path.clone(),
        worktree_branch: thread.worktree_branch.clone(),
        worktree_isolated: thread.worktree_path.is_some(),
        ephemeral_head_oid: None,
        workspace,
        existing_thread_id: Some(target_thread_id),
        instance_id: None,
        non_git_ceiling,
        isolation_note,
        base_requested_mode,
    })
}

/// Validates a registered workspace, enforces non-Git rules, and creates a Managed Worktree when needed.
async fn prepare_new_thread_plan(
    session: &McpServerSession,
    input: &ValidatedDelegateInput,
    policy: &LocalMcpSettings,
) -> ToolResult<PreparedDelegatePlan> {
    let Some(ws_ref) = input.workspace.as_deref() else {
        return Err(tool_err(
            "invalid_request",
            "pamu_delegate requires `workspace` when starting a new thread.",
            None,
        ));
    };
    let runtime = &session.core.services.runtime;
    let workspace = resolve_registered_workspace(runtime, ws_ref).await?;
    let instance_id = resolve_provider_instance_id(
        runtime,
        input.agent.as_deref(),
        policy.default_provider_instance_id.as_deref(),
        workspace.default_instance_id.as_deref(),
    )?;
    let base_requested_mode = input.requested_mode.unwrap_or_else(|| {
        workspace
            .default_permission_mode
            .unwrap_or(policy.max_permission_mode)
    });

    if !workspace.is_git_repo {
        if input.use_worktree == Some(true) {
            return Err(tool_err(
                "invalid_request",
                "Managed worktree isolation was explicitly requested, but the target workspace is not a Git repository.",
                None,
            ));
        }
        let non_git_ceiling = input.use_worktree.is_none().then_some(PermissionMode::Ask);
        let isolation_note = if non_git_ceiling.is_some() {
            "Target workspace is not a Git repository; running directly in workspace without managed worktree isolation and permission ceiling narrowed to ask."
        } else {
            "Target workspace is not a Git repository; running directly in workspace without managed worktree isolation."
        };
        return Ok(PreparedDelegatePlan {
            workspace,
            existing_thread_id: None,
            instance_id: Some(instance_id),
            worktree_path: None,
            worktree_branch: None,
            ephemeral_head_oid: None,
            worktree_isolated: false,
            non_git_ceiling,
            isolation_note: Some(isolation_note.to_string()),
            base_requested_mode,
        });
    }

    let effective_planned_mode = clamp_permission_mode(
        base_requested_mode,
        session.scope.effective_ceiling(policy, None),
    );
    let should_create_worktree = match input.use_worktree {
        Some(explicit) => explicit,
        None => policy.default_use_worktree && effective_planned_mode.allows_writes(),
    };
    if !should_create_worktree {
        return Ok(PreparedDelegatePlan {
            workspace,
            existing_thread_id: None,
            instance_id: Some(instance_id),
            worktree_path: None,
            worktree_branch: None,
            ephemeral_head_oid: None,
            worktree_isolated: false,
            non_git_ceiling: None,
            isolation_note: None,
            base_requested_mode,
        });
    }

    let created = session
        .core
        .services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: workspace.id,
            operation_id: None,
            start_ref: input.worktree_start_ref.clone(),
            branch_name: input.worktree_branch.clone(),
        })
        .await
        .map_err(|err| runtime_err(&err))?;

    Ok(PreparedDelegatePlan {
        worktree_path: Some(PathBuf::from(&created.worktree.path)),
        worktree_branch: created.worktree.branch,
        ephemeral_head_oid: created.worktree.head_oid,
        worktree_isolated: true,
        workspace,
        existing_thread_id: None,
        instance_id: Some(instance_id),
        non_git_ceiling: None,
        isolation_note: None,
        base_requested_mode,
    })
}

/// Checks whether `thread_id` has an active turn or pending interaction and returns structured `thread_busy`.
async fn ensure_thread_not_busy(runtime: &AgentRuntime, thread_id: Uuid) -> ToolResult<()> {
    let busy = runtime
        .thread_busy_snapshot(thread_id)
        .await
        .map_err(|err| runtime_err(&err))?;
    if !busy.is_busy {
        return Ok(());
    }
    let mut extra = Map::new();
    extra.insert(
        "thread_id".to_string(),
        Value::String(thread_id.to_string()),
    );
    if let Some(active_turn) = busy.active_turn_id {
        extra.insert(
            "active_turn_id".to_string(),
            Value::String(active_turn.to_string()),
        );
    }
    extra.insert(
        "has_pending_interaction".to_string(),
        Value::Bool(busy.has_pending_interaction),
    );
    extra.insert(
        "pending_interaction_count".to_string(),
        Value::from(busy.pending_interaction_count as u64),
    );
    let reason = if busy.has_pending_interaction {
        "Target thread is waiting for a human interaction response in Pamu."
    } else {
        "Target thread already has an active turn in progress."
    };
    Err(tool_err("thread_busy", reason, Some(extra)))
}

/// Creates a new thread or updates an idle existing thread's execution settings under lock.
async fn resolve_or_create_delegate_thread(
    session: &McpServerSession,
    input: &ValidatedDelegateInput,
    plan: &PreparedDelegatePlan,
    effective_mode: PermissionMode,
    caller_label: Option<String>,
) -> ToolResult<Uuid> {
    let runtime = &session.core.services.runtime;
    if let Some(existing_id) = plan.existing_thread_id {
        ensure_thread_not_busy(runtime, existing_id).await?;
        runtime
            .set_thread_execution_settings(
                existing_id,
                Some(effective_mode),
                input.model_id.clone().map(Some),
                input.reasoning_effort.clone().map(Some),
            )
            .await
            .map_err(|err| runtime_err(&err))?;
        return Ok(existing_id);
    }
    let instance_id = plan
        .instance_id
        .as_deref()
        .expect("new thread plan must carry a resolved instance ID");
    let resolved = runtime
        .resolve_provider_instance(instance_id)
        .map_err(|err| runtime_err(&err))?;
    let created = runtime
        .create_thread_with_provenance(
            CreateThread {
                workspace: plan.workspace.path.clone(),
                worktree_path: plan.worktree_path.clone(),
                worktree_branch: plan.worktree_branch.clone(),
                worktree_strategy: None,
                provider: resolved.sanitized_spec,
                instance_id: Some(resolved.instance_id),
                permission_mode: Some(effective_mode),
                model_id: input.model_id.clone(),
                reasoning_effort: input.reasoning_effort.clone(),
                side_chat_parent_thread_id: None,
            },
            None,
            ThreadProvenance {
                origin: session.scope.thread_origin(),
                mcp_caller_label: caller_label,
                mcp_parent_thread_id: session.scope.parent_thread_id(),
            },
        )
        .await
        .map_err(|err| runtime_err(&err))?;
    Ok(created.id)
}

/// Internal outcome produced under `policy_dispatch_lock` before post-lock orphan cleanup.
enum LockedDispatchStep {
    Dispatched(Box<DispatchedDelegate>),
    Deduplicated(IdempotencyRecord),
    PreThreadError(Box<rmcp::model::CallToolResponse>),
    PostThreadError {
        thread_id: Uuid,
        response: Box<rmcp::model::CallToolResponse>,
    },
}

/// Executes the under-lock TOCTOU policy recheck, creates/updates the thread, dispatches the turn,
/// arms ephemeral worktree auto-reclamation, and performs single-owner post-lock orphan cleanup.
pub(crate) async fn dispatch_delegate_under_lock(
    session: &McpServerSession,
    input: &ValidatedDelegateInput,
    plan: &PreparedDelegatePlan,
    caller_label: Option<String>,
    cache_key: Option<&str>,
    fingerprint: &str,
) -> ToolResult<DelegateDispatchOutcome> {
    match dispatch_delegate_locked(session, input, plan, caller_label, cache_key, fingerprint).await
    {
        LockedDispatchStep::Dispatched(outcome) => Ok(DelegateDispatchOutcome::Dispatched(outcome)),
        LockedDispatchStep::Deduplicated(record) => {
            reclaim_orphan_worktree_with_detach(session, plan, None).await;
            Ok(DelegateDispatchOutcome::Deduplicated(record))
        }
        LockedDispatchStep::PreThreadError(resp) => {
            reclaim_orphan_worktree_with_detach(session, plan, None).await;
            Err(resp)
        }
        LockedDispatchStep::PostThreadError {
            thread_id,
            response,
        } => {
            cleanup_failed_new_delegate_thread(session, plan, thread_id).await;
            Err(response)
        }
    }
}

/// Inner critical section serialized by `policy_dispatch_lock` so policy checks, thread creation,
/// turn start, and idempotency-cache insertion are atomic while cleanup stays outside the lock.
async fn dispatch_delegate_locked(
    session: &McpServerSession,
    input: &ValidatedDelegateInput,
    plan: &PreparedDelegatePlan,
    caller_label: Option<String>,
    cache_key: Option<&str>,
    fingerprint: &str,
) -> LockedDispatchStep {
    let _policy_guard = session.core.policy_dispatch_lock.lock().await;
    if let Some(key) = cache_key
        && let Some(cached) = check_idempotency_cache(session, key, fingerprint)
    {
        return match cached {
            Ok(record) => LockedDispatchStep::Deduplicated(record),
            Err(conflict) => LockedDispatchStep::PreThreadError(conflict),
        };
    }

    let fresh_policy = session.core.policy_provider.local_mcp_settings();
    if !session.scope.is_enabled_by_policy(&fresh_policy) {
        return LockedDispatchStep::PreThreadError(tool_err(
            "local_mcp_disabled",
            "Local MCP service was disabled before dispatch.",
            None,
        ));
    }
    if session.scope.is_external() && input.model_id.is_some() && !fresh_policy.allow_model_override
    {
        return LockedDispatchStep::PreThreadError(tool_err(
            "model_override_disabled",
            "Model override was disabled before dispatch.",
            None,
        ));
    }

    let ceiling = session
        .scope
        .effective_ceiling(&fresh_policy, plan.non_git_ceiling);
    let effective_mode = clamp_permission_mode(plan.base_requested_mode, ceiling);
    let permission_clamped =
        permission_mode_rank(effective_mode) < permission_mode_rank(plan.base_requested_mode);

    let thread_id =
        match resolve_or_create_delegate_thread(session, input, plan, effective_mode, caller_label)
            .await
        {
            Ok(id) => id,
            Err(resp) => return LockedDispatchStep::PreThreadError(resp),
        };

    let runtime = &session.core.services.runtime;
    let sub = match runtime.subscribe(thread_id).await {
        Ok(sub) => sub,
        Err(err) => {
            return LockedDispatchStep::PostThreadError {
                thread_id,
                response: runtime_err(&err),
            };
        }
    };
    let reclaimer_events = sub.events.resubscribe();
    let turn_id = Uuid::new_v4();
    let cursor = session.core.bump_thread_cursor(thread_id);

    if let Err(err) = runtime
        .send_turn(
            thread_id,
            turn_id,
            TurnInput {
                prompt: input.prompt.clone(),
                permission_mode: effective_mode,
                model_id: input.model_id.clone(),
                reasoning_effort: input.reasoning_effort.clone(),
                attachments: Vec::new(),
                references: Vec::new(),
                skills: Vec::new(),
                handoff_context: None,
            },
        )
        .await
    {
        return LockedDispatchStep::PostThreadError {
            thread_id,
            response: runtime_err(&err),
        };
    }

    let worktree_reclaimed_rx =
        arm_ephemeral_reclaimer(session, plan, thread_id, turn_id, reclaimer_events);
    let record = build_idempotency_record(
        plan,
        fingerprint,
        thread_id,
        turn_id,
        effective_mode,
        permission_clamped,
    );
    if let Some(key) = cache_key {
        session
            .core
            .idempotency_cache
            .lock()
            .expect("lock poisoned")
            .put(key.to_string(), record.clone());
    }
    LockedDispatchStep::Dispatched(Box::new(DispatchedDelegate {
        record,
        wait_events: sub.events,
        worktree_reclaimed_rx,
        cursor,
    }))
}

/// Registers clean ephemeral worktree auto-reclamation when `plan` provisioned a new worktree.
fn arm_ephemeral_reclaimer(
    session: &McpServerSession,
    plan: &PreparedDelegatePlan,
    thread_id: Uuid,
    turn_id: Uuid,
    reclaimer_events: tokio::sync::broadcast::Receiver<crate::model::ThreadEvent>,
) -> Option<tokio::sync::oneshot::Receiver<bool>> {
    if let (Some(wt_path), Some(initial_head)) = (
        plan.worktree_path.as_ref(),
        plan.ephemeral_head_oid.as_ref(),
    ) {
        session.core.register_ephemeral_worktree(
            thread_id,
            EphemeralWorktreeState {
                workspace_id: plan.workspace.id,
                workspace_root: plan.workspace.path.clone(),
                worktree_path: wt_path.clone(),
                initial_head_oid: initial_head.clone(),
                reclaimed: false,
            },
        );
        return Some(session.core.spawn_ephemeral_worktree_reclaimer(
            thread_id,
            turn_id,
            reclaimer_events,
        ));
    }
    None
}

/// Constructs an `IdempotencyRecord` capturing the dispatched thread, turn, and isolation metadata.
fn build_idempotency_record(
    plan: &PreparedDelegatePlan,
    fingerprint: &str,
    thread_id: Uuid,
    turn_id: Uuid,
    effective_mode: PermissionMode,
    permission_clamped: bool,
) -> IdempotencyRecord {
    IdempotencyRecord {
        fingerprint: fingerprint.to_string(),
        thread_id,
        turn_id,
        workspace_id: plan.workspace.id,
        worktree_path: plan
            .worktree_path
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned()),
        worktree_branch: plan.worktree_branch.clone(),
        worktree_isolated: plan.worktree_isolated,
        permission_mode: effective_mode,
        permission_clamped,
        isolation_note: plan.isolation_note.clone(),
    }
}

/// Detaches any newly created ephemeral worktree and archives `thread_id` when initial turn
/// dispatch fails on a freshly created `pamu_delegate` thread.
async fn cleanup_failed_new_delegate_thread(
    session: &McpServerSession,
    plan: &PreparedDelegatePlan,
    thread_id: Uuid,
) {
    if plan.existing_thread_id.is_none() {
        reclaim_orphan_worktree_with_detach(session, plan, Some(thread_id)).await;
        let _ = session
            .core
            .services
            .runtime
            .archive_thread(thread_id)
            .await;
    }
}

/// Reclaims a freshly created ephemeral worktree, optionally detaching `detach_thread_id` back to
/// the workspace root before removing the worktree directory.
async fn reclaim_orphan_worktree_with_detach(
    session: &McpServerSession,
    plan: &PreparedDelegatePlan,
    detach_thread_id: Option<Uuid>,
) {
    if let (Some(wt_path), Some(initial_head)) = (
        plan.worktree_path.as_deref(),
        plan.ephemeral_head_oid.as_deref(),
    ) {
        let detach = detach_thread_id.map(|id| (id, plan.workspace.path.as_path()));
        let _ = session
            .core
            .services
            .worktrees
            .maybe_reclaim_ephemeral_worktree(
                plan.workspace.id,
                Path::new(wt_path),
                initial_head,
                detach,
            )
            .await;
    }
}
