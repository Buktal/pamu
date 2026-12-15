/**
 * Agent Runtime command entry bound directly to the typed Tauri IPC bridge.
 * Covers providers, threads, turns, attachments, checkpoints, and session operations while
 * re-exporting workspace/Git/PR/worktree/terminal commands from `workspaceClient.ts`.
 */
import type {
  ArchivedThreadsQuery,
  BatchDeleteThreadsResult,
  BatchThreadDeletePreview,
  CheckpointDiffResult,
  CheckpointRestorePreview,
  CommitProviderSwitchResult,
  CompactThreadResult,
  ComposerDraftRecord,
  DeleteThreadResult,
  ForkThreadResult,
  HistoryPageDirection,
  ImportNativeSessionsResult,
  ListNativeSessionsResult,
  ProviderCatalogSnapshot,
  ProviderDescription,
  ProviderStatus,
  ProviderSwitchPreview,
  RestoreCheckpointResult,
  StagedAttachment,
  StreamMessage,
  Thread,
  ThreadContextHandoffRecord,
  ThreadDeletePreview,
  ThreadExecutionSettingsPatch,
  ThreadExportResult,
  ThreadHistoryPage,
  ThreadSearchResponse,
  ThreadSnapshot,
  TurnItemDetail,
} from "@pamu/contracts";
import { createChannel, invokeCommand, randomUUID } from "./bridge";
import {
  bindCommand,
  type TerminalAttachmentHandle,
  type ThreadSubscriptionHandle,
} from "./transport";

export * from "./workspaceClient";
export type { TerminalAttachmentHandle, ThreadSubscriptionHandle };

// Providers
export const listProviders = bindCommand("listProviders", () =>
  invokeCommand<ProviderDescription[]>("agent_providers"),
);

export const probeProvider = bindCommand("probeProvider", (settings) =>
  invokeCommand<ProviderStatus>("agent_probe", { settings }),
);

export const probeProviderInstance = bindCommand(
  "probeProviderInstance",
  (instanceId) =>
    invokeCommand<ProviderStatus>("agent_probe_instance", { instanceId }),
);

export const listProviderCatalog = bindCommand(
  "listProviderCatalog",
  (params) =>
    invokeCommand<ProviderCatalogSnapshot>("agent_list_provider_catalog", {
      settings: params.settings,
      workspacePath: params.workspacePath,
      forceRefresh: params.forceRefresh ?? false,
    }),
);

export const listInstanceCatalog = bindCommand(
  "listInstanceCatalog",
  (params) =>
    invokeCommand<ProviderCatalogSnapshot>("agent_list_instance_catalog", {
      instanceId: params.instanceId,
      workspacePath: params.workspacePath,
      forceRefresh: params.forceRefresh ?? false,
    }),
);

// Threads
export const listThreads = bindCommand("listThreads", () =>
  invokeCommand<Thread[]>("agent_threads"),
);

export const searchThreads = bindCommand("searchThreads", (query) =>
  invokeCommand<ThreadSearchResponse>("agent_search_threads", { query }),
);

export const createThread = bindCommand("createThread", (input) =>
  invokeCommand<Thread>("agent_create_thread", { input }),
);

export const getComposerDraft = bindCommand("getComposerDraft", (threadId) =>
  invokeCommand<ComposerDraftRecord | null>("agent_get_composer_draft", {
    threadId,
  }),
);

export const upsertComposerDraft = bindCommand("upsertComposerDraft", (input) =>
  invokeCommand<ComposerDraftRecord>("agent_upsert_composer_draft", { input }),
);

export const deleteComposerDraft = bindCommand(
  "deleteComposerDraft",
  (threadId) =>
    invokeCommand<boolean>("agent_delete_composer_draft", { threadId }),
);

export const renameThread = bindCommand("renameThread", (params) =>
  invokeCommand<Thread>("agent_rename_thread", {
    threadId: params.threadId,
    title: params.title,
  }),
);

export const setThreadPinned = bindCommand("setThreadPinned", (params) =>
  invokeCommand<Thread>("agent_set_thread_pinned", {
    threadId: params.threadId,
    pinned: params.pinned,
  }),
);

export const setThreadPermissionMode = bindCommand(
  "setThreadPermissionMode",
  (params) =>
    invokeCommand<Thread>("agent_set_thread_permission_mode", {
      threadId: params.threadId,
      permissionMode: params.permissionMode,
    }),
);

export const setThreadExecutionSettings = bindCommand(
  "setThreadExecutionSettings",
  (params) => {
    // Omit undefined fields so Rust `deserialize_double_option` distinguishes omitted vs explicit null.
    const patch: ThreadExecutionSettingsPatch = {};
    if (params.permissionMode !== undefined) {
      patch.permissionMode = params.permissionMode;
    }
    if (params.modelId !== undefined) {
      patch.modelId = params.modelId;
    }
    if (params.reasoningEffort !== undefined) {
      patch.reasoningEffort = params.reasoningEffort;
    }
    return invokeCommand<Thread>("agent_set_thread_execution_settings", {
      threadId: params.threadId,
      patch,
    });
  },
);

export const archiveThread = bindCommand("archiveThread", (threadId) =>
  invokeCommand<Thread>("agent_archive_thread", { threadId }),
);

export const restoreThread = bindCommand("restoreThread", (threadId) =>
  invokeCommand<Thread>("agent_restore_thread", { threadId }),
);

const invokeListArchivedThreads = bindCommand("listArchivedThreads", (query) =>
  invokeCommand<Thread[]>("agent_archived_threads", { query }),
);

// Lists archived threads with normalized optional workspace, keyword, and sort defaults.
export function listArchivedThreads(
  query?: Partial<ArchivedThreadsQuery>,
): Promise<Thread[]> {
  return invokeListArchivedThreads({
    workspaceId: query?.workspaceId ?? null,
    query: query?.query ?? null,
    sort: query?.sort ?? "updatedAt",
  });
}

export const previewBatchThreadDelete = bindCommand(
  "previewBatchThreadDelete",
  (threadIds) =>
    invokeCommand<BatchThreadDeletePreview>(
      "agent_preview_batch_thread_delete",
      { threadIds },
    ),
);

export const deleteArchivedThreads = bindCommand(
  "deleteArchivedThreads",
  (threadIds) =>
    invokeCommand<BatchDeleteThreadsResult>("agent_delete_archived_threads", {
      threadIds,
    }),
);

export const previewThreadDelete = bindCommand(
  "previewThreadDelete",
  (threadId) =>
    invokeCommand<ThreadDeletePreview>("agent_preview_thread_delete", {
      threadId,
    }),
);

export const deleteThread = bindCommand("deleteThread", (threadId, options) =>
  invokeCommand<DeleteThreadResult>(
    "agent_delete_thread",
    options ? { threadId, options } : { threadId },
  ),
);

export const exportThread = bindCommand("exportThread", (params) =>
  invokeCommand<ThreadExportResult>("agent_export_thread", {
    threadId: params.threadId,
    format: params.format,
  }),
);

// Attachments
export const stageAttachment = bindCommand("stageAttachment", (params) =>
  invokeCommand<StagedAttachment>("agent_stage_attachment", {
    scopeKey: params.scopeKey,
    stagingId: params.stagingId ?? null,
    input: params.input,
  }),
);

export const cancelStagedAttachment = bindCommand(
  "cancelStagedAttachment",
  async (attachmentId) => {
    await invokeCommand("agent_cancel_staged_attachment", { attachmentId });
  },
);

export const getAttachmentPreview = bindCommand(
  "getAttachmentPreview",
  (params) =>
    invokeCommand<string | null>("agent_get_attachment_preview", {
      threadId: params.threadId,
      attachmentId: params.attachmentId,
    }),
);

// Turns & live streaming
export const sendTurn = bindCommand("sendTurn", async (params) => {
  await invokeCommand("agent_send", {
    threadId: params.threadId,
    turnId: params.turnId,
    prompt: params.prompt,
    input: params.input ?? null,
  });
});

export const respondInteraction = bindCommand(
  "respondInteraction",
  async (params) => {
    await invokeCommand("agent_respond", {
      threadId: params.threadId,
      requestId: params.requestId,
      reply: params.reply,
    });
  },
);

export const interruptTurn = bindCommand("interruptTurn", async (params) => {
  await invokeCommand("agent_interrupt", {
    threadId: params.threadId,
    turnId: params.turnId,
  });
});

export const cancelSubagent = bindCommand("cancelSubagent", async (params) => {
  await invokeCommand("agent_cancel_subagent", {
    threadId: params.threadId,
    nativeSubagentId: params.nativeSubagentId,
  });
});

export const fetchThreadSnapshot = bindCommand(
  "fetchThreadSnapshot",
  (threadId) => invokeCommand<ThreadSnapshot>("agent_snapshot", { threadId }),
);

const invokeGetThreadHistoryPage = bindCommand(
  "getThreadHistoryPage",
  (params) =>
    invokeCommand<ThreadHistoryPage>("agent_get_thread_history_page", {
      threadId: params.threadId,
      cursor: params.cursor,
      direction: params.direction,
    }),
);

// Fetches one bounded historical page strictly older (default) or newer than cursor for a thread.
export function getThreadHistoryPage(params: {
  threadId: string;
  cursor: string;
  direction?: HistoryPageDirection;
}): Promise<ThreadHistoryPage> {
  return invokeGetThreadHistoryPage({
    threadId: params.threadId,
    cursor: params.cursor,
    direction: params.direction ?? "older",
  });
}

export const getThreadHistoryAroundTurn = bindCommand(
  "getThreadHistoryAroundTurn",
  (params) =>
    invokeCommand<ThreadHistoryPage>("agent_get_thread_history_around_turn", {
      threadId: params.threadId,
      turnId: params.turnId,
    }),
);

export const getTurnItemDetail = bindCommand("getTurnItemDetail", (params) =>
  invokeCommand<TurnItemDetail>("agent_get_turn_item_detail", {
    threadId: params.threadId,
    turnId: params.turnId,
    itemId: params.itemId,
  }),
);

export const subscribeThread = bindCommand(
  "subscribeThread",
  async (threadId, onMessage) => {
    const subscriptionId = randomUUID();
    let closed = false;
    const channel = createChannel<StreamMessage>();
    channel.onmessage = (message) => {
      if (!closed) {
        onMessage(message);
      }
    };
    await invokeCommand("agent_subscribe", {
      threadId,
      subscriptionId,
      events: channel,
    });
    return {
      subscriptionId,
      async unsubscribe() {
        if (closed) return;
        closed = true;
        await invokeCommand("agent_unsubscribe", { subscriptionId }).catch(
          () => {},
        );
      },
    };
  },
);

// Checkpoints
export const getCheckpointDiff = bindCommand("getCheckpointDiff", (request) =>
  invokeCommand<CheckpointDiffResult>("agent_get_checkpoint_diff", { request }),
);

export const previewCheckpointRestore = bindCommand(
  "previewCheckpointRestore",
  (request) =>
    invokeCommand<CheckpointRestorePreview>(
      "agent_preview_checkpoint_restore",
      {
        request,
      },
    ),
);

export const restoreCheckpoint = bindCommand("restoreCheckpoint", (request) =>
  invokeCommand<RestoreCheckpointResult>("agent_restore_checkpoint", {
    request,
  }),
);

// Session operations
export const compactThread = bindCommand("compactThread", (request) =>
  invokeCommand<CompactThreadResult>("agent_compact_thread", { request }),
);

export const cancelThreadCompaction = bindCommand(
  "cancelThreadCompaction",
  async (threadId) => {
    await invokeCommand("agent_cancel_thread_compaction", { threadId });
  },
);

export const forkThread = bindCommand("forkThread", (request) =>
  invokeCommand<ForkThreadResult>("agent_fork_thread", { request }),
);

export const listNativeSessions = bindCommand("listNativeSessions", (request) =>
  invokeCommand<ListNativeSessionsResult>("agent_list_native_sessions", {
    request,
  }),
);

export const importNativeSessions = bindCommand(
  "importNativeSessions",
  (request) =>
    invokeCommand<ImportNativeSessionsResult>("agent_import_native_sessions", {
      request,
    }),
);

export const listThreadContextHandoffs = bindCommand(
  "listThreadContextHandoffs",
  (threadId) =>
    invokeCommand<ThreadContextHandoffRecord[]>(
      "agent_list_thread_context_handoffs",
      { threadId },
    ),
);

export const getThreadContextHandoff = bindCommand(
  "getThreadContextHandoff",
  (params) =>
    invokeCommand<ThreadContextHandoffRecord>(
      "agent_get_thread_context_handoff",
      {
        threadId: params.threadId,
        handoffId: params.handoffId,
      },
    ),
);

export const previewProviderSwitch = bindCommand(
  "previewProviderSwitch",
  (request) =>
    invokeCommand<ProviderSwitchPreview>("agent_preview_provider_switch", {
      request,
    }),
);

export const commitProviderSwitch = bindCommand(
  "commitProviderSwitch",
  (request) =>
    invokeCommand<CommitProviderSwitchResult>("agent_commit_provider_switch", {
      request,
    }),
);
