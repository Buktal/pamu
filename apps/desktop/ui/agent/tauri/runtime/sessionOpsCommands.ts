/**
 * Native session operations command shard of the Tauri desktop adapter Runtime side.
 * Maps context compaction, thread fork, native session discovery/import, and cross-provider
 * context handoff/switch onto their `agent_*` Rust IPC commands through `TauriBridge`.
 */
import type {
  CommitProviderSwitchResult,
  CompactThreadResult,
  ForkThreadResult,
  ImportNativeSessionsResult,
  ListNativeSessionsResult,
  ProviderSwitchPreview,
  ThreadContextHandoffRecord,
} from "@pamu/contracts";
import type { AgentTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** Native session operations commands and queries of the Runtime seam. */
export type SessionOpsCommands = Pick<
  AgentTransport,
  | "compactThread"
  | "cancelThreadCompaction"
  | "forkThread"
  | "listNativeSessions"
  | "importNativeSessions"
  | "listThreadContextHandoffs"
  | "getThreadContextHandoff"
  | "previewProviderSwitch"
  | "commitProviderSwitch"
>;

// Creates the native session operations command shard bound to `bridge`.
export function createSessionOpsCommands(
  bridge: TauriBridge,
): SessionOpsCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Triggers manual or queued context compaction on a thread.
    compactThread: (request) =>
      invoke<CompactThreadResult>("agent_compact_thread", { request }),
    // Cancels an active or queued context compaction on a thread.
    cancelThreadCompaction: async (threadId) => {
      await invoke("agent_cancel_thread_compaction", { threadId });
    },
    // Forks a thread at its latest stable point or at a specific historical turn.
    forkThread: (request) =>
      invoke<ForkThreadResult>("agent_fork_thread", { request }),
    // Lists external native sessions discoverable for a provider instance.
    listNativeSessions: (request) =>
      invoke<ListNativeSessionsResult>("agent_list_native_sessions", {
        request,
      }),
    // Batch-imports selected external native sessions into Pamu threads.
    importNativeSessions: (request) =>
      invoke<ImportNativeSessionsResult>("agent_import_native_sessions", {
        request,
      }),
    // Lists all persisted cross-provider context handoff audit records for a thread.
    listThreadContextHandoffs: (threadId) =>
      invoke<ThreadContextHandoffRecord[]>(
        "agent_list_thread_context_handoffs",
        { threadId },
      ),
    // Loads one persisted context handoff record including its verbatim carried text.
    getThreadContextHandoff: (params) =>
      invoke<ThreadContextHandoffRecord>("agent_get_thread_context_handoff", {
        threadId: params.threadId,
        handoffId: params.handoffId,
      }),
    // Previews routing and context handoff impact before switching a thread's provider instance.
    previewProviderSwitch: (request) =>
      invoke<ProviderSwitchPreview>("agent_preview_provider_switch", {
        request,
      }),
    // Atomically commits a pending provider instance switch on a thread.
    commitProviderSwitch: (request) =>
      invoke<CommitProviderSwitchResult>("agent_commit_provider_switch", {
        request,
      }),
  };
}
