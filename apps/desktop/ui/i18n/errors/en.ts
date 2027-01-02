/**
 * English copy for cross-cutting command failures and structured IPC error codes.
 */
import type { CommandFailureCode } from "@pamu/contracts";

const enErrorCodes = {
  disk_full: "Disk space is exhausted. Free up disk space and retry.",
  corrupt_database:
    "The chat database is corrupted or unreadable. Restart Pamu to view repair options.",
  data_action_in_progress:
    "Pamu is exiting or backing up, restoring, or resetting data. Try again shortly.",
  unsafe_snapshot_target:
    "Choose a location outside Pamu's data directory to save the snapshot.",
  provider_instance_invalid:
    "Agent configuration is invalid. Check the executable path, keys, and settings.",
  provider_auth_failed:
    "Agent authentication failed. Check your API key or account sign-in status.",
  invalid_path: "The target path is invalid or cannot be resolved.",
  unexpected_session:
    "The external chat identifier or state did not match expectations. Start a new chat or re-import and try again.",
  database_error:
    "Local database read/write failed. Check disk health or restart Pamu.",
  io_error: "Local file I/O failed. Check file permissions or disk health.",
  git_command_failed:
    "Git command failed. Check repository state and error details, then retry.",
  terminal_spawn_failed:
    "Could not start the terminal. Check the default shell setting and environment.",
  diagnostic_bundle_failed:
    "Could not export the diagnostic bundle. Check target permissions and disk space, then retry.",
  invalid_settings:
    "The settings values are invalid. Review them and save again.",
  settings_io_error:
    "Could not read or write the local settings file. Check permissions on your data directory.",
  credential_vault_unreadable:
    "Could not decrypt saved credentials (missing master key or corrupted secrets.enc). Open Settings → Data & backup → Clear credentials to reset safely and re-enter them.",
  keyring_unavailable:
    "The operating system keyring is locked or unavailable. Unlock your system keyring and try again.",
  host_open_failed:
    "Could not open the target application, folder, or external editor.",
  dialog_failed: "Could not open the system file or folder dialog.",
  subscription_conflict:
    "A conflicting live update connection is already active for this chat. Refresh and retry.",
  subscription_state_unavailable:
    "Could not initialize live updates for this chat. Please try again.",
  host_command_failed: "Action failed. Inspect error details or logs.",
  unknown_failure:
    "An unexpected error occurred. Keep the Pamu Error ID for troubleshooting.",
  snapshot_retention_exceeded:
    "Protected snapshots exceed the retention limit. A pre-restore safety snapshot cannot be created.",
  invalid_backup:
    "The selected database snapshot is invalid, incompatible, or failed integrity verification.",
  backup_file_unreadable:
    "The selected snapshot file does not exist or cannot be read.",
  backup_path_not_regular_file:
    "The selected path is not a valid snapshot file.",
  backup_file_truncated: "The snapshot file is empty or truncated.",
  backup_file_too_large: "The snapshot file exceeds the 2 GB restore limit.",
  backup_invalid_magic:
    "The snapshot file format is invalid and is not a valid backup file.",
  backup_sqlite_open_failed:
    "Could not open the selected backup file; it may be corrupted.",
  backup_incompatible_version:
    "The snapshot version does not match the current database version.",
  backup_integrity_check_failed:
    "The backup file failed integrity verification.",
  backup_missing_baseline_tables:
    "The snapshot database is missing required tables.",
  git_unavailable: "No usable local git CLI was detected on this machine.",
  git_not_repository: "This workspace is not inside a Git repository.",
  git_empty_commit_message: "Commit message cannot be empty.",
  git_index_locked:
    "The Git index is locked by another process (index.lock). Please try again shortly.",
  git_invalid_path:
    "The request contains an invalid or out-of-bounds Git file path.",
  git_push_no_remote:
    "No Git remote is configured for this repository. Add a remote before pushing.",
  git_push_detached_head:
    "Cannot push from a detached HEAD state. Switch to a local branch first.",
  git_push_default_branch_confirmation_required:
    "Confirmation is required before pushing directly to the default branch.",
  git_push_auth_failed:
    "Git remote authentication failed. Check your local SSH key or Git credential helper.",
  git_push_permission_denied:
    "Permission denied while pushing to this remote repository.",
  git_push_non_fast_forward:
    "The remote branch has newer commits. Pull or rebase before pushing.",
  git_push_remote_rejected:
    "The remote repository rejected this push. Check branch protection rules or server hooks.",
  git_push_timeout: "Git push timed out after 5 minutes and was stopped.",
  git_push_cancelled: "Git push was cancelled.",
  text_generation_cancelled: "AI generation was cancelled.",
  steer_not_supported:
    "This agent does not support live steering during an active reply.",
  steer_limit_reached: "Live guidance limit reached for this reply (max 16).",
  invalid_steer_payload:
    "Live guidance is invalid, exceeds size limits, or includes slash commands or skills.",
  git_push_failed: "Git push failed. Inspect the details and try again.",
  pull_request_unsupported_host:
    "Built-in pull/merge request integration is not supported for this host. Use the browser compare link instead.",
  pull_request_gh_not_installed:
    "GitHub CLI (gh) was not detected on this machine. Install and authenticate gh to continue.",
  pull_request_gh_unauthenticated:
    "GitHub CLI (gh) is not logged into this host. Run `gh auth login` and retry.",
  pull_request_glab_not_installed:
    "GitLab CLI (glab) was not detected on this machine. Install and authenticate glab to continue.",
  pull_request_glab_unauthenticated:
    "GitLab CLI (glab) is not logged into this host. Run `glab auth login` and retry.",
  pull_request_permission_denied:
    "Your authenticated hosting CLI account lacks permission for this pull/merge request operation.",
  pull_request_branch_not_pushed:
    "Push the current branch to a remote before creating a pull/merge request.",
  pull_request_head_equals_base:
    "The source branch cannot match the target base branch.",
  pull_request_empty_title: "Pull/merge request title cannot be empty.",
  pull_request_invalid_reference:
    "Invalid PR or MR reference. Enter #123, !45, or a full GitHub PR / GitLab MR URL.",
  pull_request_not_found:
    "Pull request or merge request was not found on the remote host. Check the number, URL, and permissions.",
  pull_request_repository_mismatch:
    "This PR or MR URL belongs to a different repository than this workspace's Git remotes.",
  pull_request_timeout:
    "Pull/merge request CLI command timed out. Please try again.",
  pull_request_command_failed:
    "Pull/merge request operation failed. Inspect the details and retry.",
  checkpoint_not_found: "The requested workspace checkpoint was not found.",
  checkpoint_unavailable:
    "This workspace checkpoint snapshot is no longer available or has been pruned.",
  checkpoint_selection_empty:
    "Select at least one file before running a checkpoint restore.",
  checkpoint_conflict_confirmation_required:
    "Selected files include externally modified files. Confirm overwrite before restoring.",
  checkpoint_restore_blocked:
    "Checkpoint restore is currently blocked by an active operation in this chat or working folder.",
  checkpoint_restore_failed:
    "Checkpoint restore failed. Pamu attempted to roll back to the pre-restore state.",
  terminal_global_limit_reached:
    "The limit of 64 active terminal sessions has been reached.",
  terminal_write_too_large:
    "A single terminal input write cannot exceed 64 KB.",
  terminal_not_found: "The terminal session no longer exists.",
  terminal_not_running: "The terminal session is not currently running.",
  terminal_invalid_size: "Terminal dimensions are invalid.",
  terminal_invalid_shell:
    "Terminal shell configuration is invalid. Check the shell path in Settings.",
  workspace_entry_not_found:
    "The requested workspace file or directory could not be found.",
  workspace_entry_already_exists:
    "A file or folder already exists at that path.",
  workspace_path_not_file: "The target workspace path is not a file.",
  workspace_path_not_directory: "The target workspace path is not a directory.",
  workspace_entry_unreadable:
    "Unable to read the requested workspace file or directory.",
  workspace_file_conflict:
    "This file changed on disk since it was opened. Choose Overwrite or Discard & reload.",
  workspace_write_too_large:
    "File exceeds the 8 MB inline editing limit. Open it in an external editor to edit.",
  workspace_entry_unwritable:
    "Unable to save the workspace file. Check file permissions or disk space.",
  trash_unavailable: "System trash is unavailable for this location.",
  invalid_workspace_path:
    "The workspace path is outside the allowed workspace boundary.",
  attachment_count_limit_exceeded:
    "A single message can include at most 32 attachments.",
  attachment_size_limit_exceeded:
    "Total attachment size for a single message cannot exceed 50 MB.",
  attachment_not_found:
    "A pending attachment is missing or expired. Please attach it again.",
  attachment_cancelled: "Adding the attachment was cancelled.",
  attachment_invalid: "The attachment is invalid or could not be read.",
  archived_thread_read_only:
    "Archived chats are read-only. Restore the chat before sending messages.",
  archived_thread_cannot_pin: "Archived chats cannot be pinned.",
  active_turn_cannot_archive:
    "This chat has an active reply or pending request. Stop it before archiving.",
  thread_not_found: "Chat not found.",
  turn_in_progress: "This chat already has a reply in progress.",
  turn_not_active: "This reply has already ended or does not exist.",
  subagent_not_active: "This subagent is no longer active or does not exist.",
  subagent_cancel_unsupported:
    "Stopping this subagent individually is not supported for this agent.",
  turn_not_found: "Reply not found.",
  turn_item_not_found:
    "This reply entry does not exist or has no additional detail.",
  request_closed: "This request is already closed or no longer exists.",
  invalid_reply: "The submitted response does not match the pending request.",
  empty_message: "Please enter a message.",
  empty_thread_title: "Chat title cannot be empty.",
  thread_title_too_long: "Chat title cannot exceed 120 characters.",
  scheduled_task_not_found: "The scheduled task could not be found.",
  scheduled_task_limit_reached:
    "The maximum limit of 100 scheduled tasks has been reached.",
  scheduled_task_empty_title: "Scheduled task name cannot be empty.",
  scheduled_task_title_too_long:
    "Scheduled task name cannot exceed 120 characters.",
  scheduled_task_invalid_schedule:
    "The schedule configuration or prompt is invalid. Check your inputs and retry.",
  scheduled_task_past_once_time:
    "One-time scheduled tasks must be set to a future time.",
  scheduled_task_invalid_gate_command:
    "Pre-check command is invalid or exceeds the 2,048-character limit.",
  scheduled_task_already_running:
    "This scheduled task is already running. Try again after it finishes.",
  command_conflict: "This action ID was already used for another message.",
  workspace_not_found: "Please choose a valid workspace folder.",
  workspace_limit_reached:
    "The maximum number of registered workspaces has been reached.",
  invalid_worktree_directory:
    "The worktree copy root folder is invalid. Choose a non-root full path.",
  invalid_execution_root:
    "The working folder is invalid or does not belong to this workspace.",
  worktree_root_unavailable:
    "The worktree copy folder linked to this chat is no longer available on disk.",
  worktree_not_managed:
    "The target path is not a Pamu worktree copy for this workspace.",
  worktree_invalid_start_ref:
    "The selected start branch or commit is invalid. Choose another starting point and try again.",
  worktree_start_ref_missing_subdir:
    "The selected start commit does not contain this workspace subfolder.",
  worktree_invalid_branch_name:
    "The custom branch name is not a valid Git branch name.",
  worktree_branch_already_exists:
    "A branch with that name already exists or conflicts with an existing branch name.",
  worktree_branch_not_found:
    "The local branch recorded for this chat no longer exists, so the worktree copy cannot be rebuilt.",
  worktree_branch_in_use:
    "That local branch is already checked out in another worktree copy.",
  worktree_create_timeout:
    "Creating the worktree copy timed out after 120 seconds and was rolled back.",
  worktree_create_cancelled:
    "Worktree copy creation was cancelled and temporary files were cleaned up.",
  worktree_removing:
    "This worktree copy is currently being removed and cannot accept new actions.",
  worktree_busy:
    "This worktree copy is busy with an active reply or creation task.",
  worktree_dirty:
    "This worktree copy has uncommitted or untracked changes. Confirm force removal to discard them.",
  worktree_locked:
    "This worktree copy is locked. Confirm force removal to unlock and remove it.",
  worktree_has_submodules:
    "This worktree copy contains initialized submodules. Confirm force removal to proceed.",
  worktree_removal_failed:
    "Failed to remove the worktree copy. Close any apps using the folder and retry.",
  worktree_setup_unavailable:
    "This worktree copy does not have a valid setup script configuration to run.",
  provider_instance_not_found: "The specified agent could not be found.",
  provider_instance_deleted:
    "The agent linked to this chat was deleted. History remains read-only, but new messages cannot be sent.",
  provider_instance_disabled:
    "The agent linked to this chat is disabled. Enable it in Settings before sending messages.",
  provider_instance_limit_reached:
    "The maximum limit of 64 agents has been reached.",
  unknown_provider: "This agent is not supported.",
  invalid_server_url:
    "Please enter a valid HTTP or HTTPS server URL supported by this agent.",
  connection_unavailable:
    "The agent connection cannot accept commands right now.",
  invalid_history_cursor: "The history page position is invalid.",
  database_in_use: "Another Pamu process already has this database open.",
  unsupported_data_version:
    "Local data was created by a newer version of Pamu. Please upgrade Pamu before opening.",
  shutting_down: "Pamu is shutting down.",
  main_window_required: "Only the main window can run this action.",
  invalid_external_url:
    "Only well-formed http, https, or mailto links may be opened.",
  updater_unavailable: "The update service is not initialized yet.",
  diagnostic_bundle_budget_too_small:
    "The diagnostic bundle size limit is too small to hold the base manifest. Free disk space or raise the limit and try again.",
  compaction_unsupported: "This agent does not support context compaction.",
  compaction_empty_thread: "This chat has no completed replies to compact yet.",
  compaction_already_queued:
    "A context compaction is already queued for this chat.",
  compaction_in_progress:
    "Context compaction is already in progress for this chat.",
  compaction_timeout: "Context compaction timed out. Please try again later.",
  compaction_failed:
    "Context compaction failed. Inspect the diagnostics and retry.",
  fork_unsupported: "This agent does not support forking chats.",
  fork_at_turn_unsupported:
    "This agent only supports forking from the latest state, not from an earlier reply.",
  fork_active_turn_blocked:
    "Wait for active replies or compactions in the source chat to finish before forking.",
  fork_git_operation_in_progress:
    "Finish the active Git merge, rebase, or conflict resolution in this folder before forking with uncommitted changes.",
  fork_dirty_submodules_blocked:
    "This folder contains submodules with uncommitted changes and cannot be forked with carried changes.",
  fork_source_instance_unavailable:
    "The agent linked to the source chat is disabled or unavailable.",
  fork_source_binding_missing:
    "The source chat is not linked to an external chat yet. Complete at least one reply before forking.",
  fork_timeout: "Forking the chat timed out. Please try again.",
  fork_failed: "Failed to fork the chat. Inspect the details and retry.",
  native_session_list_unsupported:
    "This agent does not support scanning or importing external chats.",
  native_session_scan_timeout:
    "Scanning external chats timed out. Narrow the workspace filter and retry.",
  native_session_external_lock_held:
    "This external chat is currently open in another CLI tool. Close it before importing.",
  native_session_not_found:
    "The requested external chat file could not be found on disk.",
  native_session_already_bound:
    "This external chat is already linked to an existing Pamu chat.",
  native_session_import_failed:
    "Failed to import the external chat. Inspect the file and retry.",
  provider_switch_active_turn_blocked:
    "Wait for active replies or compactions to finish before switching agents.",
  provider_switch_target_unavailable:
    "The target agent does not exist, is disabled, or is currently unavailable.",
  provider_switch_failed:
    "Switching agents failed; the previous external chat link remains unchanged.",
  context_handoff_not_found:
    "The requested cross-agent context handoff record was not found.",
  session_operation_not_ready:
    "This external chat operation is not currently available.",
  marketplace_registry_unavailable:
    "Could not reach the official agent catalog; falling back to the cached catalog or built-in agents.",
  marketplace_registry_invalid:
    "The official agent catalog data failed validation; the last valid offline cache has been kept.",
  marketplace_agent_not_found:
    "The requested agent was not found in Settings → Agent Marketplace.",
  acp_auth_method_unsupported:
    "This ACP agent does not support the selected authentication method.",
  external_mcp_limit_reached:
    "The maximum limit of 64 external MCP servers has been reached. Remove an unused server and try again.",
  external_mcp_not_found:
    "The specified external MCP server could not be found.",
  external_mcp_invalid_config:
    "The external MCP or extension configuration is invalid. Check the command, URL, and header format.",
  external_mcp_disabled:
    "This external MCP server is currently disabled. Enable it before testing the connection.",
  external_mcp_probe_failed:
    "External MCP connection test failed. Open diagnostics to inspect the failure stage and error output.",
  external_mcp_probe_timeout:
    "External MCP connection test timed out. Check the server command or network reachability and retry.",
  local_mcp_config_write_failed:
    "Could not safely update the external client config file. Check its syntax and write permissions, then try again.",
  followup_queue_full:
    "This chat's follow-up queue is full (up to 64 items). Send or remove items before adding more.",
  followup_not_found:
    "The specified queued follow-up could not be found; it may have already been sent or removed.",
  invalid_followup_payload:
    "The queued message is invalid or exceeds the size limit. Shorten it and try again.",
  workspace_extension_not_ready:
    "This workspace extension or external MCP action is not currently available.",
  skill_not_found: "That skill was not found in .agents/skills.",
  skill_package_invalid:
    "The selected folder or archive is not a valid skill package (a valid SKILL.md is required).",
  skill_archive_too_large: "Skill archive exceeds the 32 MB size limit.",
  skill_unpacked_too_large: "Skill contents exceed the 64 MB size limit.",
  skill_too_many_files: "Skill package exceeds the 500-file limit.",
  skill_depth_exceeded: "Skill folder nesting exceeds the 8-level depth limit.",
  skill_unsafe_path:
    "Skill package contains an unsafe path, traversal segment, or external symlink and was rejected.",
  skill_trash_failed:
    "Could not move the skill to the system Trash. Close any apps using those files and retry.",
  skill_registry_unavailable:
    "Could not reach the skills directory or its response was invalid (15 s / 2 MB limit). Check your network or proxy and retry.",
  skill_remote_source_invalid:
    "Invalid repository, branch, or subpath. Enter owner/repo or a public GitHub or GitLab HTTPS URL.",
  skill_remote_target_blocked:
    "The target address or redirect was blocked by security policy (trusted public HTTPS hosts only, max 3 hops).",
  skill_remote_download_failed:
    "Could not download the skill archive. Check that the repository is public, the branch exists, and your network is available.",
} satisfies Record<CommandFailureCode, string>;

export const errorsEn = {
  errors: {
    title: "Action could not be completed",
    notificationsRegion: "Notifications",
    dismiss: "Dismiss",
    exportThreadFailed:
      "Could not export this chat. Check write permissions and try again.",
    sendTurnFailed:
      "Could not send the message. Your draft has been kept so you can retry.",
    respondInteractionFailed:
      "Could not submit your response. Please try again.",
    interruptTurnFailed: "Could not stop the active reply.",
    cancelSubagentFailed: "Could not stop the subagent. Please try again.",
    loadSettingsFailed: "Could not read settings; using defaults for now.",
    saveSettingsFailed:
      "Could not save settings; check permissions on your data directory.",
    testProviderConnectionFailed:
      "Connection test request failed; check your credential vault and try again.",
    loadDraftFailed:
      "Could not load the saved draft for this chat from the local database.",
    saveDraftFailed: "Could not save your draft to the local database.",
    openLogDirFailed: "Could not open the local log directory.",
    revealPathFailed:
      "Could not reveal the target path in your system file manager.",
    gitWatchFailed:
      "Could not start the Git status file watcher; use manual refresh in the Changes pane.",
    windowControlFailed: "Could not complete the window action.",
    refreshExtensionsFailed:
      "Could not refresh workspace rules, skills, or external MCP status. Please retry.",
    importSkillFailed:
      "Could not import the skill. Check the selected folder or .zip archive and retry.",
    syncSkillFailed:
      "Could not sync this skill. Check folder permissions and retry.",
    uninstallSkillFailed:
      "Could not uninstall this skill. Close any apps using its files and retry.",
    searchRemoteSkillsFailed:
      "Could not search the online skills directory. Check your connection and retry.",
    installRemoteSkillFailed:
      "Could not install the skill from the remote repository. Check the URL or network and retry.",
    pickExecutableFailed: "Could not open the system file picker.",
    pickWorkspaceFailed: "Could not open the system folder picker.",
    registerWorkspaceFailed: "Could not add the selected workspace folder.",
    relocateWorkspaceFailed:
      "Could not relocate this workspace; check that the target folder exists.",
    removeWorkspaceFailed: "Could not remove this workspace.",
    reorderWorkspacesFailed: "Could not save workspace order.",
    createThreadFailed:
      "Could not create a chat; check the workspace and agent settings.",
    forkThreadFailed:
      "Could not fork this chat. Check workspace and agent status and try again.",
    renameThreadFailed: "Could not rename this chat. Please try again.",
    pinThreadFailed: "Could not update pin state. Please try again.",
    updateThreadTagsFailed: "Could not update chat tags. Please try again.",
    archiveThreadFailed:
      "Could not archive this chat. Stop any active reply and try again.",
    restoreThreadFailed: "Could not restore this chat. Please try again.",
    previewDeleteFailed: "Could not inspect deletion impact. Please try again.",
    deleteThreadFailed: "Could not delete this chat. Please try again.",
    openDocsFailed:
      "Could not open the official documentation link in your browser.",
    openExternalUrlFailed: "Could not open the link in your default browser.",
    openExternalEditorFailed:
      "Could not open the external editor. Check that a compatible editor is installed and try again.",
    streamSyncStalled: "Live updates fell behind newer events. Please retry.",
    withErrorId: "{{message}}\nPamu Error ID: {{errorId}}",
    expandDetail: "Show details",
    collapseDetail: "Hide details",
    copyDetail: "Copy",
    copiedDetail: "Copied",
    settingsRecoveredPartial:
      "Some invalid settings were repaired automatically; the original file was backed up.",
    settingsRecoveredQuarantined:
      "The settings file was corrupted, backed up, and reset to defaults.",
    backend: {
      cliVersionTimeout:
        "CLI version check timed out. Check that the tool runs properly.",
      cliVersionFailedStatus: "CLI version check failed ({{status}}).",
      cliVersionFailedDetail: "CLI version check failed: {{detail}}",
      cliLaunchFailed: "Could not launch the CLI tool: {{detail}}",
      cliMissingNode: "Could not find Node.js on PATH. Install Node.js first.",
      cliMissingStream: "Could not read output from the CLI tool.",
      cliSubprocessLimit:
        "Too many background tools are running at once. Try again shortly.",
      elicitationYes: "Yes",
      elicitationNo: "No",
    },
    codes: enErrorCodes,
  },
} as const;
