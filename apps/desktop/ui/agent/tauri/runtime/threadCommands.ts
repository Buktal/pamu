/**
 * Thread command shard of the Tauri desktop adapter Runtime side.
 * Maps thread CRUD, pinning, permission and execution settings, archive, deletion previews, export,
 * and history storage quota onto their `agent_*` Rust IPC commands and host event through the
 * injectable `TauriBridge`.
 */
import {
  type BatchDeleteThreadsResult,
  type BatchThreadDeletePreview,
  type DeleteThreadResult,
  STORAGE_QUOTA_EVENT,
  type StorageQuotaStatus,
  type Thread,
  type ThreadDeletePreview,
  type ThreadExecutionSettingsPatch,
  type ThreadExportResult,
  type ThreadSearchResponse,
} from "@pamu/contracts";
import { isStorageQuotaStatus } from "../../eventGuards";
import type { AgentTransport } from "../../transport";
import {
  createBridgeInvoker,
  listenGuarded,
  type TauriBridge,
} from "../bridge";

/** Thread CRUD, settings, archive, deletion, export, and storage quota commands of the Runtime seam. */
export type ThreadCommands = Pick<
  AgentTransport,
  | "listThreads"
  | "searchThreads"
  | "createThread"
  | "renameThread"
  | "setThreadPinned"
  | "setThreadPermissionMode"
  | "setThreadExecutionSettings"
  | "archiveThread"
  | "restoreThread"
  | "listArchivedThreads"
  | "previewBatchThreadDelete"
  | "deleteArchivedThreads"
  | "previewThreadDelete"
  | "deleteThread"
  | "exportThread"
  | "getStorageQuota"
  | "subscribeStorageQuota"
>;

// Creates the thread command shard bound to `bridge`.
export function createThreadCommands(bridge: TauriBridge): ThreadCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Lists all active (non-archived) persisted threads ordered pinned-first, then by recency.
    listThreads: () => invoke<Thread[]>("agent_threads"),
    // Searches active (non-archived) threads across titles, prompts, and assistant responses via FTS5 or bounded short-scan.
    searchThreads: (query) =>
      invoke<ThreadSearchResponse>("agent_search_threads", { query }),
    // Creates a new thread bound to a canonical workspace and provider connection settings.
    createThread: (input) => invoke<Thread>("agent_create_thread", { input }),
    // Renames a thread with a validated manual title (<= 120 chars) and locks it against automatic overwrites.
    renameThread: (params) =>
      invoke<Thread>("agent_rename_thread", {
        threadId: params.threadId,
        title: params.title,
      }),
    // Pins or unpins a non-archived thread in its workspace list.
    setThreadPinned: (params) =>
      invoke<Thread>("agent_set_thread_pinned", {
        threadId: params.threadId,
        pinned: params.pinned,
      }),
    // Updates a single thread's persisted permission mode without affecting other threads or provider defaults.
    setThreadPermissionMode: (params) =>
      invoke<Thread>("agent_set_thread_permission_mode", {
        threadId: params.threadId,
        permissionMode: params.permissionMode,
      }),
    // Updates a single thread's persisted execution settings (permission mode, model, and/or reasoning effort).
    setThreadExecutionSettings: (params) => {
      // Omit undefined patch fields so Rust `deserialize_double_option` distinguishes omitted vs explicit null.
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
      return invoke<Thread>("agent_set_thread_execution_settings", {
        threadId: params.threadId,
        patch,
      });
    },
    // Archives an idle thread (auto-unpinning it) while rejecting threads with active turns or pending interactions.
    archiveThread: (threadId) =>
      invoke<Thread>("agent_archive_thread", { threadId }),
    // Restores an archived thread back to its workspace's active thread list.
    restoreThread: (threadId) =>
      invoke<Thread>("agent_restore_thread", { threadId }),
    // Lists archived threads filtered by workspace, keyword, and sort order.
    listArchivedThreads: (query) =>
      invoke<Thread[]>("agent_archived_threads", { query }),
    // Summarizes aggregated turn counts and native session bindings before batch deletion.
    previewBatchThreadDelete: (threadIds) =>
      invoke<BatchThreadDeletePreview>("agent_preview_batch_thread_delete", {
        threadIds,
      }),
    // Permanently deletes a batch of archived threads and reclaims freed SQLite pages.
    deleteArchivedThreads: (threadIds) =>
      invoke<BatchDeleteThreadsResult>("agent_delete_archived_threads", {
        threadIds,
      }),
    // Summarizes local turn count, live activity, and native session binding before thread deletion.
    previewThreadDelete: (threadId) =>
      invoke<ThreadDeletePreview>("agent_preview_thread_delete", {
        threadId,
      }),
    // Safely stops any active turn, hard-deletes local records, reclaims SQLite pages, and optionally removes an exclusive worktree.
    deleteThread: (threadId, options) =>
      invoke<DeleteThreadResult>(
        "agent_delete_thread",
        options ? { threadId, options } : { threadId },
      ),
    // Exports one thread's complete history to Markdown or JSON via the native Save dialog.
    exportThread: (params) =>
      invoke<ThreadExportResult>("agent_export_thread", {
        threadId: params.threadId,
        format: params.format,
      }),
    // Queries current local SQLite history storage consumption and read-only quota gate state.
    getStorageQuota: () => invoke<StorageQuotaStatus>("agent_storage_quota"),
    // Subscribes to live storage quota transitions pushed from the desktop runtime host.
    subscribeStorageQuota: (onStatus) =>
      listenGuarded(
        bridge,
        STORAGE_QUOTA_EVENT,
        isStorageQuotaStatus,
        onStatus,
      ),
  };
}
