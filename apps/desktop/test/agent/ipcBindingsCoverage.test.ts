/**
 * End-to-end IPC wrapper dispatch tests covering desktop shell, startup, workspace, Git,
 * Pull Request, managed worktree, checkpoint, integrated terminal, and thread/session facades.
 * Every call executes the real `tauri-specta`-generated wrapper in `@pamu/contracts` via
 * `@tauri-apps/api/mocks` (`installFakeTauriBridge`) and asserts exact command names and payloads.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  ANTIGRAVITY_AUTH_EVENT,
  BROWSER_PREVIEW_EVENT,
  DEEP_LINK_RECEIVED_EVENT,
  EXIT_PROMPT_DISMISSED_EVENT,
  EXIT_PROMPT_EVENT,
  EXIT_SETTLING_EVENT,
  GIT_CHANGED_EVENT,
  HOST_WAKE_EVENT,
  MENU_ACTION_EVENT,
  NOTIFICATION_CLICKED_EVENT,
  PROVIDER_AUTH_CHANGED_EVENT,
  RUNTIME_QUOTA_UPDATED_EVENT,
  RUNTIME_THREAD_ACTIVITY_EVENT,
  SCHEDULED_TASKS_CHANGED_EVENT,
  THREADS_AUTO_ARCHIVED_EVENT,
  UPDATER_STATE_EVENT,
  WORKSPACE_DIRS_CHANGED_EVENT,
  WORKSPACE_LAUNCH_REQUESTED_EVENT,
  WORKTREE_CREATION_PROGRESS_EVENT,
} from "@pamu/contracts";
import { installFakeTauriBridge } from "#test/support/fakeTauriBridge";
import { type HostEventName, listenEvent } from "@/agent/bridge";
import {
  archiveThread,
  batchArchiveThreads,
  batchUpdateThreadTags,
  bulkCleanupManagedWorktrees,
  cancelGitPush,
  cancelGitRemoteSync,
  cancelStagedAttachment,
  cancelWorktreeCreation,
  checkoutPullRequestWorktree,
  clearTerminal,
  closeTerminal,
  commitGitChanges,
  commitProviderSwitch,
  createGitBranch,
  createPullRequest,
  createSetupTerminal,
  createTerminal,
  createThread,
  deleteArchivedThreads,
  deleteGitBranch,
  deleteThread,
  deleteThreadDraft,
  deleteThreads,
  discardGitFiles,
  enqueueThreadFollowup,
  fetchGitRemote,
  fetchThreadSnapshot,
  getBranchPullRequestStatus,
  getCheckpointDiff,
  getGitBranchDiffFiles,
  getGitCommitDiff,
  getGitCommitFiles,
  getGitDiff,
  getGitLog,
  getGitStatus,
  getPullRequestCheckLog,
  getThreadDraft,
  getThreadHistoryAroundTurn,
  getThreadTrace,
  getTurnItemDetail,
  importNativeSessions,
  interruptTurn,
  listGitBranches,
  listManagedWorktrees,
  listNativeSessions,
  listProviderCatalog,
  listPullRequestLinkedThreads,
  listPullRequestReviewThreads,
  listSideChats,
  listTerminals,
  listWorkspaceDirectory,
  listWorkspaces,
  listWorktreeCreations,
  mergeBackManagedWorktree,
  preparePullRequest,
  previewCheckpointRestore,
  previewGitPush,
  previewProviderSwitch,
  previewWorkspaceRemove,
  promoteThreadFollowup,
  pruneManagedWorktrees,
  pullGitRemote,
  pushGitBranch,
  rebuildThreadWorktree,
  registerWorkspace,
  removeManagedWorktree,
  removeThreadFollowup,
  removeWorkspace,
  reorderThreadFollowup,
  reorderWorkspaces,
  resizeTerminal,
  restartTerminal,
  restoreCheckpoint,
  restoreThread,
  resumeThreadFollowups,
  searchThreads,
  setThreadExecutionSettings,
  setThreadFollowupEditing,
  setThreadTags,
  stageAttachment,
  stageGitFiles,
  startWorktreeSetup,
  stashPopGitChanges,
  stashPushGitChanges,
  stopTerminal,
  switchGitBranch,
  unstageGitFiles,
  updateThreadFollowup,
  upsertThreadDraft,
  validateWorkspaceReferences,
  waitWorktreeSetup,
  watchWorkspaceDirectories,
  writeTerminal,
} from "@/agent/client";
import {
  ackPendingDeepLink,
  browserPreviewGoBack,
  browserPreviewGoForward,
  cancelBrowserElementPicker,
  checkForUpdates,
  closeBrowserPreview,
  createProviderInstance,
  deleteProviderInstance,
  downloadUpdate,
  exportDatabaseSnapshot,
  exportDiagnosticBundle,
  getCliPathStatus,
  getDesktopSettings,
  getHostInfo,
  getLocalMcpState,
  getLocalStorageInfo,
  getPendingExitSummary,
  getTerminalShellInfo,
  getUpdateState,
  getWorktreesDirectoryInfo,
  installCliPath,
  installUpdateAndRestart,
  navigateBrowserPreview,
  openInExternalEditor,
  openLocalDataDir,
  peekPendingDeepLink,
  pickAttachments,
  pickCaCertificate,
  pickDatabaseSnapshot,
  pickSkillArchive,
  pickTerminalShell,
  pickWorkspaceDirectory,
  popupBrowserMoreMenu,
  prepareBrowserWorkspaceFile,
  previewLocalMcpClientConfig,
  readLocalMcpHttpToken,
  rebindLocalMcpHttpPort,
  regenerateLocalMcpHttpToken,
  reloadBrowserPreview,
  resetLocalData,
  restoreDatabaseSnapshot,
  setShortcutRecording,
  setUnreadBadge,
  setWindowTitle,
  startBrowserElementPicker,
  syncBrowserPreviewBounds,
  takePendingWorkspaceLaunch,
  testProviderConnection,
  uninstallCliPath,
  updateDesktopSettings,
  updateLocalMcpSettings,
  updateProviderInstance,
  writeLocalMcpClientConfig,
} from "@/agent/shell";

let restoreBridge: (() => void) | null = null;

afterEach(() => {
  restoreBridge?.();
  restoreBridge = null;
});

describe("generated IPC bindings dispatch coverage", () => {
  test("shell settings, recovery, picker, provider, and updater wrappers dispatch exact commands", async () => {
    const fake = installFakeTauriBridge();
    restoreBridge = fake.restore;

    await getPendingExitSummary();
    await getLocalStorageInfo();
    await openLocalDataDir();
    await exportDatabaseSnapshot();
    await pickDatabaseSnapshot();
    await restoreDatabaseSnapshot({
      snapshotPath: "/backup/agent.sqlite3",
    });
    await resetLocalData();
    await getDesktopSettings();
    await updateDesktopSettings({ theme: "dark" });
    await setShortcutRecording(true);
    await getTerminalShellInfo();
    await getWorktreesDirectoryInfo();
    await getCliPathStatus();
    await installCliPath();
    await uninstallCliPath();
    await takePendingWorkspaceLaunch();
    await peekPendingDeepLink();
    await ackPendingDeepLink(1);
    await getLocalMcpState();
    await updateLocalMcpSettings({ enabled: true, httpEnabled: false });
    await rebindLocalMcpHttpPort();
    await readLocalMcpHttpToken();
    await regenerateLocalMcpHttpToken();
    await previewLocalMcpClientConfig("antigravity");
    await writeLocalMcpClientConfig("codex");
    await getHostInfo();
    await openInExternalEditor({
      workspaceId: "ws-1",
      relativePath: "src/main.rs",
      line: 42,
      worktreePath: null,
    });
    await openInExternalEditor({
      userExtensionPath: "~/.claude/CLAUDE.md",
      line: 10,
    });
    await pickTerminalShell();
    await pickWorkspaceDirectory();
    await pickSkillArchive();
    await pickCaCertificate();
    await pickAttachments();
    await navigateBrowserPreview({
      tabId: "browser:1",
      url: "http://localhost:5173/",
      bounds: { x: 0, y: 0, width: 400, height: 300, visible: true },
    });
    await syncBrowserPreviewBounds({
      tabId: "browser:1",
      bounds: { x: 0, y: 0, width: 400, height: 300, visible: false },
    });
    await reloadBrowserPreview("browser:1");
    await browserPreviewGoBack("browser:1");
    await browserPreviewGoForward("browser:1");
    await startBrowserElementPicker("browser:1");
    await cancelBrowserElementPicker("browser:1");
    await closeBrowserPreview("browser:1");
    await popupBrowserMoreMenu({
      tabId: "browser:1",
      x: 1080,
      y: 88,
      items: [
        {
          action: "open_external",
          label: "Open in default browser",
          enabled: true,
          separatorBefore: false,
        },
      ],
    });
    await prepareBrowserWorkspaceFile({
      workspaceId: "ws-1",
      relativePath: "index.html",
      worktreePath: null,
    });
    await createProviderInstance({
      providerKind: "claude",
      displayName: "Claude Custom",
      config: {
        providerKind: "claude",
        binaryPath: null,
        homePath: null,
        customModels: [],
      },
    });
    await updateProviderInstance({
      id: "claude",
      displayName: "Claude Updated",
    });
    await deleteProviderInstance("claude-custom");
    await testProviderConnection({
      providerKind: "claude",
      instanceId: "claude",
      authMode: "anthropic_api_key",
      apiKeyEnv: "ANTHROPIC_API_KEY",
      baseUrl: "https://api.anthropic.com",
      credential: { kind: "inline", apiKey: "test-dry-run-key" },
    });
    await exportDiagnosticBundle();
    await getUpdateState();
    await checkForUpdates();
    await downloadUpdate();
    await installUpdateAndRestart({ confirmed: true });
    await setUnreadBadge(3);
    await setUnreadBadge(0);
    await setWindowTitle("Active Thread");
    await setWindowTitle(null);

    const commands = fake.invokes.map((entry) => entry.command);
    expect(commands).toEqual(
      expect.arrayContaining([
        "shell_get_pending_exit_summary",
        "shell_get_storage_info",
        "shell_open_data_dir",
        "shell_export_database_snapshot",
        "shell_pick_database_snapshot",
        "shell_restore_database_snapshot",
        "shell_reset_local_data",
        "shell_get_settings",
        "shell_update_settings",
        "shell_set_shortcut_recording",
        "shell_get_terminal_shell_info",
        "shell_get_worktrees_directory_info",
        "shell_get_cli_path_status",
        "shell_install_cli_path",
        "shell_uninstall_cli_path",
        "shell_take_pending_workspace_launch",
        "shell_peek_pending_deep_link",
        "shell_ack_pending_deep_link",
        "shell_get_local_mcp_state",
        "shell_update_local_mcp_settings",
        "shell_rebind_local_mcp_http_port",
        "shell_read_local_mcp_http_token",
        "shell_regenerate_local_mcp_http_token",
        "shell_preview_local_mcp_client_config",
        "shell_write_local_mcp_client_config",
        "shell_host_info",
        "shell_open_in_external_editor",
        "shell_pick_terminal_shell",
        "shell_pick_workspace_directory",
        "shell_pick_skill_archive",
        "shell_pick_ca_certificate",
        "shell_pick_attachments",
        "shell_browser_navigate",
        "shell_browser_sync_bounds",
        "shell_browser_reload",
        "shell_browser_go_back",
        "shell_browser_go_forward",
        "shell_browser_start_element_picker",
        "shell_browser_cancel_element_picker",
        "shell_browser_close",
        "shell_browser_prepare_workspace_file",
        "shell_create_provider_instance",
        "shell_update_provider_instance",
        "shell_delete_provider_instance",
        "shell_test_provider_connection",
        "shell_export_diagnostic_bundle",
        "shell_get_update_state",
        "shell_check_for_updates",
        "shell_download_update",
        "shell_install_update_and_restart",
        "shell_set_unread_badge",
        "shell_set_window_title",
      ]),
    );
    const openEditorUser = fake.invokes.find(
      (entry) =>
        entry.command === "shell_open_in_external_editor" &&
        (
          (entry.args as Record<string, unknown>)?.request as
            | Record<string, unknown>
            | undefined
        )?.userExtensionPath === "~/.claude/CLAUDE.md",
    );
    expect(openEditorUser?.args).toEqual({
      request: {
        workspaceId: null,
        relativePath: null,
        line: 10,
        column: null,
        worktreePath: null,
        userExtensionPath: "~/.claude/CLAUDE.md",
      },
    });
  });

  test("workspace, Git, and Pull Request facades dispatch exact IPC command names and payloads", async () => {
    const fake = installFakeTauriBridge();
    restoreBridge = fake.restore;

    await listWorkspaces();
    await reorderWorkspaces(["ws-2", "ws-1"]);
    await registerWorkspace("/repo/pamu");
    await previewWorkspaceRemove("ws-1");
    await removeWorkspace("ws-1");
    await validateWorkspaceReferences({
      workspaceId: "ws-1",
      references: [
        { relativePath: "src/main.rs", label: "main.rs", kind: "file" },
      ],
    });
    await listWorkspaceDirectory({
      workspaceId: "ws-1",
      relativeDir: "src",
    });
    await watchWorkspaceDirectories({
      workspaceId: "ws-1",
      relativeDirs: ["src"],
    });
    await getGitStatus("ws-1");
    await getGitBranchDiffFiles("ws-1");
    await getGitDiff({
      workspaceId: "ws-1",
      path: "src/main.rs",
      scope: "unstaged",
    });
    await stageGitFiles({ workspaceId: "ws-1", paths: ["src/main.rs"] });
    await unstageGitFiles({ workspaceId: "ws-1", paths: ["src/main.rs"] });
    await discardGitFiles({ workspaceId: "ws-1", paths: ["src/main.rs"] });
    await stashPushGitChanges({ workspaceId: "ws-1", message: "wip" });
    await stashPopGitChanges({ workspaceId: "ws-1" });
    await fetchGitRemote({ workspaceId: "ws-1" });
    await pullGitRemote({ workspaceId: "ws-1" });
    await cancelGitRemoteSync("sync-1");
    await commitGitChanges({
      workspaceId: "ws-1",
      message: "chore: test commit",
      includeUnstaged: false,
    });
    await listGitBranches("ws-1");
    await switchGitBranch({ workspaceId: "ws-1", branchName: "main" });
    await createGitBranch({
      workspaceId: "ws-1",
      branchName: "feat/ipc",
      startPoint: "main",
    });
    await deleteGitBranch({
      workspaceId: "ws-1",
      branchName: "feat/ipc",
      force: false,
    });
    await getGitLog({ workspaceId: "ws-1", cursor: null, limit: 50 });
    await getGitCommitFiles({
      workspaceId: "ws-1",
      commitOid: "0123456789abcdef0123456789abcdef01234567",
    });
    await getGitCommitDiff({
      workspaceId: "ws-1",
      commitOid: "0123456789abcdef0123456789abcdef01234567",
      path: "src/main.rs",
    });
    await previewGitPush({ workspaceId: "ws-1" });
    await pushGitBranch({
      workspaceId: "ws-1",
      operationId: "op-1",
      expectedBranch: "feat/ipc",
      remoteName: "origin",
      setUpstream: true,
    });
    await cancelGitPush("op-1");
    await getBranchPullRequestStatus({ workspaceId: "ws-1" });
    await preparePullRequest({ workspaceId: "ws-1" });
    await createPullRequest({
      workspaceId: "ws-1",
      title: "Add typed IPC",
      body: "Summary",
      baseBranch: "main",
      draft: false,
    });
    await listPullRequestLinkedThreads({
      workspaceId: "ws-1",
      host: "github.com",
      repositoryKey: "org/repo",
      prNumber: 1,
    });
    await listPullRequestReviewThreads({
      host: "github.com",
      repositoryKey: "org/repo",
      prNumber: 1,
    });
    await getPullRequestCheckLog({
      host: "github.com",
      repositoryKey: "org/repo",
      prNumber: 1,
      checkName: "CI",
      detailsUrl: "https://github.com/org/repo/actions/runs/100/job/200",
    });
    await checkoutPullRequestWorktree({
      workspaceId: "ws-1",
      reference: "#123",
      operationId: "op-pr-1",
    });

    expect(fake.invokes.map((entry) => entry.command)).toEqual([
      "agent_workspaces",
      "agent_reorder_workspaces",
      "agent_register_workspace",
      "agent_preview_workspace_remove",
      "agent_remove_workspace",
      "agent_validate_workspace_references",
      "agent_list_workspace_directory",
      "agent_watch_workspace_directories",
      "agent_git_status",
      "agent_git_branch_diff_files",
      "agent_git_diff",
      "agent_git_stage_files",
      "agent_git_unstage_files",
      "agent_git_discard_files",
      "agent_git_stash_push",
      "agent_git_stash_pop",
      "agent_git_fetch",
      "agent_git_pull",
      "agent_git_cancel_remote_sync",
      "agent_git_commit",
      "agent_git_list_branches",
      "agent_git_switch_branch",
      "agent_git_create_branch",
      "agent_git_delete_branch",
      "agent_git_log",
      "agent_git_commit_files",
      "agent_git_commit_diff",
      "agent_git_preview_push",
      "agent_git_push_branch",
      "agent_git_cancel_push",
      "agent_pr_get_branch_status",
      "agent_pr_prepare_create",
      "agent_pr_create",
      "agent_pr_list_linked_threads",
      "agent_pr_list_review_threads",
      "agent_pr_get_check_log",
      "agent_pr_checkout_worktree",
    ]);
  });

  test("managed worktree, checkpoint, and integrated terminal facades dispatch exact IPC commands", async () => {
    const fake = installFakeTauriBridge();
    restoreBridge = fake.restore;

    await listManagedWorktrees("ws-1", {
      requestSeq: 7,
      onProbeUpdate: () => {},
    });
    const listWorktreesInvoke = fake.invokes.find(
      (entry) => entry.command === "agent_list_managed_worktrees",
    );
    expect(listWorktreesInvoke?.args).toMatchObject({
      workspaceId: "ws-1",
      requestSeq: 7,
    });
    expect(
      (listWorktreesInvoke?.args as Record<string, unknown> | undefined)
        ?.onProbe,
    ).toBeDefined();
    await cancelWorktreeCreation("op-wt-1");
    await listWorktreeCreations("ws-1");
    await removeManagedWorktree({
      workspaceId: "ws-1",
      worktreePath: "/worktrees/a",
    });
    await pruneManagedWorktrees("ws-1");
    await mergeBackManagedWorktree({
      workspaceId: "ws-1",
      worktreePath: "/worktrees/a",
      targetBranch: "main",
      strategy: "fast_forward",
      removeAfterMerge: false,
    });
    await bulkCleanupManagedWorktrees({
      workspaceId: "ws-1",
      deleteMergedBranches: true,
    });
    await rebuildThreadWorktree("th-1");
    await startWorktreeSetup({
      workspaceId: "ws-1",
      worktreePath: "/worktrees/a",
    });
    await waitWorktreeSetup("term-setup-1");

    await getCheckpointDiff({
      threadId: "th-1",
      turnId: "turn-1",
      mode: "turn",
      path: "src/main.rs",
    });
    await previewCheckpointRestore({ threadId: "th-1", turnId: "turn-1" });
    await restoreCheckpoint({
      threadId: "th-1",
      turnId: "turn-1",
      selectedPaths: ["src/main.rs"],
    });

    await createTerminal({ workspaceId: "ws-1" });
    await createSetupTerminal({ provider: "claude", action: "install" });
    await listTerminals("ws-1");
    await writeTerminal({ terminalId: "term-1", data: "ls\n" });
    await resizeTerminal({ terminalId: "term-1", cols: 120, rows: 36 });
    await stopTerminal("term-1");
    await restartTerminal("term-1");
    await clearTerminal("term-1");
    await closeTerminal("term-1");

    expect(fake.invokes.map((entry) => entry.command)).toEqual([
      "agent_list_managed_worktrees",
      "agent_cancel_worktree_creation",
      "agent_list_worktree_creations",
      "agent_remove_managed_worktree",
      "agent_prune_managed_worktrees",
      "agent_merge_back_managed_worktree",
      "agent_bulk_cleanup_managed_worktrees",
      "agent_rebuild_thread_worktree",
      "agent_start_worktree_setup",
      "agent_wait_worktree_setup",
      "agent_get_checkpoint_diff",
      "agent_preview_checkpoint_restore",
      "agent_restore_checkpoint",
      "agent_terminal_create",
      "agent_terminal_create_setup",
      "agent_terminal_list",
      "agent_terminal_write",
      "agent_terminal_resize",
      "agent_terminal_stop",
      "agent_terminal_restart",
      "agent_terminal_clear",
      "agent_terminal_close",
    ]);
  });

  test("thread lifecycle, attachment, native session import, and provider switch facades dispatch exact IPC commands", async () => {
    const fake = installFakeTauriBridge();
    restoreBridge = fake.restore;

    await listProviderCatalog({
      instanceId: "claude",
      workspacePath: "/repo/pamu",
    });
    await searchThreads({ query: "needle" });
    await listSideChats("parent-1");
    await createThread({
      workspace: "/repo/pamu",
      provider: {
        provider: "claude",
        instanceId: "claude",
        executablePath: null,
        serverUrl: null,
        providerConfig: null,
      },
      permissionMode: "ask",
    });
    await setThreadExecutionSettings({
      threadId: "th-1",
      permissionMode: "auto_edit",
    });
    await setThreadTags({ threadId: "th-1", tags: ["bugfix", "release"] });
    await batchUpdateThreadTags({
      threadIds: ["th-1"],
      addTags: ["review"],
      removeTags: ["bugfix"],
    });
    await archiveThread("th-1");
    await batchArchiveThreads(["th-1"]);
    await restoreThread("th-1");
    await deleteArchivedThreads(["th-1"]);
    await deleteThreads(["th-1"]);
    await deleteThread("th-1");
    await getThreadDraft("th-1");
    await upsertThreadDraft({
      threadId: "th-1",
      prompt: "Draft prompt",
    });
    await deleteThreadDraft("th-1");
    await fetchThreadSnapshot("th-1");
    await getThreadHistoryAroundTurn({ threadId: "th-1", turnId: "turn-1" });
    await getThreadTrace("th-1");
    await getTurnItemDetail({
      threadId: "th-1",
      turnId: "turn-1",
      itemId: "item-1",
    });
    await interruptTurn({ threadId: "th-1", turnId: "turn-1" });
    await stageAttachment({
      scopeKey: "th-1",
      input: {
        kind: "localFile",
        path: "/tmp/spec.md",
        source: "picker",
      },
    });
    await cancelStagedAttachment("att-1");
    await listNativeSessions({ instanceId: "claude" });
    await importNativeSessions({
      instanceId: "claude",
      items: [{ nativeSessionId: "sess-1" }],
    });
    await previewProviderSwitch({
      threadId: "th-1",
      targetInstanceId: "codex",
    });
    await commitProviderSwitch({
      threadId: "th-1",
      targetInstanceId: "codex",
    });
    await enqueueThreadFollowup({
      threadId: "th-1",
      input: { prompt: "Follow up" },
    });
    await updateThreadFollowup({
      threadId: "th-1",
      itemId: "fq-1",
      input: { prompt: "Updated follow up" },
    });
    await removeThreadFollowup({ threadId: "th-1", itemId: "fq-1" });
    await reorderThreadFollowup({
      threadId: "th-1",
      itemId: "fq-1",
      direction: "up",
    });
    await promoteThreadFollowup({ threadId: "th-1", itemId: "fq-1" });
    await resumeThreadFollowups("th-1");
    await setThreadFollowupEditing({ threadId: "th-1", editing: true });

    expect(fake.invokes.map((entry) => entry.command)).toEqual([
      "agent_list_provider_catalog",
      "agent_search_threads",
      "agent_list_side_chats",
      "agent_create_thread",
      "agent_set_thread_execution_settings",
      "agent_set_thread_tags",
      "agent_batch_update_thread_tags",
      "agent_archive_thread",
      "agent_batch_archive_threads",
      "agent_restore_thread",
      "agent_delete_archived_threads",
      "agent_delete_threads",
      "agent_delete_thread",
      "agent_get_thread_draft",
      "agent_upsert_thread_draft",
      "agent_delete_thread_draft",
      "agent_snapshot",
      "agent_get_thread_history_around_turn",
      "agent_get_thread_trace",
      "agent_get_turn_item_detail",
      "agent_interrupt",
      "agent_stage_attachment",
      "agent_cancel_staged_attachment",
      "agent_list_native_sessions",
      "agent_import_native_sessions",
      "agent_preview_provider_switch",
      "agent_commit_provider_switch",
      "agent_enqueue_thread_followup",
      "agent_update_thread_followup",
      "agent_remove_thread_followup",
      "agent_reorder_thread_followup",
      "agent_promote_thread_followup",
      "agent_resume_thread_followups",
      "agent_set_thread_followup_editing",
    ]);
  });

  test("all 19 generated tauri-specta host event bindings subscribe, deliver payloads, and unlisten cleanly", async () => {
    const fake = installFakeTauriBridge();
    restoreBridge = fake.restore;

    const allEvents: Array<{ name: HostEventName; payload: unknown }> = [
      {
        name: ANTIGRAVITY_AUTH_EVENT,
        payload: { type: "started", instanceId: "ag-1" },
      },
      {
        name: BROWSER_PREVIEW_EVENT,
        payload: { type: "picker_cancelled", tabId: "browser:1" },
      },
      {
        name: DEEP_LINK_RECEIVED_EVENT,
        payload: {
          seq: 1,
          route: { kind: "thread", threadId: "t-1" },
        },
      },
      {
        name: EXIT_PROMPT_EVENT,
        payload: { promptId: 1, summary: { activeTurns: [] } },
      },
      { name: EXIT_PROMPT_DISMISSED_EVENT, payload: { promptId: 1 } },
      { name: EXIT_SETTLING_EVENT, payload: null },
      {
        name: GIT_CHANGED_EVENT,
        payload: { workspaceId: "ws-1", revision: 1 },
      },
      {
        name: HOST_WAKE_EVENT,
        payload: { wallTimeMs: 1_750_000_600_000, sleepDeltaMs: 600_000 },
      },
      { name: MENU_ACTION_EVENT, payload: "open-settings" },
      {
        name: NOTIFICATION_CLICKED_EVENT,
        payload: { threadId: "t-1", workspaceId: null },
      },
      {
        name: PROVIDER_AUTH_CHANGED_EVENT,
        payload: { instanceId: "codex", providerKind: "codex" },
      },
      {
        name: RUNTIME_QUOTA_UPDATED_EVENT,
        payload: { instanceId: "claude", quotaWindows: [] },
      },
      {
        name: RUNTIME_THREAD_ACTIVITY_EVENT,
        payload: {
          threadId: "t-1",
          workspaceId: null,
          turnId: null,
          status: "completed",
          hasPendingInteraction: false,
          completedAt: 1,
        },
      },
      {
        name: SCHEDULED_TASKS_CHANGED_EVENT,
        payload: { taskId: "task-1" },
      },
      {
        name: THREADS_AUTO_ARCHIVED_EVENT,
        payload: { threadIds: ["t-1"] },
      },
      { name: UPDATER_STATE_EVENT, payload: { status: "idle" } },
      {
        name: WORKSPACE_DIRS_CHANGED_EVENT,
        payload: {
          workspaceId: "ws-1",
          worktreePath: null,
          executionRootKey: "main",
          relativeDirs: ["src"],
        },
      },
      {
        name: WORKSPACE_LAUNCH_REQUESTED_EVENT,
        payload: {
          path: "/repo/pamu",
        },
      },
      {
        name: WORKTREE_CREATION_PROGRESS_EVENT,
        payload: { record: { operationId: "op-1", phase: "creating" } },
      },
    ];

    const received: Array<{ name: HostEventName; payload: unknown }> = [];
    const unlisteners = await Promise.all(
      allEvents.map(({ name }) =>
        listenEvent(name, (payload) => {
          received.push({ name, payload });
        }),
      ),
    );

    for (const { name, payload } of allEvents) {
      expect(fake.listenerCount(name)).toBe(1);
      fake.emit(name, payload);
    }
    expect(received).toEqual(allEvents);

    for (const unlisten of unlisteners) {
      unlisten();
    }
    for (const { name } of allEvents) {
      expect(fake.listenerCount(name)).toBe(0);
    }
  });
});
