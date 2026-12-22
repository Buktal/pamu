//! Production `tauri-specta` v2 IPC registry assembling all 157 Tauri commands and 12 backend
//! push events into a single source of truth for both runtime dispatch and TypeScript bindings.

use pamu_agent_runtime::{
    git::GitChangedEvent,
    host_contracts::{
        AntigravityAuthEventPayload, BuiltinDriver, MenuAction, NotificationClickedEvent,
        ProviderAuthChangedEvent, ThreadActivityEvent, WindowState,
    },
    model::{ProviderAccentColor, ProviderCapabilities, ProviderDriverKind, RuntimeExitSummary},
    updater::DesktopUpdateState,
    usage::RuntimeQuotaUpdatedEvent,
    workspace_files::WorkspaceDirectoriesChangedEvent,
    worktrees::WorktreeCreationProgressEvent,
};
use pamu_provider_api::{
    ProviderCatalog, ProviderCommand, ProviderEvent, ProviderFailure, TurnUsageReport,
};
use serde::{Deserialize, Serialize};
use tauri::Wry;
use tauri_specta::{Builder, ErrorHandlingMode, Event, collect_commands, collect_events};

use crate::{commands, providers};

#[cfg(test)]
mod tests;

/// Typed backend push event for `pamu://antigravity-auth-event`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://antigravity-auth-event")]
pub struct AntigravityAuthPushEvent(pub AntigravityAuthEventPayload);

/// Typed backend push event for `pamu://exit-requested`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://exit-requested")]
pub struct ExitPromptEvent(pub RuntimeExitSummary);

/// Typed backend push event for `pamu://exit-settling`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://exit-settling")]
pub struct ExitSettlingEvent(pub ());

/// Typed backend push event for `pamu://git-changed`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://git-changed")]
pub struct GitChangedPushEvent(pub GitChangedEvent);

/// Typed backend push event for `pamu://menu-action`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://menu-action")]
pub struct MenuActionEvent(pub MenuAction);

/// Typed backend push event for `pamu://notification-clicked`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://notification-clicked")]
pub struct NotificationClickedPushEvent(pub NotificationClickedEvent);

/// Typed backend push event for `pamu://provider-auth-changed`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://provider-auth-changed")]
pub struct ProviderAuthChangedPushEvent(pub ProviderAuthChangedEvent);

/// Typed backend push event for `pamu://runtime-quota-updated`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://runtime-quota-updated")]
pub struct RuntimeQuotaUpdatedPushEvent(pub RuntimeQuotaUpdatedEvent);

/// Typed backend push event for `pamu://runtime-thread-activity`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://runtime-thread-activity")]
pub struct RuntimeThreadActivityPushEvent(pub ThreadActivityEvent);

/// Typed backend push event for `pamu://updater-state`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://updater-state")]
pub struct UpdaterStateEvent(pub DesktopUpdateState);

/// Typed backend push event for `pamu://workspace-dirs-changed`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://workspace-dirs-changed")]
pub struct WorkspaceDirsChangedPushEvent(pub WorkspaceDirectoriesChangedEvent);

/// Typed backend push event for `pamu://worktree-creation-progress`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://worktree-creation-progress")]
pub struct WorktreeCreationProgressPushEvent(pub WorktreeCreationProgressEvent);

/// Builds the single authoritative `tauri-specta` v2 IPC builder for runtime dispatch and contract export.
// Houses the single declarative `collect_commands![]` registry for all 157 Tauri commands.
#[allow(clippy::too_many_lines)]
pub fn ipc_builder() -> Builder<Wry> {
    Builder::<Wry>::new()
        .error_handling(ErrorHandlingMode::Result)
        .disable_serde_phases()
        .dangerously_cast_bigints_to_number()
        .typ::<BuiltinDriver>()
        .typ::<ProviderAccentColor>()
        .typ::<ProviderCapabilities>()
        .typ::<ProviderCatalog>()
        .typ::<ProviderCommand>()
        .typ::<ProviderDriverKind>()
        .typ::<ProviderEvent>()
        .typ::<ProviderFailure>()
        .typ::<TurnUsageReport>()
        .typ::<WindowState>()
        .commands(collect_commands![
            // Lifecycle
            commands::lifecycle::main_window_ready,
            commands::lifecycle::report_ui_failure,
            commands::lifecycle::shell_request_exit,
            commands::lifecycle::shell_cancel_exit,
            commands::lifecycle::shell_confirm_exit,
            commands::lifecycle::shell_startup_recovery,
            // Data recovery
            commands::data_recovery::shell_get_pending_exit_summary,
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
            // Native file/directory pickers
            commands::dialogs::shell_pick_terminal_shell,
            commands::dialogs::shell_pick_provider_executable,
            commands::dialogs::shell_pick_workspace_directory,
            commands::dialogs::shell_pick_worktrees_directory,
            commands::dialogs::shell_pick_attachments,
            // Provider instances, Antigravity auth & marketplace
            providers::instances::shell_create_provider_instance,
            providers::instances::shell_update_provider_instance,
            providers::instances::shell_delete_provider_instance,
            providers::instances::shell_set_default_provider_instance,
            providers::antigravity_auth::antigravity_start_login,
            providers::antigravity_auth::antigravity_cancel_login,
            providers::antigravity_auth::antigravity_logout,
            providers::antigravity_auth::antigravity_refresh_models,
            providers::marketplace::commands::marketplace_list_catalog,
            providers::marketplace::commands::marketplace_refresh_agent,
            providers::marketplace::commands::marketplace_get_command_guidance,
            providers::marketplace::commands::acp_authenticate_instance,
            providers::marketplace::commands::acp_prepare_terminal_auth,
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
            commands::extensions::agent_grant_workspace_extension_trust,
            commands::extensions::agent_revoke_workspace_extension_trust,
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
            commands::workspace_files::agent_watch_workspace_directories,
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
            commands::git::git_preview_push,
            commands::git::git_push_branch,
            commands::git::git_cancel_push,
            // Pull requests
            commands::pull_requests::pr_get_branch_status,
            commands::pull_requests::pr_prepare_create,
            commands::pull_requests::pr_create,
            commands::pull_requests::pr_list_thread_links,
            commands::pull_requests::pr_list_linked_threads,
            // Managed worktrees
            commands::worktrees::agent_list_managed_worktrees,
            commands::worktrees::agent_list_worktree_start_refs,
            commands::worktrees::agent_cancel_worktree_creation,
            commands::worktrees::agent_list_worktree_creations,
            commands::worktrees::agent_remove_managed_worktree,
            commands::worktrees::agent_prune_managed_worktrees,
            commands::worktrees::agent_rebuild_thread_worktree,
            // Checkpoints
            commands::checkpoints::agent_get_checkpoint_diff,
            commands::checkpoints::agent_preview_checkpoint_restore,
            commands::checkpoints::agent_restore_checkpoint,
            // Integrated terminal
            commands::terminal::agent_terminal_create,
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
            commands::runtime::workspaces::agent_register_workspace,
            commands::runtime::workspaces::agent_relocate_workspace,
            commands::runtime::workspaces::agent_update_workspace_defaults,
            commands::runtime::workspaces::agent_remove_workspace,
            // Runtime: threads
            commands::runtime::threads::agent_threads,
            commands::runtime::threads::agent_search_threads,
            commands::runtime::threads::agent_create_thread,
            commands::runtime::threads::agent_set_thread_permission_mode,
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
            commands::runtime::threads::agent_get_composer_draft,
            commands::runtime::threads::agent_upsert_composer_draft,
            commands::runtime::threads::agent_delete_composer_draft,
            // Runtime: turns & streaming
            commands::runtime::turns::agent_snapshot,
            commands::runtime::turns::agent_get_thread_history_page,
            commands::runtime::turns::agent_get_thread_history_around_turn,
            commands::runtime::turns::agent_get_turn_item_detail,
            commands::runtime::turns::agent_send,
            commands::runtime::turns::agent_interrupt,
            commands::runtime::turns::agent_cancel_subagent,
            commands::runtime::turns::agent_respond,
            commands::runtime::turns::agent_subscribe,
            commands::runtime::turns::agent_unsubscribe,
            // Runtime: attachments
            commands::runtime::attachments::agent_stage_attachment,
            commands::runtime::attachments::agent_cancel_staged_attachment,
            commands::runtime::attachments::agent_get_attachment_preview,
            // Runtime: session ops
            commands::runtime::session_ops::agent_compact_thread,
            commands::runtime::session_ops::agent_cancel_thread_compaction,
            commands::runtime::session_ops::agent_fork_thread,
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
        ])
        .events(collect_events![
            AntigravityAuthPushEvent,
            ExitPromptEvent,
            ExitSettlingEvent,
            GitChangedPushEvent,
            MenuActionEvent,
            NotificationClickedPushEvent,
            ProviderAuthChangedPushEvent,
            RuntimeQuotaUpdatedPushEvent,
            RuntimeThreadActivityPushEvent,
            UpdaterStateEvent,
            WorkspaceDirsChangedPushEvent,
            WorktreeCreationProgressPushEvent,
        ])
}
