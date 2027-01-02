/**
 * In-memory desktop bridge coverage for core Agent Runtime, Workspace, Provider,
 * External MCP, and Shell command wrappers, including structured `CommandFailure` decoding.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  BatchThreadDeletePreview,
  CommandFailureCode,
  CompactThreadResult,
  ImportNativeMcpServerRequest,
  InteractionReply,
  ProviderDescription,
  ProviderStatus,
  ReconciledTurn,
  Thread,
  ThreadContextHandoffRecord,
  ThreadDeletePreview,
  ThreadExportResult,
  ThreadPullRequestLink,
  Workspace,
  WorkspaceFilePreview,
  WorkspaceFileSearchResponse,
  WorkspaceGrepResponse,
  WorktreeStartRefsResult,
} from "@pamu/contracts";
import {
  installFakeTauriBridge,
  resetTauriBridge,
} from "#test/support/fakeTauriBridge";
import { resetTestTransports } from "#test/support/transportHarness";
import {
  cancelSubagent,
  cancelTextGeneration,
  cancelThreadCompaction,
  compactThread,
  createWorkspaceDirectory,
  createWorkspaceFile,
  deleteWorkspaceEntryPermanently,
  exportThread,
  forkThread,
  generateCommitMessage,
  generatePullRequestDraft,
  getAttachmentPreview,
  getThreadContextHandoff,
  grepWorkspaceFiles,
  listProviders,
  listThreadPullRequests,
  listWorktreeStartRefs,
  previewBatchThreadDelete,
  previewThreadDelete,
  probeProviderInstance,
  readWorkspaceFilePreview,
  regenerateTurn,
  relocateWorkspace,
  renameThread,
  renameWorkspaceEntry,
  respondInteraction,
  rewindThread,
  searchWorkspaceFiles,
  setThreadPinned,
  setWorkspaceAutoRunWorktreeSetup,
  steerTurn,
  trashWorkspaceEntry,
  updateWorkspaceDefaults,
  watchWorkspaceGit,
  writeWorkspaceFile,
} from "@/agent/client";
import { CommandFailure } from "@/agent/errors";
import { importNativeMcpServer } from "@/agent/extensions";
import {
  ackDraftsFlushed,
  ackExitPrompt,
  cancelAppExit,
  confirmAppExit,
  dismissUncleanExit,
  getStartupRecovery,
  openLocalLogDir,
  openProviderDocs,
  pickProviderExecutable,
  requestAppExit,
  resetCredentialsVault,
  revealWorkspacePath,
  setDefaultProviderInstance,
} from "@/agent/shell";

afterEach(() => {
  resetTauriBridge();
  resetTestTransports();
});

// Builds a structured host rejection envelope matching Rust `HostCommandError` wire serialization.
function hostRejection(
  code: CommandFailureCode,
  errorId: string,
  detail: string | null,
) {
  return { code, errorId, detail };
}

// Asserts that `action` rejects with a decoded `CommandFailure` carrying `expectedCode` and `errorId`.
async function expectCommandFailure(
  action: () => Promise<unknown>,
  expectedCode: CommandFailureCode,
  expectedErrorId: string,
): Promise<CommandFailure> {
  let caught: unknown = null;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CommandFailure);
  const failure = caught as CommandFailure;
  expect(failure.code).toBe(expectedCode);
  expect(failure.errorId).toBe(expectedErrorId);
  return failure;
}

describe("In-memory desktop bridge command wrappers", () => {
  test("covers interaction replies, subagent cancel, and thread session operations", async () => {
    const handoff: ThreadContextHandoffRecord = {
      id: "handoff-1",
      threadId: "t-1",
      turnId: "turn-3",
      fromInstanceId: "claude",
      fromProviderId: "claude",
      fromModelId: "claude-sonnet-4-6",
      toInstanceId: "codex",
      toProviderId: "codex",
      toModelId: "o3",
      strategy: "full_summary",
      status: "delivered",
      carriedTurnCount: 3,
      omittedTurnCount: 0,
      carriedText: "Context summary",
      createdAt: 1_700_000_000_000,
      completedAt: 1_700_000_001_000,
    };
    const compactResult: CompactThreadResult = {
      threadId: "t-1",
      turnId: "turn-4",
      status: "running",
      queued: false,
    };

    const fake = installFakeTauriBridge({
      handlers: {
        agent_respond: () => undefined,
        agent_cancel_subagent: () => undefined,
        agent_compact_thread: () => compactResult,
        agent_cancel_thread_compaction: () => undefined,
        agent_fork_thread: () => ({
          thread: { id: "t-fork" } as Thread,
          mode: "native",
          inheritedTurnCount: 2,
          fallbackReason: null,
        }),
        agent_rewind_thread: () => ({
          thread: { id: "t-rewind" } as Thread,
          sourceThreadId: "t-1",
          targetTurnId: "turn-2",
          sourceTurnId: "turn-1",
          sourceTurnOrdinal: 1,
          createdWorktree: false,
          worktreeBootstrap: null,
          restoreResult: null,
          stagedAttachments: [],
          skippedAttachmentCount: 0,
        }),
        agent_get_thread_context_handoff: () => handoff,
      },
    });

    const approvalReply: InteractionReply = {
      type: "choose",
      optionId: "allow_once",
    };
    const questionReply: InteractionReply = {
      type: "answer",
      answers: {
        choice: { type: "choices", optionIds: ["opt-a"] },
      },
    };

    await respondInteraction({
      threadId: "t-1",
      requestId: "req-1",
      reply: approvalReply,
      generationId: "gen-1",
      actionId: "act-1",
    });
    await respondInteraction({
      threadId: "t-1",
      requestId: "req-2",
      reply: questionReply,
    });
    await cancelSubagent({ threadId: "t-1", nativeSubagentId: "sub-9" });

    const compacted = await compactThread({
      threadId: "t-1",
      customInstructions: "Focus on API contracts",
      trigger: "manual",
    });
    expect(compacted.status).toBe("running");

    await cancelThreadCompaction("t-1");

    const forked = await forkThread({
      sourceThreadId: "t-1",
      upToTurnId: "turn-2",
      target: "current_root",
      title: "Branch A",
    });
    expect(forked.thread.id).toBe("t-fork");

    const rewound = await rewindThread({
      sourceThreadId: "t-1",
      targetTurnId: "turn-2",
      mode: "conversation_only",
      target: "current_root",
      checkpoint: null,
    });
    expect(rewound.thread.id).toBe("t-rewind");

    const loadedHandoff = await getThreadContextHandoff({
      threadId: "t-1",
      handoffId: "handoff-1",
    });
    expect(loadedHandoff).toEqual(handoff);

    expect(fake.invokes).toEqual([
      {
        command: "agent_respond",
        args: {
          threadId: "t-1",
          requestId: "req-1",
          reply: approvalReply,
          generationId: "gen-1",
          actionId: "act-1",
        },
      },
      {
        command: "agent_respond",
        args: {
          threadId: "t-1",
          requestId: "req-2",
          reply: questionReply,
          generationId: null,
          actionId: null,
        },
      },
      {
        command: "agent_cancel_subagent",
        args: { threadId: "t-1", nativeSubagentId: "sub-9" },
      },
      {
        command: "agent_compact_thread",
        args: {
          request: {
            threadId: "t-1",
            customInstructions: "Focus on API contracts",
            trigger: "manual",
          },
        },
      },
      {
        command: "agent_cancel_thread_compaction",
        args: { threadId: "t-1" },
      },
      {
        command: "agent_fork_thread",
        args: {
          request: {
            sourceThreadId: "t-1",
            upToTurnId: "turn-2",
            target: "current_root",
            title: "Branch A",
          },
        },
      },
      {
        command: "agent_rewind_thread",
        args: {
          request: {
            sourceThreadId: "t-1",
            targetTurnId: "turn-2",
            mode: "conversation_only",
            target: "current_root",
            checkpoint: null,
          },
        },
      },
      {
        command: "agent_get_thread_context_handoff",
        args: { threadId: "t-1", handoffId: "handoff-1" },
      },
    ]);
  });

  test("covers thread metadata, delete previews, thread export, and attachment previews", async () => {
    const deletePreview: ThreadDeletePreview = {
      threadId: "t-1",
      threadTitle: "Session 1",
      provider: "claude",
      localTurnCount: 3,
      hasActiveTurn: false,
      pendingInteractionCount: 0,
      hasNativeSession: true,
      isArchived: false,
      exclusiveWorktree: null,
    };
    const batchPreview: BatchThreadDeletePreview = {
      threadCount: 2,
      totalLocalTurnCount: 6,
      nativeSessionCount: 1,
      activeTurnCount: 0,
      pendingInteractionCount: 0,
    };
    const exported: ThreadExportResult = {
      saved: true,
      filePath: "D:/Exports/thread.md",
      format: "markdown",
      turnCount: 3,
      bytesWritten: 1024,
    };

    const fake = installFakeTauriBridge({
      handlers: {
        agent_rename_thread: () => ({ id: "t-1", title: "Renamed" }) as Thread,
        agent_set_thread_pinned: () =>
          ({ id: "t-1", pinnedAt: 1_700_000_000_000 }) as unknown as Thread,
        agent_preview_thread_delete: () => deletePreview,
        agent_preview_batch_thread_delete: () => batchPreview,
        agent_export_thread: () => exported,
        agent_get_attachment_preview: () =>
          "data:image/png;base64,iVBORw0KGgo=",
      },
    });

    expect(
      (await renameThread({ threadId: "t-1", title: "Renamed" })).title,
    ).toBe("Renamed");
    expect(
      (await setThreadPinned({ threadId: "t-1", pinned: true })).pinnedAt,
    ).toBe(1_700_000_000_000);
    expect(await previewThreadDelete("t-1")).toEqual(deletePreview);
    expect(await previewBatchThreadDelete(["t-1", "t-2"])).toEqual(
      batchPreview,
    );
    expect(await exportThread({ threadId: "t-1", format: "markdown" })).toEqual(
      exported,
    );
    expect(
      await getAttachmentPreview({ threadId: null, attachmentId: "att-1" }),
    ).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(
      await getAttachmentPreview({ threadId: "t-1", attachmentId: "att-2" }),
    ).toBe("data:image/png;base64,iVBORw0KGgo=");

    expect(fake.invokes).toEqual([
      {
        command: "agent_rename_thread",
        args: { threadId: "t-1", title: "Renamed" },
      },
      {
        command: "agent_set_thread_pinned",
        args: { threadId: "t-1", pinned: true },
      },
      { command: "agent_preview_thread_delete", args: { threadId: "t-1" } },
      {
        command: "agent_preview_batch_thread_delete",
        args: { threadIds: ["t-1", "t-2"] },
      },
      {
        command: "agent_export_thread",
        args: { threadId: "t-1", format: "markdown" },
      },
      {
        command: "agent_get_attachment_preview",
        args: { threadId: null, attachmentId: "att-1" },
      },
      {
        command: "agent_get_attachment_preview",
        args: { threadId: "t-1", attachmentId: "att-2" },
      },
    ]);
  });

  test("covers workspace relocation, defaults, file search/grep/preview, worktree refs, and PR links", async () => {
    const ws = { id: "ws-1", name: "pamu", path: "D:/Repo" } as Workspace;
    const searchResp: WorkspaceFileSearchResponse = {
      query: "bridge",
      entries: [],
      truncated: false,
      rescanned: false,
    };
    const grepResp: WorkspaceGrepResponse = {
      query: "invokeCommand",
      matches: [],
      truncated: false,
      filesScanned: 5,
    };
    const previewResp: WorkspaceFilePreview = {
      kind: "text",
      relativePath: "src/index.ts",
      content: "export const x = 1;",
      byteLength: 19,
      lineCount: 1,
      truncated: false,
      limitBytes: 8_388_608,
      extension: "ts",
      contentSha256: "sha256-initial",
      modifiedUnixMs: 1_700_000_000_000,
      editable: true,
    };
    const writtenPreviewResp: WorkspaceFilePreview = {
      ...previewResp,
      content: "export const x = 2;",
      contentSha256: "sha256-updated",
      modifiedUnixMs: 1_700_000_001_000,
    };
    const startRefs: WorktreeStartRefsResult = {
      workspaceId: "ws-1",
      isGitRepo: true,
      head: { oid: "abc1234567890", shortOid: "abc1234", branch: "main" },
      localBranches: ["main"],
      remoteBranches: ["origin/main"],
    };
    const prLinks: ThreadPullRequestLink[] = [
      {
        threadId: "t-1",
        host: "github.com",
        repositoryKey: "github.com/Buktal/pamu",
        prNumber: 17,
        url: "https://github.com/Buktal/pamu/pull/17",
        title: "Add regression tests",
        state: "open",
        headBranch: "feat/tests",
        baseBranch: "main",
        reviewDecision: "none",
        checksState: "passing",
        mergeability: "mergeable",
        source: "created",
        linkedAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    ];

    const fake = installFakeTauriBridge({
      handlers: {
        agent_relocate_workspace: () => ws,
        agent_update_workspace_defaults: () => ws,
        agent_set_workspace_auto_run_worktree_setup: () => ws,
        agent_search_workspace_files: () => searchResp,
        agent_grep_workspace_files: () => grepResp,
        agent_read_workspace_file_preview: () => previewResp,
        agent_write_workspace_file: () => writtenPreviewResp,
        agent_create_workspace_file: () => ({
          relativePath: "src/new.ts",
          parentDir: "src",
          kind: "file",
        }),
        agent_create_workspace_directory: () => ({
          relativePath: "src/components",
          parentDir: "src",
          kind: "directory",
        }),
        agent_rename_workspace_entry: () => ({
          relativePath: "src/renamed.ts",
          parentDir: "src",
          kind: "file",
        }),
        agent_trash_workspace_entry: () => ({
          relativePath: "src/renamed.ts",
          parentDir: "src",
          kind: "file",
        }),
        agent_delete_workspace_entry_permanently: () => ({
          relativePath: "src/renamed.ts",
          parentDir: "src",
          kind: "file",
        }),
        agent_git_watch_workspace: () => undefined,
        agent_list_worktree_start_refs: () => startRefs,
        agent_pr_list_thread_links: () => prLinks,
      },
    });

    expect(await relocateWorkspace("ws-1", "D:/MovedRepo")).toEqual(ws);
    expect(
      await updateWorkspaceDefaults({
        workspaceId: "ws-1",
        defaultInstanceId: "codex",
        defaultModelId: null,
        defaultPermissionMode: "auto_edit",
      }),
    ).toEqual(ws);
    expect(
      await setWorkspaceAutoRunWorktreeSetup({
        workspaceId: "ws-1",
        autoRunWorktreeSetup: true,
      }),
    ).toEqual(ws);
    expect(
      await searchWorkspaceFiles({ workspaceId: "ws-1", query: "bridge" }),
    ).toEqual(searchResp);
    expect(
      await searchWorkspaceFiles({
        workspaceId: "ws-1",
        query: "bridge",
        forceRescan: true,
        limit: 20,
        worktreePath: "D:/WT/b1",
      }),
    ).toEqual(searchResp);
    expect(
      await grepWorkspaceFiles({
        workspaceId: "ws-1",
        request: {
          query: "invokeCommand",
          caseSensitive: false,
          regex: false,
          maxResults: 50,
        },
      }),
    ).toEqual(grepResp);
    expect(
      await readWorkspaceFilePreview({
        workspaceId: "ws-1",
        relativePath: "src/index.ts",
      }),
    ).toEqual(previewResp);
    expect(
      await writeWorkspaceFile({
        workspaceId: "ws-1",
        request: {
          relativePath: "src/index.ts",
          content: "export const x = 2;",
          expectedSha256: "sha256-initial",
          forceOverwrite: false,
        },
      }),
    ).toEqual(writtenPreviewResp);
    expect(
      await createWorkspaceFile({
        workspaceId: "ws-1",
        relativePath: "src/new.ts",
      }),
    ).toEqual({
      relativePath: "src/new.ts",
      parentDir: "src",
      kind: "file",
    });
    expect(
      await createWorkspaceDirectory({
        workspaceId: "ws-1",
        relativePath: "src/components",
      }),
    ).toEqual({
      relativePath: "src/components",
      parentDir: "src",
      kind: "directory",
    });
    expect(
      await renameWorkspaceEntry({
        workspaceId: "ws-1",
        fromRelativePath: "src/new.ts",
        toRelativePath: "src/renamed.ts",
      }),
    ).toEqual({
      relativePath: "src/renamed.ts",
      parentDir: "src",
      kind: "file",
    });
    expect(
      await trashWorkspaceEntry({
        workspaceId: "ws-1",
        relativePath: "src/renamed.ts",
      }),
    ).toEqual({
      relativePath: "src/renamed.ts",
      parentDir: "src",
      kind: "file",
    });
    expect(
      await deleteWorkspaceEntryPermanently({
        workspaceId: "ws-1",
        relativePath: "src/renamed.ts",
      }),
    ).toEqual({
      relativePath: "src/renamed.ts",
      parentDir: "src",
      kind: "file",
    });
    await watchWorkspaceGit("ws-1");
    await watchWorkspaceGit("ws-1", "D:/WT/b1");
    expect(await listWorktreeStartRefs("ws-1")).toEqual(startRefs);
    expect(await listThreadPullRequests("t-1")).toEqual(prLinks);

    expect(fake.invokes).toEqual([
      {
        command: "agent_relocate_workspace",
        args: { workspaceId: "ws-1", path: "D:/MovedRepo" },
      },
      {
        command: "agent_update_workspace_defaults",
        args: {
          workspaceId: "ws-1",
          defaultInstanceId: "codex",
          defaultModelId: null,
          defaultPermissionMode: "auto_edit",
        },
      },
      {
        command: "agent_set_workspace_auto_run_worktree_setup",
        args: {
          workspaceId: "ws-1",
          autoRunWorktreeSetup: true,
        },
      },
      {
        command: "agent_search_workspace_files",
        args: {
          workspaceId: "ws-1",
          query: "bridge",
          forceRescan: false,
          limit: null,
          worktreePath: null,
        },
      },
      {
        command: "agent_search_workspace_files",
        args: {
          workspaceId: "ws-1",
          query: "bridge",
          forceRescan: true,
          limit: 20,
          worktreePath: "D:/WT/b1",
        },
      },
      {
        command: "agent_grep_workspace_files",
        args: {
          workspaceId: "ws-1",
          request: {
            query: "invokeCommand",
            caseSensitive: false,
            regex: false,
            maxResults: 50,
          },
          worktreePath: null,
        },
      },
      {
        command: "agent_read_workspace_file_preview",
        args: {
          workspaceId: "ws-1",
          relativePath: "src/index.ts",
          worktreePath: null,
        },
      },
      {
        command: "agent_write_workspace_file",
        args: {
          workspaceId: "ws-1",
          request: {
            relativePath: "src/index.ts",
            content: "export const x = 2;",
            expectedSha256: "sha256-initial",
            forceOverwrite: false,
          },
          worktreePath: null,
        },
      },
      {
        command: "agent_create_workspace_file",
        args: {
          workspaceId: "ws-1",
          relativePath: "src/new.ts",
          worktreePath: null,
        },
      },
      {
        command: "agent_create_workspace_directory",
        args: {
          workspaceId: "ws-1",
          relativePath: "src/components",
          worktreePath: null,
        },
      },
      {
        command: "agent_rename_workspace_entry",
        args: {
          workspaceId: "ws-1",
          fromRelativePath: "src/new.ts",
          toRelativePath: "src/renamed.ts",
          worktreePath: null,
        },
      },
      {
        command: "agent_trash_workspace_entry",
        args: {
          workspaceId: "ws-1",
          relativePath: "src/renamed.ts",
          worktreePath: null,
        },
      },
      {
        command: "agent_delete_workspace_entry_permanently",
        args: {
          workspaceId: "ws-1",
          relativePath: "src/renamed.ts",
          worktreePath: null,
        },
      },
      {
        command: "agent_git_watch_workspace",
        args: { workspaceId: "ws-1", worktreePath: null },
      },
      {
        command: "agent_git_watch_workspace",
        args: { workspaceId: "ws-1", worktreePath: "D:/WT/b1" },
      },
      {
        command: "agent_list_worktree_start_refs",
        args: { workspaceId: "ws-1" },
      },
      { command: "agent_pr_list_thread_links", args: { threadId: "t-1" } },
    ]);
  });

  test("covers provider queries, native MCP import, exit barrier, startup recovery, and shell path actions", async () => {
    const providers: ProviderDescription[] = [];
    const status: ProviderStatus = {
      status: "available",
      version: "1.0.0",
      executablePath: "/usr/bin/agy",
      auth: { status: "unknown", detail: null },
      capabilities: null,
    };
    const reconciled: ReconciledTurn[] = [
      {
        threadId: "t-1",
        turnId: "turn-9",
        previousStatus: "running",
        hasNativeSession: true,
      },
    ];
    const mcpImportReq: ImportNativeMcpServerRequest = {
      provider: "claude",
      sourceName: "docs",
      targetName: "docs-imported",
      enabled: true,
      conflictStrategy: "fail_on_conflict",
      envFills: [],
      headerFills: [],
    };

    const fake = installFakeTauriBridge({
      handlers: {
        agent_providers: () => providers,
        agent_probe_instance: () => status,
        shell_set_default_provider_instance: () => ({
          defaultProviderInstanceId: "codex",
        }),
        shell_import_native_mcp_server: () => ({
          server: { id: "docs-2", name: "docs-imported" },
          redactedFieldsRemaining: 0,
        }),
        shell_request_exit: () => undefined,
        shell_cancel_exit: () => undefined,
        shell_confirm_exit: () => undefined,
        shell_ack_exit_prompt: () => undefined,
        shell_ack_drafts_flushed: () => undefined,
        shell_startup_recovery: () => ({
          reconciledTurns: reconciled,
          uncleanExit: null,
          settingsRecovery: null,
          vaultError: null,
        }),
        shell_open_log_dir: () => undefined,
        shell_open_provider_docs: () => undefined,
        shell_pick_provider_executable: () => "C:/Tools/agy.exe",
        shell_reveal_workspace_path: () => undefined,
        shell_reset_credentials_vault: () => ({
          removedVaultFile: true,
          clearedSecretRefs: 2,
        }),
      },
    });

    expect(await listProviders()).toEqual(providers);
    expect(await probeProviderInstance("antigravity")).toEqual(status);
    expect(
      await probeProviderInstance("antigravity", { refreshQuota: true }),
    ).toEqual(status);
    expect(
      (await setDefaultProviderInstance("codex")).defaultProviderInstanceId,
    ).toBe("codex");
    await setDefaultProviderInstance(null);
    expect((await importNativeMcpServer(mcpImportReq)).server.id).toBe(
      "docs-2",
    );
    await requestAppExit();
    await cancelAppExit(1);
    await confirmAppExit(1);
    await ackExitPrompt(1);
    await ackDraftsFlushed();
    expect(await getStartupRecovery()).toEqual({
      reconciledTurns: reconciled,
      uncleanExit: null,
      settingsRecovery: null,
      vaultError: null,
    });
    await dismissUncleanExit();
    await openLocalLogDir();
    await openProviderDocs("antigravity");
    expect(await pickProviderExecutable()).toBe("C:/Tools/agy.exe");
    await revealWorkspacePath({
      workspaceId: "ws-1",
      relativePath: "README.md",
    });
    await revealWorkspacePath({
      workspaceId: "ws-1",
      relativePath: "README.md",
      worktreePath: "D:/WT/b1",
    });
    expect(await resetCredentialsVault()).toEqual({
      removedVaultFile: true,
      clearedSecretRefs: 2,
    });

    expect(fake.invokes).toEqual([
      { command: "agent_providers", args: undefined },
      {
        command: "agent_probe_instance",
        args: { instanceId: "antigravity", refreshQuota: false },
      },
      {
        command: "agent_probe_instance",
        args: { instanceId: "antigravity", refreshQuota: true },
      },
      {
        command: "shell_set_default_provider_instance",
        args: { instanceId: "codex" },
      },
      {
        command: "shell_set_default_provider_instance",
        args: { instanceId: null },
      },
      {
        command: "shell_import_native_mcp_server",
        args: { request: mcpImportReq },
      },
      { command: "shell_request_exit", args: undefined },
      { command: "shell_cancel_exit", args: { promptId: 1 } },
      { command: "shell_confirm_exit", args: { promptId: 1 } },
      { command: "shell_ack_exit_prompt", args: { promptId: 1 } },
      { command: "shell_ack_drafts_flushed", args: undefined },
      { command: "shell_startup_recovery", args: undefined },
      { command: "shell_dismiss_unclean_exit", args: undefined },
      { command: "shell_open_log_dir", args: undefined },
      {
        command: "shell_open_provider_docs",
        args: { providerId: "antigravity" },
      },
      { command: "shell_pick_provider_executable", args: undefined },
      {
        command: "shell_reveal_workspace_path",
        args: {
          workspaceId: "ws-1",
          relativePath: "README.md",
          worktreePath: null,
        },
      },
      {
        command: "shell_reveal_workspace_path",
        args: {
          workspaceId: "ws-1",
          relativePath: "README.md",
          worktreePath: "D:/WT/b1",
        },
      },
      { command: "shell_reset_credentials_vault", args: undefined },
    ]);
  });

  test("decodes structured CommandFailureCode branches across core command domains", async () => {
    installFakeTauriBridge({
      handlers: {
        agent_respond: () => {
          throw hostRejection("request_closed", "err-resp", "closed");
        },
        agent_compact_thread: () => {
          throw hostRejection("compaction_in_progress", "err-cmp", "busy");
        },
        agent_fork_thread: () => {
          throw hostRejection("fork_active_turn_blocked", "err-fork", "active");
        },
        agent_read_workspace_file_preview: () => {
          throw hostRejection("invalid_workspace_path", "err-path", "escape");
        },
        agent_relocate_workspace: () => {
          throw hostRejection("workspace_not_found", "err-ws", "missing");
        },
        agent_list_worktree_start_refs: () => {
          throw hostRejection("git_not_repository", "err-git", "no git");
        },
        shell_open_provider_docs: () => {
          throw hostRejection("invalid_external_url", "err-url", "bad docs");
        },
        shell_import_native_mcp_server: () => {
          throw hostRejection(
            "credential_vault_unreadable",
            "err-vault",
            "vault unreadable",
          );
        },
        shell_reset_credentials_vault: () => {
          throw hostRejection("data_action_in_progress", "err-reset", "locked");
        },
        shell_set_default_provider_instance: () => {
          throw hostRejection(
            "provider_instance_not_found",
            "err-inst",
            "missing",
          );
        },
      },
    });

    await expectCommandFailure(
      () =>
        respondInteraction({
          threadId: "t-1",
          requestId: "r-1",
          reply: { type: "dismiss" },
        }),
      "request_closed",
      "err-resp",
    );
    await expectCommandFailure(
      () => compactThread({ threadId: "t-1", trigger: "manual" }),
      "compaction_in_progress",
      "err-cmp",
    );
    await expectCommandFailure(
      () => forkThread({ sourceThreadId: "t-1", target: "current_root" }),
      "fork_active_turn_blocked",
      "err-fork",
    );
    await expectCommandFailure(
      () =>
        readWorkspaceFilePreview({
          workspaceId: "ws-1",
          relativePath: "../secret",
        }),
      "invalid_workspace_path",
      "err-path",
    );
    await expectCommandFailure(
      () => relocateWorkspace("ws-missing", "D:/New"),
      "workspace_not_found",
      "err-ws",
    );
    await expectCommandFailure(
      () => listWorktreeStartRefs("ws-1"),
      "git_not_repository",
      "err-git",
    );
    await expectCommandFailure(
      () => openProviderDocs("unknown"),
      "invalid_external_url",
      "err-url",
    );
    await expectCommandFailure(
      () =>
        importNativeMcpServer({
          provider: "claude",
          sourceName: "docs",
          enabled: true,
          conflictStrategy: "fail_on_conflict",
          envFills: [],
          headerFills: [],
        }),
      "credential_vault_unreadable",
      "err-vault",
    );
    await expectCommandFailure(
      () => resetCredentialsVault(),
      "data_action_in_progress",
      "err-reset",
    );
    await expectCommandFailure(
      () => setDefaultProviderInstance("missing-id"),
      "provider_instance_not_found",
      "err-inst",
    );
  });

  test("covers mid-turn steer, turn regeneration, and stateless Git/PR text generation commands", async () => {
    const fake = installFakeTauriBridge({
      handlers: {
        agent_steer_turn: () => ({ steerId: "st-1", turnId: "turn-9" }),
        agent_regenerate_turn: () => ({
          turn: { id: "turn-10" },
          skippedAttachmentCount: 1,
        }),
        agent_git_generate_commit_message: () => ({
          message: "feat: add steer and regen",
        }),
        agent_pr_generate_draft: () => ({
          title: "feat: daily workflow improvements",
          body: "## Summary\n- Add steer and regen",
        }),
        agent_cancel_text_generation: () => undefined,
      },
    });

    const steerRes = await steerTurn({
      threadId: "t-1",
      input: {
        prompt: "Focus on tests",
        attachments: [],
        references: [],
      },
    });
    expect(steerRes).toEqual({ steerId: "st-1", turnId: "turn-9" });

    const regenRes = await regenerateTurn({
      threadId: "t-1",
      input: {
        sourceTurnId: "turn-9",
        permissionMode: "auto_edit",
        modelId: "o3",
        reasoningEffort: "medium",
      },
    });
    expect(regenRes.turn.id).toBe("turn-10");
    expect(regenRes.skippedAttachmentCount).toBe(1);

    const commitRes = await generateCommitMessage({
      requestId: "req-commit-1",
      workspaceId: "ws-1",
      worktreePath: null,
      includeUnstaged: true,
      amend: false,
      instanceId: "claude",
      modelId: null,
      reasoningEffort: null,
    });
    expect(commitRes.message).toBe("feat: add steer and regen");

    const prRes = await generatePullRequestDraft({
      requestId: "req-pr-1",
      workspaceId: "ws-1",
      worktreePath: null,
      baseBranch: "main",
      targetRemote: "origin",
      instanceId: "claude",
      modelId: null,
      reasoningEffort: null,
      locale: "en-US",
    });
    expect(prRes.title).toBe("feat: daily workflow improvements");

    await cancelTextGeneration("req-pr-1");

    expect(fake.invokes).toEqual([
      {
        command: "agent_steer_turn",
        args: {
          threadId: "t-1",
          input: {
            prompt: "Focus on tests",
            attachments: [],
            references: [],
          },
        },
      },
      {
        command: "agent_regenerate_turn",
        args: {
          threadId: "t-1",
          input: {
            sourceTurnId: "turn-9",
            permissionMode: "auto_edit",
            modelId: "o3",
            reasoningEffort: "medium",
          },
        },
      },
      {
        command: "agent_git_generate_commit_message",
        args: {
          request: {
            requestId: "req-commit-1",
            workspaceId: "ws-1",
            worktreePath: null,
            includeUnstaged: true,
            amend: false,
            instanceId: "claude",
            modelId: null,
            reasoningEffort: null,
          },
        },
      },
      {
        command: "agent_pr_generate_draft",
        args: {
          request: {
            requestId: "req-pr-1",
            workspaceId: "ws-1",
            worktreePath: null,
            baseBranch: "main",
            targetRemote: "origin",
            instanceId: "claude",
            modelId: null,
            reasoningEffort: null,
            locale: "en-US",
          },
        },
      },
      {
        command: "agent_cancel_text_generation",
        args: { requestId: "req-pr-1" },
      },
    ]);
  });
});
