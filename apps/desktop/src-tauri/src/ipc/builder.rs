//! Single authoritative `tauri-specta` v2 IPC builder registering all 199 Tauri commands and 15 push events.

use pamu_provider_api::{ProviderCatalog, ProviderCommand, ProviderEvent};
use tauri::Wry;
use tauri_specta::{Builder, ErrorHandlingMode, collect_commands};

use super::events::collect_ipc_events;
use crate::commands;

/// Builds the single authoritative `tauri-specta` v2 IPC builder for runtime dispatch and contract export.
// Houses the single declarative `collect_commands![]` registry for all 199 Tauri commands.
#[expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]
pub fn ipc_builder() -> Builder<Wry> {
    Builder::<Wry>::new()
        .error_handling(ErrorHandlingMode::Result)
        .disable_serde_phases()
        .typ::<ProviderCatalog>()
        .typ::<ProviderCommand>()
        .typ::<ProviderEvent>()
        .commands(collect_commands![
            // Lifecycle
            commands::lifecycle::shell_main_window_ready,
            commands::lifecycle::shell_report_ui_failure,
            commands::lifecycle::shell_request_exit,
            commands::lifecycle::shell_cancel_exit,
            commands::lifecycle::shell_confirm_exit,
            commands::lifecycle::shell_ack_exit_prompt,
            commands::lifecycle::shell_ack_drafts_flushed,
            commands::lifecycle::shell_startup_recovery,
            commands::lifecycle::shell_dismiss_unclean_exit,
            commands::lifecycle::shell_get_pending_exit_summary,
            // Data recovery
            commands::data_recovery::shell_get_storage_info,
            commands::data_recovery::shell_open_data_dir,
            commands::data_recovery::shell_export_database_snapshot,
            commands::data_recovery::shell_pick_database_snapshot,
            commands::data_recovery::shell_restore_database_snapshot,
            commands::data_recovery::shell_reset_local_data,
            commands::data_recovery::shell_reset_credentials_vault,
            // Shell & settings
            commands::shell::settings_ops::shell_get_settings,
            commands::shell::settings_ops::shell_update_settings,
            commands::shell::settings_ops::shell_get_terminal_shell_info,
            commands::shell::settings_ops::shell_get_worktrees_directory_info,
            commands::shell::settings_ops::shell_host_info,
            commands::shell::settings_ops::shell_open_log_dir,
            commands::shell::system_ops::shell_open_provider_docs,
            commands::shell::system_ops::shell_open_external_url,
            commands::shell::system_ops::shell_reveal_workspace_path,
            commands::shell::system_ops::shell_open_in_external_editor,
            commands::shell::system_ops::shell_request_unfocused_attention,
            // Right-pane built-in browser preview & element picker
            commands::shell::browser_ops::shell_browser_navigate,
            commands::shell::browser_ops::shell_browser_sync_bounds,
            commands::shell::browser_ops::shell_browser_reload,
            commands::shell::browser_ops::shell_browser_go_back,
            commands::shell::browser_ops::shell_browser_go_forward,
            commands::shell::browser_ops::shell_browser_start_element_picker,
            commands::shell::browser_ops::shell_browser_cancel_element_picker,
            commands::shell::browser_ops::shell_browser_close,
            commands::shell::browser_ops::shell_browser_popup_more_menu,
            commands::shell::browser_ops::shell_browser_prepare_workspace_file,
            // Native file/directory pickers
            commands::dialogs::shell_pick_terminal_shell,
            commands::dialogs::shell_pick_provider_executable,
            commands::dialogs::shell_pick_workspace_directory,
            commands::dialogs::shell_pick_attachments,
            // Provider instances, Antigravity auth & marketplace
            commands::providers::instances::shell_create_provider_instance,
            commands::providers::instances::shell_update_provider_instance,
            commands::providers::instances::shell_delete_provider_instance,
            commands::providers::instances::shell_set_default_provider_instance,
            commands::providers::antigravity_auth::shell_antigravity_start_login,
            commands::providers::antigravity_auth::shell_antigravity_cancel_login,
            commands::providers::antigravity_auth::shell_antigravity_logout,
            commands::providers::antigravity_auth::shell_antigravity_refresh_models,
            commands::providers::marketplace::shell_marketplace_list_catalog,
            commands::providers::marketplace::shell_marketplace_refresh_agent,
            commands::providers::marketplace::shell_marketplace_get_command_guidance,
            commands::providers::marketplace::shell_acp_authenticate_instance,
            commands::providers::marketplace::shell_acp_prepare_terminal_auth,
            // Diagnostics bundle
            commands::diagnostics_bundle::shell_export_diagnostic_bundle,
            // Extensions & external MCP
            commands::extensions::shell_list_external_mcp_servers,
            commands::extensions::shell_create_external_mcp_server,
            commands::extensions::shell_update_external_mcp_server,
            commands::extensions::shell_clone_external_mcp_server,
            commands::extensions::shell_delete_external_mcp_server,
            commands::extensions::shell_import_native_mcp_server,
            commands::extensions::agent_get_workspace_extensions,
            commands::extensions::agent_set_workspace_extension_override,
            commands::extensions::agent_probe_external_mcp,
            // Updater
            commands::updater::shell_get_update_state,
            commands::updater::shell_check_for_updates,
            commands::updater::shell_download_update,
            commands::updater::shell_install_update_and_restart,
            // Workspace files
            commands::workspace_files::agent_search_workspace_files,
            commands::workspace_files::agent_grep_workspace_files,
            commands::workspace_files::agent_validate_workspace_references,
            commands::workspace_files::agent_list_workspace_directory,
            commands::workspace_files::agent_read_workspace_file_preview,
            commands::workspace_files::agent_write_workspace_file,
            commands::workspace_files::agent_watch_workspace_directories,
            commands::workspace_files::agent_create_workspace_file,
            commands::workspace_files::agent_create_workspace_directory,
            commands::workspace_files::agent_rename_workspace_entry,
            commands::workspace_files::agent_trash_workspace_entry,
            // Local Git & remote push
            commands::git::agent_git_status,
            commands::git::agent_git_diff,
            commands::git::agent_git_stage_files,
            commands::git::agent_git_unstage_files,
            commands::git::agent_git_discard_files,
            commands::git::agent_git_stash_push,
            commands::git::agent_git_stash_pop,
            commands::git::agent_git_fetch,
            commands::git::agent_git_pull,
            commands::git::agent_git_commit,
            commands::git::agent_git_list_branches,
            commands::git::agent_git_switch_branch,
            commands::git::agent_git_create_branch,
            commands::git::agent_git_watch_workspace,
            commands::git::agent_git_preview_push,
            commands::git::agent_git_push_branch,
            commands::git::agent_git_cancel_push,
            commands::git::agent_git_cancel_remote_sync,
            // Pull requests
            commands::pull_requests::agent_pr_get_branch_status,
            commands::pull_requests::agent_pr_prepare_create,
            commands::pull_requests::agent_pr_create,
            commands::pull_requests::agent_pr_list_thread_links,
            commands::pull_requests::agent_pr_list_linked_threads,
            commands::pull_requests::agent_pr_list_review_threads,
            commands::pull_requests::agent_pr_get_check_log,
            // Managed worktrees
            commands::worktrees::agent_list_managed_worktrees,
            commands::worktrees::agent_list_worktree_start_refs,
            commands::worktrees::agent_cancel_worktree_creation,
            commands::worktrees::agent_list_worktree_creations,
            commands::worktrees::agent_remove_managed_worktree,
            commands::worktrees::agent_prune_managed_worktrees,
            commands::worktrees::agent_rebuild_thread_worktree,
            commands::worktrees::agent_start_worktree_setup,
            commands::worktrees::agent_wait_worktree_setup,
            // Checkpoints
            commands::checkpoints::agent_get_checkpoint_diff,
            commands::checkpoints::agent_preview_checkpoint_restore,
            commands::checkpoints::agent_restore_checkpoint,
            // Integrated terminal
            commands::terminal::agent_terminal_create,
            commands::terminal::agent_terminal_create_setup,
            commands::terminal::agent_terminal_list,
            commands::terminal::agent_terminal_attach,
            commands::terminal::agent_terminal_detach,
            commands::terminal::agent_terminal_write,
            commands::terminal::agent_terminal_resize,
            commands::terminal::agent_terminal_stop,
            commands::terminal::agent_terminal_restart,
            commands::terminal::agent_terminal_clear,
            commands::terminal::agent_terminal_close,
            // Runtime: providers
            commands::runtime::providers::agent_providers,
            commands::runtime::providers::agent_probe_instance,
            commands::runtime::providers::agent_list_provider_catalog,
            // Runtime: workspaces
            commands::runtime::workspaces::agent_workspaces,
            commands::runtime::workspaces::agent_reorder_workspaces,
            commands::runtime::workspaces::agent_register_workspace,
            commands::runtime::workspaces::agent_relocate_workspace,
            commands::runtime::workspaces::agent_update_workspace_defaults,
            commands::runtime::workspaces::agent_set_workspace_auto_run_worktree_setup,
            commands::runtime::workspaces::agent_preview_workspace_remove,
            commands::runtime::workspaces::agent_remove_workspace,
            // Runtime: threads
            commands::runtime::threads::agent_threads,
            commands::runtime::threads::agent_list_side_chats,
            commands::runtime::threads::agent_search_threads,
            commands::runtime::threads::agent_create_thread,
            commands::runtime::threads::agent_set_thread_execution_settings,
            commands::runtime::threads::agent_rename_thread,
            commands::runtime::threads::agent_set_thread_pinned,
            commands::runtime::threads::agent_archive_thread,
            commands::runtime::threads::agent_restore_thread,
            commands::runtime::threads::agent_archived_threads,
            commands::runtime::threads::agent_preview_batch_thread_delete,
            commands::runtime::threads::agent_delete_archived_threads,
            commands::runtime::threads::agent_preview_thread_delete,
            commands::runtime::threads::agent_delete_thread,
            commands::runtime::threads::agent_export_thread,
            commands::runtime::threads::agent_get_thread_draft,
            commands::runtime::threads::agent_upsert_thread_draft,
            commands::runtime::threads::agent_delete_thread_draft,
            // Runtime: turns & streaming
            commands::runtime::turns::agent_snapshot,
            commands::runtime::turns::agent_get_thread_history_page,
            commands::runtime::turns::agent_get_thread_history_around_turn,
            commands::runtime::turns::agent_get_thread_trace,
            commands::runtime::turns::agent_get_turn_item_detail,
            commands::runtime::turns::agent_send,
            commands::runtime::turns::agent_interrupt,
            commands::runtime::turns::agent_cancel_subagent,
            commands::runtime::turns::agent_respond,
            commands::runtime::turns::agent_subscribe,
            commands::runtime::turns::agent_unsubscribe,
            // Runtime: persistent follow-up queue
            commands::runtime::followups::agent_enqueue_thread_followup,
            commands::runtime::followups::agent_update_thread_followup,
            commands::runtime::followups::agent_remove_thread_followup,
            commands::runtime::followups::agent_reorder_thread_followup,
            commands::runtime::followups::agent_promote_thread_followup,
            commands::runtime::followups::agent_resume_thread_followups,
            commands::runtime::followups::agent_set_thread_followup_editing,
            // Runtime: attachments
            commands::runtime::attachments::agent_stage_attachment,
            commands::runtime::attachments::agent_cancel_staged_attachment,
            commands::runtime::attachments::agent_get_attachment_preview,
            // Runtime: session ops
            commands::runtime::session_ops::agent_compact_thread,
            commands::runtime::session_ops::agent_cancel_thread_compaction,
            commands::runtime::session_ops::agent_fork_thread,
            commands::runtime::session_ops::agent_rewind_thread,
            commands::runtime::session_ops::agent_list_native_sessions,
            commands::runtime::session_ops::agent_import_native_sessions,
            commands::runtime::session_ops::agent_get_thread_context_handoff,
            commands::runtime::session_ops::agent_preview_provider_switch,
            commands::runtime::session_ops::agent_commit_provider_switch,
            // Runtime: usage & pricing
            commands::runtime::usage::agent_get_usage_dashboard,
            commands::runtime::usage::agent_get_thread_usage_summary,
            commands::runtime::usage::agent_get_runtime_status,
            commands::runtime::usage::agent_reset_usage_stats,
            commands::runtime::usage::agent_sync_model_pricing,
            // Scheduled tasks
            commands::scheduled_tasks::agent_list_scheduled_tasks,
            commands::scheduled_tasks::agent_create_scheduled_task,
            commands::scheduled_tasks::agent_update_scheduled_task,
            commands::scheduled_tasks::agent_set_scheduled_task_enabled,
            commands::scheduled_tasks::agent_delete_scheduled_task,
            commands::scheduled_tasks::agent_run_scheduled_task_now,
            commands::scheduled_tasks::agent_list_scheduled_task_runs,
        ])
        .events(collect_ipc_events())
}
