//! Single-source SQLite baseline DDL (19 `STRICT` tables, 37 explicit indexes, 1 FTS5 trigger)
//! plus safe forward migration from `user_version = 1` to `2`.

use rusqlite::{Connection, Transaction};

use crate::error::StorageError;

/// All 18 baseline tables present on a `user_version = 1` database prior to the `thread_tags` migration.
const REQUIRED_V1_BASELINE_TABLES: &[&str] = &[
    "workspaces",
    "workspace_extension_overrides",
    "threads",
    "thread_session_cursors",
    "turns",
    "turn_items",
    "turn_checkpoints",
    "thread_plans",
    "thread_drafts",
    "thread_queued_followups",
    "thread_pull_requests",
    "thread_context_handoffs",
    "thread_search_docs",
    "thread_search_fts",
    "scheduled_tasks",
    "scheduled_task_runs",
    "usage_records",
    "usage_daily_rollups",
];

/// All 19 baseline tables guaranteed on every admitted `user_version = 2` database or snapshot.
pub(super) const REQUIRED_BASELINE_TABLES: &[&str] = &[
    "workspaces",
    "workspace_extension_overrides",
    "threads",
    "thread_tags",
    "thread_session_cursors",
    "turns",
    "turn_items",
    "turn_checkpoints",
    "thread_plans",
    "thread_drafts",
    "thread_queued_followups",
    "thread_pull_requests",
    "thread_context_handoffs",
    "thread_search_docs",
    "thread_search_fts",
    "scheduled_tasks",
    "scheduled_task_runs",
    "usage_records",
    "usage_daily_rollups",
];

/// Custom thread tags table added in schema `user_version = 2` with case-insensitive deduplication
/// (`tag_key` lowercased) and foreign-key cascade when owning threads are deleted.
const THREAD_TAGS_TABLE_SQL: &str = r"
CREATE TABLE IF NOT EXISTS thread_tags (
    thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE
        CHECK (typeof(thread_id) = 'blob' AND length(thread_id) = 16),
    tag_key TEXT NOT NULL CHECK (length(trim(tag_key)) > 0 AND length(tag_key) <= 32),
    tag TEXT NOT NULL CHECK (length(trim(tag)) > 0 AND length(tag) <= 32),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, tag_key)
) WITHOUT ROWID, STRICT;

CREATE INDEX IF NOT EXISTS idx_thread_tags_tag_key
    ON thread_tags(tag_key, thread_id);
";

/// Workspace domain tables and extension override policy table (tables 1-2).
const WORKSPACE_DOMAIN_SQL: &str = r"
CREATE TABLE workspaces (
    id BLOB PRIMARY KEY CHECK (typeof(id) = 'blob' AND length(id) = 16),
    path TEXT NOT NULL CHECK (length(trim(path)) > 0),
    identity_key TEXT NOT NULL UNIQUE CHECK (length(trim(identity_key)) > 0),
    name TEXT NOT NULL CHECK (length(trim(name)) > 0),
    default_instance_id TEXT CHECK (default_instance_id IS NULL OR length(trim(default_instance_id)) > 0),
    default_model_id TEXT CHECK (default_model_id IS NULL OR length(trim(default_model_id)) > 0),
    default_permission_mode TEXT CHECK (
        default_permission_mode IS NULL
        OR default_permission_mode IN ('read_only', 'ask', 'auto_edit', 'full_access')
    ),
    auto_run_worktree_setup INTEGER NOT NULL DEFAULT 0 CHECK (auto_run_worktree_setup IN (0, 1)),
    sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
    last_opened_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_workspaces_sort_order
    ON workspaces(sort_order ASC, id ASC);

CREATE INDEX idx_workspaces_last_opened
    ON workspaces(last_opened_at DESC, id DESC);

CREATE TABLE workspace_extension_overrides (
    workspace_id BLOB NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE
        CHECK (typeof(workspace_id) = 'blob' AND length(workspace_id) = 16),
    extension_kind TEXT NOT NULL CHECK (
        extension_kind IN ('mcp_server', 'project_hook', 'project_config', 'project_extension', 'skill')
    ),
    extension_key TEXT NOT NULL CHECK (length(trim(extension_key)) > 0 AND length(extension_key) <= 256),
    is_enabled INTEGER NOT NULL CHECK (is_enabled IN (0, 1)),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, extension_kind, extension_key)
) WITHOUT ROWID, STRICT;
";

/// Core thread, turn, item, checkpoint, plan, draft, follow-up, PR, handoff, and FTS5 tables (tables 3-14).
const THREAD_DOMAIN_SQL: &str = r"
CREATE TABLE threads (
    id BLOB PRIMARY KEY CHECK (typeof(id) = 'blob' AND length(id) = 16),
    workspace_id BLOB REFERENCES workspaces(id) ON DELETE RESTRICT
        CHECK (workspace_id IS NULL OR (typeof(workspace_id) = 'blob' AND length(workspace_id) = 16)),
    execution_root_path TEXT NOT NULL CHECK (length(trim(execution_root_path)) > 0),
    worktree_path TEXT CHECK (worktree_path IS NULL OR length(trim(worktree_path)) > 0),
    worktree_identity_key TEXT CHECK (
        (worktree_path IS NULL AND worktree_identity_key IS NULL)
        OR (worktree_path IS NOT NULL AND worktree_identity_key IS NOT NULL AND length(trim(worktree_identity_key)) > 0)
    ),
    worktree_branch TEXT CHECK (worktree_branch IS NULL OR length(trim(worktree_branch)) > 0),
    provider_id TEXT NOT NULL CHECK (length(trim(provider_id)) > 0),
    instance_id TEXT NOT NULL CHECK (length(trim(instance_id)) > 0),
    executable_path TEXT,
    server_url TEXT,
    instance_display_name TEXT,
    instance_accent_color TEXT CHECK (
        instance_accent_color IS NULL
        OR instance_accent_color IN ('blue', 'emerald', 'amber', 'rose', 'violet', 'cyan', 'orange', 'pink', 'indigo', 'slate')
    ),
    instance_config_json TEXT CHECK (instance_config_json IS NULL OR json_valid(instance_config_json)),
    native_session_id TEXT CHECK (native_session_id IS NULL OR length(trim(native_session_id)) > 0),
    seq INTEGER NOT NULL DEFAULT 0 CHECK (seq >= 0),
    permission_mode TEXT NOT NULL DEFAULT 'ask'
        CHECK (permission_mode IN ('read_only', 'ask', 'auto_edit', 'full_access')),
    model_id TEXT CHECK (model_id IS NULL OR length(trim(model_id)) > 0),
    reasoning_effort TEXT CHECK (reasoning_effort IS NULL OR length(trim(reasoning_effort)) > 0),
    context_used_tokens INTEGER CHECK (context_used_tokens IS NULL OR context_used_tokens >= 0),
    context_max_tokens INTEGER CHECK (context_max_tokens IS NULL OR context_max_tokens >= 0),
    is_context_usage_pending INTEGER NOT NULL DEFAULT 0 CHECK (is_context_usage_pending IN (0, 1)),
    forked_from_thread_id BLOB CHECK (
        forked_from_thread_id IS NULL OR (typeof(forked_from_thread_id) = 'blob' AND length(forked_from_thread_id) = 16)
    ),
    forked_from_turn_id BLOB CHECK (
        forked_from_turn_id IS NULL OR (typeof(forked_from_turn_id) = 'blob' AND length(forked_from_turn_id) = 16)
    ),
    forked_from_turn_ordinal INTEGER CHECK (forked_from_turn_ordinal IS NULL OR forked_from_turn_ordinal >= 1),
    side_chat_parent_thread_id BLOB REFERENCES threads(id) ON DELETE CASCADE CHECK (
        side_chat_parent_thread_id IS NULL
        OR (typeof(side_chat_parent_thread_id) = 'blob' AND length(side_chat_parent_thread_id) = 16 AND side_chat_parent_thread_id != id)
    ),
    import_source_provider_id TEXT CHECK (
        import_source_provider_id IS NULL OR length(trim(import_source_provider_id)) > 0
    ),
    is_import_history_truncated INTEGER NOT NULL DEFAULT 0 CHECK (is_import_history_truncated IN (0, 1)),
    imported_at INTEGER,
    title TEXT CHECK (title IS NULL OR length(trim(title)) > 0),
    is_title_locked INTEGER NOT NULL DEFAULT 0 CHECK (is_title_locked IN (0, 1)),
    followup_pause_reason TEXT CHECK (
        followup_pause_reason IS NULL
        OR followup_pause_reason IN ('stopped', 'failed', 'restarted')
    ),
    origin TEXT NOT NULL DEFAULT 'desktop'
        CHECK (origin IN ('desktop', 'scheduled_task', 'mcp_external', 'mcp_internal')),
    mcp_caller_label TEXT CHECK (
        mcp_caller_label IS NULL
        OR (length(trim(mcp_caller_label)) > 0 AND length(mcp_caller_label) <= 128)
    ),
    mcp_parent_thread_id BLOB REFERENCES threads(id) ON DELETE SET NULL CHECK (
        mcp_parent_thread_id IS NULL
        OR (typeof(mcp_parent_thread_id) = 'blob' AND length(mcp_parent_thread_id) = 16 AND mcp_parent_thread_id != id)
    ),
    pinned_at INTEGER,
    archived_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK (archived_at IS NULL OR pinned_at IS NULL)
) STRICT;

CREATE INDEX idx_threads_workspace_updated
    ON threads(workspace_id, updated_at DESC, id DESC);
CREATE INDEX idx_threads_active_list
    ON threads(pinned_at DESC, updated_at DESC, id DESC)
    WHERE archived_at IS NULL AND side_chat_parent_thread_id IS NULL;
CREATE INDEX idx_threads_archived_updated
    ON threads(updated_at DESC, archived_at DESC, id DESC)
    WHERE archived_at IS NOT NULL AND side_chat_parent_thread_id IS NULL;
CREATE INDEX idx_threads_archived_created
    ON threads(created_at DESC, archived_at DESC, id DESC)
    WHERE archived_at IS NOT NULL AND side_chat_parent_thread_id IS NULL;
CREATE INDEX idx_threads_side_chat_parent
    ON threads(side_chat_parent_thread_id, updated_at DESC, id DESC)
    WHERE side_chat_parent_thread_id IS NOT NULL;
CREATE INDEX idx_threads_mcp_parent
    ON threads(mcp_parent_thread_id, updated_at DESC, id DESC)
    WHERE mcp_parent_thread_id IS NOT NULL;
CREATE INDEX idx_threads_worktree_identity
    ON threads(worktree_identity_key)
    WHERE worktree_identity_key IS NOT NULL;
CREATE UNIQUE INDEX uq_threads_native_session
    ON threads(instance_id, native_session_id)
    WHERE native_session_id IS NOT NULL;

CREATE TABLE turns (
    id BLOB PRIMARY KEY CHECK (typeof(id) = 'blob' AND length(id) = 16),
    thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE
        CHECK (typeof(thread_id) = 'blob' AND length(thread_id) = 16),
    ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
    kind TEXT NOT NULL DEFAULT 'standard' CHECK (kind IN ('standard', 'compaction', 'imported')),
    provider_id TEXT NOT NULL CHECK (length(trim(provider_id)) > 0),
    instance_id TEXT NOT NULL CHECK (length(trim(instance_id)) > 0),
    model_id TEXT CHECK (model_id IS NULL OR length(trim(model_id)) > 0),
    permission_mode TEXT NOT NULL DEFAULT 'ask'
        CHECK (permission_mode IN ('read_only', 'ask', 'auto_edit', 'full_access')),
    prompt TEXT NOT NULL,
    attachments_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(attachments_json) AND json_type(attachments_json) = 'array'),
    references_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(references_json) AND json_type(references_json) = 'array'),
    skills_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(skills_json) AND json_type(skills_json) = 'array'),
    status TEXT NOT NULL CHECK (
        status IN ('starting', 'running', 'stopping', 'completed', 'interrupted', 'failed')
    ),
    failure_json TEXT CHECK (failure_json IS NULL OR json_valid(failure_json)),
    started_at INTEGER NOT NULL,
    completed_at INTEGER,
    UNIQUE (thread_id, ordinal)
) STRICT;

CREATE INDEX idx_turns_active_status
    ON turns(ordinal ASC, started_at ASC, id ASC)
    WHERE status IN ('starting', 'running', 'stopping');

CREATE TABLE turn_items (
    turn_id BLOB NOT NULL REFERENCES turns(id) ON DELETE CASCADE
        CHECK (typeof(turn_id) = 'blob' AND length(turn_id) = 16),
    id TEXT NOT NULL CHECK (length(trim(id)) > 0),
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    kind TEXT NOT NULL CHECK (
        kind IN (
            'assistant_text', 'reasoning', 'tool_call', 'plan_update',
            'failure', 'compaction', 'handoff', 'fork_notice', 'subagent_summary',
            'permission_rule_audit', 'user_steer'
        )
    ),
    status TEXT,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    created_at INTEGER NOT NULL,
    completed_at INTEGER,
    PRIMARY KEY (turn_id, id),
    UNIQUE (turn_id, ordinal),
    CHECK (
        (kind = 'tool_call' AND status IN ('running', 'completed', 'failed', 'interrupted'))
        OR (kind = 'compaction' AND status IN ('queued', 'running', 'completed', 'failed', 'cancelled'))
        OR (kind = 'subagent_summary' AND status IN ('pending', 'running', 'waiting', 'idle', 'completed', 'failed', 'cancelled', 'interrupted'))
        OR (kind = 'user_steer' AND status IN ('pending', 'accepted', 'rejected'))
        OR (kind IN ('assistant_text', 'reasoning', 'plan_update', 'failure', 'handoff', 'fork_notice', 'permission_rule_audit') AND status IS NULL)
    )
) STRICT;

CREATE INDEX idx_turn_items_open_subagents
    ON turn_items(turn_id, id)
    WHERE kind = 'subagent_summary' AND status IN ('pending', 'running', 'waiting', 'idle');

CREATE TABLE turn_checkpoints (
    turn_id BLOB PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE
        CHECK (typeof(turn_id) = 'blob' AND length(turn_id) = 16),
    execution_root_path TEXT NOT NULL CHECK (length(trim(execution_root_path)) > 0),
    repo_root_path TEXT CHECK (repo_root_path IS NULL OR length(trim(repo_root_path)) > 0),
    status TEXT NOT NULL CHECK (
        status IN (
            'capturing', 'ready', 'empty', 'non_git', 'skipped_timeout',
            'error', 'restored', 'partially_restored', 'pruned'
        )
    ),
    before_ref TEXT,
    before_commit TEXT,
    before_head TEXT,
    after_ref TEXT,
    after_commit TEXT,
    after_head TEXT,
    files_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(files_json) AND json_type(files_json) = 'array'),
    file_count INTEGER NOT NULL DEFAULT 0 CHECK (file_count >= 0),
    addition_count INTEGER NOT NULL DEFAULT 0 CHECK (addition_count >= 0),
    deletion_count INTEGER NOT NULL DEFAULT 0 CHECK (deletion_count >= 0),
    error_code TEXT,
    error_message TEXT,
    concurrent_sibling_turn INTEGER NOT NULL DEFAULT 0 CHECK (concurrent_sibling_turn IN (0, 1)),
    restored_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_turn_checkpoints_capturing
    ON turn_checkpoints(turn_id)
    WHERE status = 'capturing';

CREATE TABLE thread_plans (
    thread_id BLOB PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE
        CHECK (typeof(thread_id) = 'blob' AND length(thread_id) = 16),
    explanation TEXT,
    steps_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(steps_json) AND json_type(steps_json) = 'array'),
    updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE thread_drafts (
    thread_id BLOB PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE
        CHECK (typeof(thread_id) = 'blob' AND length(thread_id) = 16),
    prompt TEXT NOT NULL DEFAULT '',
    rich_prompt_json TEXT CHECK (rich_prompt_json IS NULL OR json_valid(rich_prompt_json)),
    references_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(references_json) AND json_type(references_json) = 'array'),
    skills_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(skills_json) AND json_type(skills_json) = 'array'),
    is_truncated INTEGER NOT NULL DEFAULT 0 CHECK (is_truncated IN (0, 1)),
    updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_thread_drafts_updated
    ON thread_drafts(updated_at ASC, thread_id ASC);

CREATE TABLE thread_queued_followups (
    id BLOB PRIMARY KEY CHECK (typeof(id) = 'blob' AND length(id) = 16),
    thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE
        CHECK (typeof(thread_id) = 'blob' AND length(thread_id) = 16),
    position INTEGER NOT NULL CHECK (position >= 0),
    prompt TEXT NOT NULL DEFAULT '',
    rich_prompt_json TEXT CHECK (rich_prompt_json IS NULL OR json_valid(rich_prompt_json)),
    references_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(references_json) AND json_type(references_json) = 'array'),
    skills_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(skills_json) AND json_type(skills_json) = 'array'),
    attachments_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(attachments_json) AND json_type(attachments_json) = 'array'),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (thread_id, position)
) STRICT;

CREATE INDEX idx_thread_queued_followups_thread_pos
    ON thread_queued_followups(thread_id, position ASC, id ASC);

CREATE TABLE thread_pull_requests (
    thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE
        CHECK (typeof(thread_id) = 'blob' AND length(thread_id) = 16),
    host TEXT NOT NULL CHECK (length(trim(host)) > 0),
    repository_key TEXT NOT NULL CHECK (length(trim(repository_key)) > 0),
    pr_number INTEGER NOT NULL CHECK (pr_number > 0),
    url TEXT NOT NULL CHECK (length(trim(url)) > 0),
    title TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open', 'draft', 'merged', 'closed')),
    head_branch TEXT NOT NULL,
    base_branch TEXT NOT NULL,
    review_decision TEXT NOT NULL CHECK (
        review_decision IN ('approved', 'changes_requested', 'review_required', 'none')
    ),
    checks_state TEXT NOT NULL CHECK (checks_state IN ('passing', 'failing', 'pending', 'none')),
    mergeability TEXT NOT NULL CHECK (mergeability IN ('mergeable', 'conflicting', 'unknown')),
    source TEXT NOT NULL CHECK (source IN ('created', 'discovered', 'linked')),
    linked_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, host, repository_key, pr_number)
) WITHOUT ROWID, STRICT;

CREATE INDEX idx_thread_pull_requests_thread
    ON thread_pull_requests(thread_id, updated_at DESC, linked_at DESC);
CREATE INDEX idx_thread_pull_requests_lookup
    ON thread_pull_requests(host, repository_key, pr_number, updated_at DESC);

CREATE TABLE thread_context_handoffs (
    id BLOB PRIMARY KEY CHECK (typeof(id) = 'blob' AND length(id) = 16),
    thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE
        CHECK (typeof(thread_id) = 'blob' AND length(thread_id) = 16),
    turn_id BLOB REFERENCES turns(id) ON DELETE SET NULL
        CHECK (turn_id IS NULL OR (typeof(turn_id) = 'blob' AND length(turn_id) = 16)),
    from_provider_id TEXT NOT NULL CHECK (length(trim(from_provider_id)) > 0),
    from_instance_id TEXT NOT NULL CHECK (length(trim(from_instance_id)) > 0),
    from_model_id TEXT,
    to_provider_id TEXT NOT NULL CHECK (length(trim(to_provider_id)) > 0),
    to_instance_id TEXT NOT NULL CHECK (length(trim(to_instance_id)) > 0),
    to_model_id TEXT,
    strategy TEXT NOT NULL CHECK (strategy IN ('full_summary', 'delta_resume', 'fresh_start', 'same_identity_resume')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
    carried_turn_count INTEGER NOT NULL DEFAULT 0 CHECK (carried_turn_count >= 0),
    omitted_turn_count INTEGER NOT NULL DEFAULT 0 CHECK (omitted_turn_count >= 0),
    carried_text TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    completed_at INTEGER
) STRICT;

CREATE INDEX idx_thread_context_handoffs_thread_created
    ON thread_context_handoffs(thread_id, created_at);
CREATE INDEX idx_thread_context_handoffs_turn
    ON thread_context_handoffs(turn_id)
    WHERE turn_id IS NOT NULL;

CREATE TABLE thread_session_cursors (
    thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE
        CHECK (typeof(thread_id) = 'blob' AND length(thread_id) = 16),
    instance_id TEXT NOT NULL CHECK (length(trim(instance_id)) > 0),
    provider_id TEXT NOT NULL CHECK (length(trim(provider_id)) > 0),
    native_session_id TEXT NOT NULL CHECK (length(trim(native_session_id)) > 0),
    continuation_identity TEXT CHECK (continuation_identity IS NULL OR length(trim(continuation_identity)) > 0),
    last_seen_turn_ordinal INTEGER NOT NULL DEFAULT 0 CHECK (last_seen_turn_ordinal >= 0),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, instance_id)
) WITHOUT ROWID, STRICT;

CREATE INDEX idx_thread_session_cursors_thread_updated
    ON thread_session_cursors(thread_id, updated_at ASC);
CREATE UNIQUE INDEX uq_thread_session_cursors_native_session
    ON thread_session_cursors(instance_id, native_session_id);

CREATE TABLE thread_search_docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE
        CHECK (typeof(thread_id) = 'blob' AND length(thread_id) = 16),
    turn_id BLOB REFERENCES turns(id) ON DELETE CASCADE,
    doc_kind TEXT NOT NULL CHECK (doc_kind IN ('title', 'prompt', 'assistant')),
    CHECK (
        (doc_kind = 'title' AND turn_id IS NULL)
        OR (doc_kind IN ('prompt', 'assistant') AND turn_id IS NOT NULL AND typeof(turn_id) = 'blob' AND length(turn_id) = 16)
    )
) STRICT;

CREATE INDEX idx_thread_search_docs_thread
    ON thread_search_docs(thread_id);
CREATE UNIQUE INDEX uq_thread_search_docs_title
    ON thread_search_docs(thread_id)
    WHERE doc_kind = 'title';
CREATE UNIQUE INDEX uq_thread_search_docs_turn
    ON thread_search_docs(turn_id, doc_kind)
    WHERE turn_id IS NOT NULL;

CREATE VIRTUAL TABLE thread_search_fts USING fts5(
    body,
    content='',
    contentless_delete=1,
    tokenize='trigram remove_diacritics 1'
);

INSERT INTO thread_search_fts(thread_search_fts, rank) VALUES ('automerge', 8);

CREATE TRIGGER trg_thread_search_docs_after_delete
AFTER DELETE ON thread_search_docs
BEGIN
    DELETE FROM thread_search_fts WHERE rowid = old.id;
END;
";

/// Scheduled automation and usage telemetry tables (tables 15-18).
const AUTOMATION_AND_USAGE_SQL: &str = r"
CREATE TABLE scheduled_tasks (
    id BLOB PRIMARY KEY CHECK (typeof(id) = 'blob' AND length(id) = 16),
    workspace_id BLOB NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT
        CHECK (typeof(workspace_id) = 'blob' AND length(workspace_id) = 16),
    title TEXT NOT NULL CHECK (length(trim(title)) > 0),
    prompt TEXT NOT NULL,
    rich_prompt_json TEXT CHECK (rich_prompt_json IS NULL OR json_valid(rich_prompt_json)),
    references_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(references_json) AND json_type(references_json) = 'array'),
    is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
    lifecycle_status TEXT NOT NULL DEFAULT 'active'
        CHECK (lifecycle_status IN ('active', 'paused', 'completed')),
    schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('once', 'interval', 'fixed_time')),
    schedule_json TEXT NOT NULL CHECK (json_valid(schedule_json)),
    destination_mode TEXT NOT NULL DEFAULT 'fresh_session'
        CHECK (destination_mode IN ('fresh_session', 'new_thread', 'continue_thread')),
    bound_thread_id BLOB REFERENCES threads(id) ON DELETE SET NULL
        CHECK (bound_thread_id IS NULL OR (typeof(bound_thread_id) = 'blob' AND length(bound_thread_id) = 16)),
    worktree_mode TEXT NOT NULL DEFAULT 'workspace_root'
        CHECK (worktree_mode IN ('workspace_root', 'existing_worktree', 'new_worktree')),
    worktree_config_json TEXT NOT NULL CHECK (json_valid(worktree_config_json)),
    provider_id TEXT NOT NULL CHECK (length(trim(provider_id)) > 0),
    instance_id TEXT NOT NULL CHECK (length(trim(instance_id)) > 0),
    model_id TEXT CHECK (model_id IS NULL OR length(trim(model_id)) > 0),
    reasoning_effort TEXT CHECK (reasoning_effort IS NULL OR length(trim(reasoning_effort)) > 0),
    permission_mode TEXT NOT NULL DEFAULT 'read_only'
        CHECK (permission_mode IN ('read_only', 'ask', 'auto_edit', 'full_access')),
    gate_command TEXT CHECK (gate_command IS NULL OR length(trim(gate_command)) > 0),
    next_run_at INTEGER,
    last_run_at INTEGER,
    last_run_status TEXT CHECK (
        last_run_status IS NULL
        OR last_run_status IN ('running', 'succeeded', 'failed', 'skipped', 'interrupted')
    ),
    last_run_error_message TEXT,
    scheduled_run_count INTEGER NOT NULL DEFAULT 0 CHECK (scheduled_run_count >= 0),
    manual_run_count INTEGER NOT NULL DEFAULT 0 CHECK (manual_run_count >= 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK (
        (is_enabled = 1 AND lifecycle_status = 'active')
        OR (is_enabled = 0 AND lifecycle_status IN ('paused', 'completed') AND next_run_at IS NULL)
    )
) STRICT;

CREATE INDEX idx_scheduled_tasks_due
    ON scheduled_tasks(next_run_at ASC, id ASC)
    WHERE is_enabled = 1 AND next_run_at IS NOT NULL;
CREATE INDEX idx_scheduled_tasks_workspace
    ON scheduled_tasks(workspace_id, updated_at DESC);
CREATE INDEX idx_scheduled_tasks_bound_thread
    ON scheduled_tasks(bound_thread_id)
    WHERE bound_thread_id IS NOT NULL;
CREATE INDEX idx_scheduled_tasks_running
    ON scheduled_tasks(id)
    WHERE last_run_status = 'running';

CREATE TABLE scheduled_task_runs (
    id BLOB PRIMARY KEY CHECK (typeof(id) = 'blob' AND length(id) = 16),
    task_id BLOB NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE
        CHECK (typeof(task_id) = 'blob' AND length(task_id) = 16),
    trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('scheduled', 'manual')),
    scheduled_at INTEGER,
    status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'skipped', 'interrupted')),
    skip_reason TEXT CHECK (
        skip_reason IS NULL
        OR skip_reason IN ('missed_window', 'gate_exit_non_zero', 'thread_busy', 'workspace_unavailable', 'provider_unavailable')
    ),
    gate_exit_code INTEGER,
    gate_output TEXT,
    error_message TEXT,
    thread_id BLOB REFERENCES threads(id) ON DELETE SET NULL
        CHECK (thread_id IS NULL OR (typeof(thread_id) = 'blob' AND length(thread_id) = 16)),
    turn_id BLOB CHECK (turn_id IS NULL OR (typeof(turn_id) = 'blob' AND length(turn_id) = 16)),
    started_at INTEGER NOT NULL,
    completed_at INTEGER,
    CHECK (
        (status = 'skipped' AND skip_reason IS NOT NULL)
        OR (status != 'skipped' AND skip_reason IS NULL)
    )
) STRICT;

CREATE INDEX idx_scheduled_task_runs_task
    ON scheduled_task_runs(task_id, started_at);
CREATE INDEX idx_scheduled_task_runs_thread
    ON scheduled_task_runs(thread_id)
    WHERE thread_id IS NOT NULL;
CREATE INDEX idx_scheduled_task_runs_running
    ON scheduled_task_runs(id)
    WHERE status = 'running';

CREATE TABLE usage_records (
    turn_id BLOB PRIMARY KEY CHECK (typeof(turn_id) = 'blob' AND length(turn_id) = 16),
    thread_id BLOB REFERENCES threads(id) ON DELETE SET NULL
        CHECK (thread_id IS NULL OR (typeof(thread_id) = 'blob' AND length(thread_id) = 16)),
    workspace_id BLOB REFERENCES workspaces(id) ON DELETE SET NULL
        CHECK (workspace_id IS NULL OR (typeof(workspace_id) = 'blob' AND length(workspace_id) = 16)),
    thread_title_snapshot TEXT,
    provider_id TEXT NOT NULL CHECK (length(trim(provider_id)) > 0),
    instance_id TEXT,
    native_session_id TEXT,
    model_id TEXT,
    started_at INTEGER NOT NULL,
    completed_at INTEGER NOT NULL,
    duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
    input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
    output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
    cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
    cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
    reasoning_tokens INTEGER NOT NULL DEFAULT 0 CHECK (reasoning_tokens >= 0),
    reported_cost_nanodollars INTEGER CHECK (reported_cost_nanodollars IS NULL OR reported_cost_nanodollars >= 0)
) STRICT;

CREATE INDEX idx_usage_records_completed
    ON usage_records(completed_at DESC, turn_id DESC);
CREATE INDEX idx_usage_records_workspace_completed
    ON usage_records(workspace_id, completed_at DESC)
    WHERE workspace_id IS NOT NULL;
CREATE INDEX idx_usage_records_thread_completed
    ON usage_records(thread_id, completed_at ASC)
    WHERE thread_id IS NOT NULL;
CREATE INDEX idx_usage_records_instance_completed
    ON usage_records(instance_id, completed_at DESC)
    WHERE instance_id IS NOT NULL AND model_id IS NOT NULL;

CREATE TABLE usage_daily_rollups (
    local_date TEXT NOT NULL CHECK (
        length(local_date) = 10
        AND local_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    ),
    workspace_id BLOB NOT NULL DEFAULT X'00000000000000000000000000000000'
        CHECK (typeof(workspace_id) = 'blob' AND length(workspace_id) = 16),
    provider_id TEXT NOT NULL CHECK (length(trim(provider_id)) > 0),
    instance_id TEXT NOT NULL DEFAULT '',
    model_id TEXT NOT NULL DEFAULT '',
    turn_count INTEGER NOT NULL DEFAULT 0 CHECK (turn_count >= 0),
    input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
    output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
    cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
    cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
    reasoning_tokens INTEGER NOT NULL DEFAULT 0 CHECK (reasoning_tokens >= 0),
    known_cost_nanodollars INTEGER NOT NULL DEFAULT 0 CHECK (known_cost_nanodollars >= 0),
    estimated_cost_nanodollars INTEGER NOT NULL DEFAULT 0 CHECK (estimated_cost_nanodollars >= 0),
    cache_savings_nanodollars INTEGER NOT NULL DEFAULT 0 CHECK (cache_savings_nanodollars >= 0),
    known_cost_turn_count INTEGER NOT NULL DEFAULT 0 CHECK (known_cost_turn_count >= 0),
    estimated_cost_turn_count INTEGER NOT NULL DEFAULT 0 CHECK (estimated_cost_turn_count >= 0),
    unknown_cost_turn_count INTEGER NOT NULL DEFAULT 0 CHECK (unknown_cost_turn_count >= 0),
    total_duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (total_duration_ms >= 0),
    PRIMARY KEY (local_date, workspace_id, provider_id, instance_id, model_id)
) WITHOUT ROWID, STRICT;

CREATE INDEX idx_usage_daily_rollups_workspace_date
    ON usage_daily_rollups(workspace_id, local_date DESC);
";

/// Creates the full 19-table baseline schema inside a fresh-database transaction.
pub(super) fn initialize_schema(
    tx: &Transaction<'_>,
    schema_version: i64,
) -> Result<(), rusqlite::Error> {
    tx.execute_batch(WORKSPACE_DOMAIN_SQL)?;
    tx.execute_batch(THREAD_DOMAIN_SQL)?;
    tx.execute_batch(THREAD_TAGS_TABLE_SQL)?;
    tx.execute_batch(AUTOMATION_AND_USAGE_SQL)?;
    tx.pragma_update(None, "user_version", schema_version)?;
    Ok(())
}

/// Safely migrates an existing `user_version = 1` database to `user_version = 2` by adding `thread_tags`.
pub(super) fn migrate_v1_to_v2(
    tx: &Transaction<'_>,
    target_version: i64,
) -> Result<(), rusqlite::Error> {
    tx.execute_batch(THREAD_TAGS_TABLE_SQL)?;
    tx.pragma_update(None, "user_version", target_version)?;
    Ok(())
}

/// Checks whether `table` exposes a column named `column_name`.
fn table_has_column(
    connection: &Connection,
    table: &str,
    column_name: &str,
) -> Result<bool, StorageError> {
    let sql = format!("PRAGMA table_info({table})");
    let mut stmt = connection.prepare(&sql)?;
    let columns = stmt.query_map([], |row| row.get::<_, String>(1))?;
    for col in columns {
        if col? == column_name {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Verifies baseline tables expected for an existing database at `version` before migration.
pub(super) fn verify_required_tables_for_version(
    connection: &Connection,
    version: i64,
) -> Result<(), StorageError> {
    let required_tables = if version == 1 {
        REQUIRED_V1_BASELINE_TABLES
    } else {
        REQUIRED_BASELINE_TABLES
    };
    verify_tables_and_columns(connection, required_tables)
}

/// Verifies all 19 baseline tables exist, retired tables are absent, and required baseline
/// columns are present on a connection, transaction, or candidate snapshot.
pub(super) fn verify_required_tables(connection: &Connection) -> Result<(), StorageError> {
    verify_tables_and_columns(connection, REQUIRED_BASELINE_TABLES)
}

/// Validates that `required_tables`, no retired tables, and all required columns exist.
fn verify_tables_and_columns(
    connection: &Connection,
    required_tables: &[&str],
) -> Result<(), StorageError> {
    for table in required_tables {
        let exists: i64 = connection.query_row(
            "SELECT COUNT(1) FROM sqlite_schema WHERE type = 'table' AND name = ?1",
            [table],
            |row| row.get(0),
        )?;
        if exists == 0 {
            return Err(StorageError::InvalidBackup(
                crate::storage::backup::BackupValidationErrorKind::MissingBaselineTables,
            ));
        }
    }
    let retired_exists: i64 = connection.query_row(
        "SELECT COUNT(1) FROM sqlite_schema WHERE type = 'table' AND name = 'workspace_extension_trusts'",
        [],
        |row| row.get(0),
    )?;
    if retired_exists != 0 {
        return Err(StorageError::InvalidBackup(
            crate::storage::backup::BackupValidationErrorKind::MissingBaselineTables,
        ));
    }
    let required_columns = [
        ("workspaces", "auto_run_worktree_setup"),
        ("threads", "followup_pause_reason"),
        ("threads", "origin"),
        ("threads", "mcp_caller_label"),
        ("threads", "mcp_parent_thread_id"),
        ("thread_drafts", "skills_json"),
        ("turn_checkpoints", "concurrent_sibling_turn"),
    ];
    for (table, column) in required_columns {
        if !table_has_column(connection, table, column)? {
            return Err(StorageError::InvalidBackup(
                crate::storage::backup::BackupValidationErrorKind::MissingBaselineTables,
            ));
        }
    }
    Ok(())
}
