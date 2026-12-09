/**
 * Workspace file command shard of the Tauri desktop adapter Runtime side.
 * Maps the workspace registry, workspace file search, directory browsing, read-only preview, CAS
 * write, and directory watch onto their `agent_*` Rust IPC commands and host event through the
 * injectable `TauriBridge`.
 */
import {
  WORKSPACE_DIRS_CHANGED_EVENT,
  type Workspace,
  type WorkspaceDirectoryListing,
  type WorkspaceFilePreview,
  type WorkspaceFileSearchResponse,
  type WorkspaceFileWriteResult,
  type WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { isWorkspaceDirectoriesChangedEvent } from "../../eventGuards";
import type { AgentTransport } from "../../transport";
import {
  createBridgeInvoker,
  listenGuarded,
  type TauriBridge,
} from "../bridge";

/** Workspace registry, file search, directory, preview, write, and watch commands of the Runtime seam. */
export type WorkspaceFileCommands = Pick<
  AgentTransport,
  | "listWorkspaces"
  | "registerWorkspace"
  | "relocateWorkspace"
  | "removeWorkspace"
  | "searchWorkspaceFiles"
  | "validateWorkspaceReferences"
  | "listWorkspaceDirectory"
  | "readWorkspaceFilePreview"
  | "writeWorkspaceFile"
  | "watchWorkspaceDirectories"
  | "onWorkspaceDirectoriesChanged"
>;

// Creates the workspace file command shard bound to `bridge`.
export function createWorkspaceFileCommands(
  bridge: TauriBridge,
): WorkspaceFileCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Lists all registered local workspaces enriched with live availability and Git metadata.
    listWorkspaces: () => invoke<Workspace[]>("agent_workspaces"),
    // Canonicalizes and registers a local workspace directory without duplicating physical aliases.
    registerWorkspace: (path) =>
      invoke<Workspace>("agent_register_workspace", { path }),
    // Relocates a moved workspace directory and updates its bound threads to the new canonical path.
    relocateWorkspace: (workspaceId, path) =>
      invoke<Workspace>("agent_relocate_workspace", {
        workspaceId,
        path,
      }),
    // Removes an empty workspace from the recent list when no threads (active or archived) are bound to it.
    removeWorkspace: async (workspaceId) => {
      await invoke("agent_remove_workspace", { workspaceId });
    },
    // Searches files and directories inside a validated execution root for `@` reference completion.
    searchWorkspaceFiles: (params) =>
      invoke<WorkspaceFileSearchResponse>("agent_search_workspace_files", {
        workspaceId: params.workspaceId,
        query: params.query,
        forceRescan: params.forceRescan ?? false,
        limit: params.limit ?? null,
        worktreePath: params.worktreePath ?? null,
      }),
    // Batch-validates structured workspace references inside a validated execution root before turn submission.
    validateWorkspaceReferences: (params) =>
      invoke<WorkspaceReferenceValidation[]>(
        "agent_validate_workspace_references",
        {
          workspaceId: params.workspaceId,
          references: params.references,
          worktreePath: params.worktreePath ?? null,
        },
      ),
    // Lists direct children of one directory inside a validated execution root under the unified path boundary.
    listWorkspaceDirectory: (params) =>
      invoke<WorkspaceDirectoryListing>("agent_list_workspace_directory", {
        workspaceId: params.workspaceId,
        relativeDir: params.relativeDir ?? null,
        worktreePath: params.worktreePath ?? null,
      }),
    // Reads an 8 MiB hard-bounded read-only file preview inside a validated execution root.
    readWorkspaceFilePreview: (params) =>
      invoke<WorkspaceFilePreview>("agent_read_workspace_file_preview", {
        workspaceId: params.workspaceId,
        relativePath: params.relativePath,
        worktreePath: params.worktreePath ?? null,
      }),
    // Atomically writes one UTF-8 text file (<= 2 MiB) inside a validated execution root with CAS revision validation.
    writeWorkspaceFile: (request) =>
      invoke<WorkspaceFileWriteResult>("agent_write_workspace_file", {
        request,
      }),
    // Synchronizes non-recursive OS directory watches strictly for currently expanded execution-root directories.
    watchWorkspaceDirectories: async (params) => {
      await invoke("agent_watch_workspace_directories", {
        workspaceId: params.workspaceId,
        relativeDirs: params.relativeDirs,
        worktreePath: params.worktreePath ?? null,
      });
    },
    // Subscribes to debounced change notifications for watched expanded workspace directories.
    onWorkspaceDirectoriesChanged: (onEvent) =>
      listenGuarded(
        bridge,
        WORKSPACE_DIRS_CHANGED_EVENT,
        isWorkspaceDirectoriesChangedEvent,
        onEvent,
      ),
  };
}
