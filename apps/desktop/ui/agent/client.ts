/**
 * Agent Runtime command entry bound directly to the generated `tauri-specta` IPC bindings.
 * Covers providers, threads, turns, attachments, checkpoints, and session operations while
 * re-exporting workspace/Git/PR/worktree/terminal commands from `workspaceClient.ts`.
 */
import {
  type ArchivedThreadsPage,
  type ArchivedThreadsQuery,
  type HistoryPageDirection,
  commands as ipcCommands,
  SCHEDULED_TASKS_CHANGED_EVENT,
  type StreamMessage,
  type ThreadExecutionSettingsPatch,
  type ThreadHistoryPage,
} from "@pamu/contracts";
import {
  createChannel,
  listenEvent,
  randomUUID,
  unwrapCommand,
  unwrapVoidCommand,
} from "./bridge";
import { bindCommand, type ThreadSubscriptionHandle } from "./transport";

export * from "./workspaceClient";
export type { ThreadSubscriptionHandle };

// Providers
export const listProviders = bindCommand("listProviders", () =>
  unwrapCommand(() => ipcCommands.agentProviders()),
);

export const probeProviderInstance = bindCommand(
  "probeProviderInstance",
  (instanceId, options) =>
    unwrapCommand(() =>
      ipcCommands.agentProbeInstance(
        instanceId,
        options?.refreshQuota ?? false,
      ),
    ),
);

export const listProviderCatalog = bindCommand(
  "listProviderCatalog",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentListProviderCatalog(
        params.instanceId,
        params.workspacePath ?? null,
        params.forceRefresh ?? false,
      ),
    ),
);

// Threads
export const listThreads = bindCommand("listThreads", () =>
  unwrapCommand(() => ipcCommands.agentThreads()),
);

export const listSideChats = bindCommand("listSideChats", (parentThreadId) =>
  unwrapCommand(() => ipcCommands.agentListSideChats(parentThreadId)),
);

export const searchThreads = bindCommand("searchThreads", (query) =>
  unwrapCommand(() => ipcCommands.agentSearchThreads(query)),
);

export const createThread = bindCommand("createThread", (input) =>
  unwrapCommand(() => ipcCommands.agentCreateThread(input)),
);

export const getThreadDraft = bindCommand("getThreadDraft", (threadId) =>
  unwrapCommand(() => ipcCommands.agentGetThreadDraft(threadId)),
);

export const upsertThreadDraft = bindCommand("upsertThreadDraft", (input) =>
  unwrapCommand(() => ipcCommands.agentUpsertThreadDraft(input)),
);

export const deleteThreadDraft = bindCommand("deleteThreadDraft", (threadId) =>
  unwrapCommand(() => ipcCommands.agentDeleteThreadDraft(threadId)),
);

// Persistent per-thread follow-up queues
export const enqueueThreadFollowup = bindCommand(
  "enqueueThreadFollowup",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentEnqueueThreadFollowup(params.threadId, params.input),
    ),
);

export const updateThreadFollowup = bindCommand(
  "updateThreadFollowup",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentUpdateThreadFollowup(
        params.threadId,
        params.itemId,
        params.input,
      ),
    ),
);

export const removeThreadFollowup = bindCommand(
  "removeThreadFollowup",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentRemoveThreadFollowup(params.threadId, params.itemId),
    ),
);

export const reorderThreadFollowup = bindCommand(
  "reorderThreadFollowup",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentReorderThreadFollowup(
        params.threadId,
        params.itemId,
        params.direction,
      ),
    ),
);

export const promoteThreadFollowup = bindCommand(
  "promoteThreadFollowup",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentPromoteThreadFollowup(params.threadId, params.itemId),
    ),
);

export const resumeThreadFollowups = bindCommand(
  "resumeThreadFollowups",
  (threadId) =>
    unwrapCommand(() => ipcCommands.agentResumeThreadFollowups(threadId)),
);

export const setThreadFollowupEditing = bindCommand(
  "setThreadFollowupEditing",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentSetThreadFollowupEditing(
        params.threadId,
        params.editing,
      ),
    ),
);

export const renameThread = bindCommand("renameThread", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentRenameThread(params.threadId, params.title),
  ),
);

export const setThreadPinned = bindCommand("setThreadPinned", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentSetThreadPinned(params.threadId, params.pinned),
  ),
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
    return unwrapCommand(() =>
      ipcCommands.agentSetThreadExecutionSettings(params.threadId, patch),
    );
  },
);

export const setThreadTags = bindCommand("setThreadTags", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentSetThreadTags(params.threadId, params.tags),
  ),
);

export const batchUpdateThreadTags = bindCommand(
  "batchUpdateThreadTags",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentBatchUpdateThreadTags(
        params.threadIds,
        params.addTags,
        params.removeTags,
      ),
    ),
);

export const archiveThread = bindCommand("archiveThread", (threadId) =>
  unwrapCommand(() => ipcCommands.agentArchiveThread(threadId)),
);

export const batchArchiveThreads = bindCommand(
  "batchArchiveThreads",
  (threadIds) =>
    unwrapCommand(() => ipcCommands.agentBatchArchiveThreads(threadIds)),
);

export const restoreThread = bindCommand("restoreThread", (threadId) =>
  unwrapCommand(() => ipcCommands.agentRestoreThread(threadId)),
);

const invokeListArchivedThreads = bindCommand("listArchivedThreads", (query) =>
  unwrapCommand(() => ipcCommands.agentArchivedThreads(query)),
);

const invokeListArchivedThreadIds = bindCommand(
  "listArchivedThreadIds",
  (query) => unwrapCommand(() => ipcCommands.agentArchivedThreadIds(query)),
);

// Normalizes optional archived-thread filter, sort, and pagination defaults.
function normalizeArchivedThreadsQuery(
  query?: Partial<ArchivedThreadsQuery>,
): ArchivedThreadsQuery {
  return {
    workspaceId: query?.workspaceId ?? null,
    unassignedExecutionRoot: query?.unassignedExecutionRoot ?? null,
    query: query?.query ?? null,
    sort: query?.sort ?? "updatedAt",
    limit: query?.limit ?? null,
    offset: query?.offset ?? null,
  };
}

// Lists a bounded page of archived threads with normalized optional workspace, keyword, sort, and pagination defaults.
export function listArchivedThreads(
  query?: Partial<ArchivedThreadsQuery>,
): Promise<ArchivedThreadsPage> {
  return invokeListArchivedThreads(normalizeArchivedThreadsQuery(query));
}

// Lists all archived thread IDs matching the given filter for on-demand batch delete and group restore.
export function listArchivedThreadIds(
  query?: Partial<ArchivedThreadsQuery>,
): Promise<string[]> {
  return invokeListArchivedThreadIds(normalizeArchivedThreadsQuery(query));
}

export const previewBatchThreadDelete = bindCommand(
  "previewBatchThreadDelete",
  (threadIds) =>
    unwrapCommand(() => ipcCommands.agentPreviewBatchThreadDelete(threadIds)),
);

export const deleteArchivedThreads = bindCommand(
  "deleteArchivedThreads",
  (threadIds) =>
    unwrapCommand(() => ipcCommands.agentDeleteArchivedThreads(threadIds)),
);

export const deleteThreads = bindCommand("deleteThreads", (threadIds) =>
  unwrapCommand(() => ipcCommands.agentDeleteThreads(threadIds)),
);

export const previewThreadDelete = bindCommand(
  "previewThreadDelete",
  (threadId) =>
    unwrapCommand(() => ipcCommands.agentPreviewThreadDelete(threadId)),
);

export const deleteThread = bindCommand("deleteThread", (threadId, options) =>
  unwrapCommand(() => ipcCommands.agentDeleteThread(threadId, options ?? null)),
);

export const exportThread = bindCommand("exportThread", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentExportThread(params.threadId, params.format),
  ),
);

// Attachments
export const stageAttachment = bindCommand("stageAttachment", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentStageAttachment(
      params.scopeKey,
      params.stagingId ?? null,
      params.input,
    ),
  ),
);

export const cancelStagedAttachment = bindCommand(
  "cancelStagedAttachment",
  (attachmentId) =>
    unwrapVoidCommand(() =>
      ipcCommands.agentCancelStagedAttachment(attachmentId),
    ),
);

export const getAttachmentPreview = bindCommand(
  "getAttachmentPreview",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentGetAttachmentPreview(
        params.threadId,
        params.attachmentId,
      ),
    ),
);

// Turns & live streaming
export const sendTurn = bindCommand("sendTurn", (params) =>
  unwrapVoidCommand(() =>
    ipcCommands.agentSend(params.threadId, params.turnId, params.input),
  ),
);

export const respondInteraction = bindCommand("respondInteraction", (params) =>
  unwrapVoidCommand(() =>
    ipcCommands.agentRespond(
      params.threadId,
      params.requestId,
      params.reply,
      params.generationId ?? null,
      params.actionId ?? null,
    ),
  ),
);

export const interruptTurn = bindCommand("interruptTurn", (params) =>
  unwrapVoidCommand(() =>
    ipcCommands.agentInterrupt(params.threadId, params.turnId),
  ),
);

export const steerTurn = bindCommand("steerTurn", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentSteerTurn(params.threadId, params.input),
  ),
);

export const regenerateTurn = bindCommand("regenerateTurn", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentRegenerateTurn(params.threadId, params.input),
  ),
);

export const cancelSubagent = bindCommand("cancelSubagent", (params) =>
  unwrapVoidCommand(() =>
    ipcCommands.agentCancelSubagent(params.threadId, params.nativeSubagentId),
  ),
);

export const fetchThreadSnapshot = bindCommand(
  "fetchThreadSnapshot",
  (threadId) => unwrapCommand(() => ipcCommands.agentSnapshot(threadId)),
);

const invokeGetThreadHistoryPage = bindCommand(
  "getThreadHistoryPage",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentGetThreadHistoryPage(
        params.threadId,
        params.cursor,
        params.direction,
      ),
    ),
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
    unwrapCommand(() =>
      ipcCommands.agentGetThreadHistoryAroundTurn(
        params.threadId,
        params.turnId,
      ),
    ),
);

export const getThreadTrace = bindCommand("getThreadTrace", (threadId) =>
  unwrapCommand(() => ipcCommands.agentGetThreadTrace(threadId)),
);

export const getTurnItemDetail = bindCommand("getTurnItemDetail", (params) =>
  unwrapCommand(() =>
    ipcCommands.agentGetTurnItemDetail(
      params.threadId,
      params.turnId,
      params.itemId,
    ),
  ),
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
    try {
      await unwrapVoidCommand(() =>
        ipcCommands.agentSubscribe(threadId, subscriptionId, channel),
      );
    } catch (error) {
      closed = true;
      throw error;
    }
    return {
      subscriptionId,
      async unsubscribe() {
        if (closed) return;
        closed = true;
        await unwrapVoidCommand(() =>
          ipcCommands.agentUnsubscribe(subscriptionId),
        ).catch(() => {});
      },
    };
  },
);

// Checkpoints
export const getCheckpointDiff = bindCommand("getCheckpointDiff", (request) =>
  unwrapCommand(() => ipcCommands.agentGetCheckpointDiff(request)),
);

export const previewCheckpointRestore = bindCommand(
  "previewCheckpointRestore",
  (request) =>
    unwrapCommand(() => ipcCommands.agentPreviewCheckpointRestore(request)),
);

export const restoreCheckpoint = bindCommand("restoreCheckpoint", (request) =>
  unwrapCommand(() => ipcCommands.agentRestoreCheckpoint(request)),
);

// Session operations
export const compactThread = bindCommand("compactThread", (request) =>
  unwrapCommand(() => ipcCommands.agentCompactThread(request)),
);

export const cancelThreadCompaction = bindCommand(
  "cancelThreadCompaction",
  (threadId) =>
    unwrapVoidCommand(() => ipcCommands.agentCancelThreadCompaction(threadId)),
);

export const forkThread = bindCommand("forkThread", (request) =>
  unwrapCommand(() => ipcCommands.agentForkThread(request)),
);

export const rewindThread = bindCommand("rewindThread", (request) =>
  unwrapCommand(() => ipcCommands.agentRewindThread(request)),
);

export const listNativeSessions = bindCommand("listNativeSessions", (request) =>
  unwrapCommand(() => ipcCommands.agentListNativeSessions(request)),
);

export const importNativeSessions = bindCommand(
  "importNativeSessions",
  (request) =>
    unwrapCommand(() => ipcCommands.agentImportNativeSessions(request)),
);

export const getThreadContextHandoff = bindCommand(
  "getThreadContextHandoff",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentGetThreadContextHandoff(
        params.threadId,
        params.handoffId,
      ),
    ),
);

export const previewProviderSwitch = bindCommand(
  "previewProviderSwitch",
  (request) =>
    unwrapCommand(() => ipcCommands.agentPreviewProviderSwitch(request)),
);

export const commitProviderSwitch = bindCommand(
  "commitProviderSwitch",
  (request) =>
    unwrapCommand(() => ipcCommands.agentCommitProviderSwitch(request)),
);

// Scheduled tasks
export const listScheduledTasks = bindCommand(
  "listScheduledTasks",
  (workspaceId) =>
    unwrapCommand(() => ipcCommands.agentListScheduledTasks(workspaceId)),
);

export const createScheduledTask = bindCommand("createScheduledTask", (input) =>
  unwrapCommand(() => ipcCommands.agentCreateScheduledTask(input)),
);

export const updateScheduledTask = bindCommand("updateScheduledTask", (input) =>
  unwrapCommand(() => ipcCommands.agentUpdateScheduledTask(input)),
);

export const setScheduledTaskEnabled = bindCommand(
  "setScheduledTaskEnabled",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.agentSetScheduledTaskEnabled(params.taskId, params.enabled),
    ),
);

export const deleteScheduledTask = bindCommand(
  "deleteScheduledTask",
  (taskId) => unwrapCommand(() => ipcCommands.agentDeleteScheduledTask(taskId)),
);

export const runScheduledTaskNow = bindCommand(
  "runScheduledTaskNow",
  (taskId) => unwrapCommand(() => ipcCommands.agentRunScheduledTaskNow(taskId)),
);

export const listScheduledTaskRuns = bindCommand(
  "listScheduledTaskRuns",
  (taskId) =>
    unwrapCommand(() => ipcCommands.agentListScheduledTaskRuns(taskId)),
);

export const onScheduledTasksChanged = bindCommand(
  "onScheduledTasksChanged",
  (onEvent) => listenEvent(SCHEDULED_TASKS_CHANGED_EVENT, onEvent),
);
