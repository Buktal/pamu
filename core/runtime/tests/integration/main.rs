//! Single integration test binary entry point for `runtime`.

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

mod attachments;
mod capacity;
mod catalog;
mod checkpoint_boundary_acceptance;
mod common;
mod compaction;
mod composer_permissions_acceptance;
mod concurrent_execution;
mod execution_root_isolation;
mod exit;
mod exit_and_recovery_acceptance;
mod export;
mod extensions_foundation;
mod external_mcp_control_plane;
mod git;
mod git_delivery_acceptance;
mod history_paging;
mod interaction;
mod managed_worktrees;
mod marketplace_acceptance;
mod marketplace_registry;
mod mcp_internal;
mod mcp_protocol;
mod multi_instance;
mod native_session_import;
mod native_subagents;
mod probe_preemption;
mod provider_instances_acceptance;
mod provider_switch;
mod remote_skills;
mod rules_and_skills_discovery;
mod runtime;
mod scheduled_tasks_acceptance;
mod search;
mod session_ops_acceptance;
mod session_ops_foundation;
mod soak_and_regression;
mod storage_backup_and_recovery;
mod terminal_lifecycle_acceptance;
mod terminal_pty_acceptance;
mod thread_fork;
mod thread_ops;
mod thread_rewind;
mod thread_trace;
mod usage_foundation;
mod usage_live_capture;
mod usage_pricing_and_scanner;
mod usage_telemetry_acceptance;
mod workspace_directory_watching;
mod workspace_extensions_acceptance;
mod workspace_file_preview_and_watch;
mod workspace_files;
mod workspace_git_acceptance;
mod workspace_trust_guard;
mod worktree_boundary_acceptance;
