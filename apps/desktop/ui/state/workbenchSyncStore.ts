/**
 * Lightweight declarative cross-domain coordination signals in `ui/state/`.
 * Decouples terminal command launches (providers -> terminal) and checkpoint post-mutation
 * workbench refreshes (threads -> workspace) without cross-domain sibling imports or global callbacks.
 */
import type { DesktopUpdatePackagingKind } from "@pamu/contracts";
import { create } from "zustand";
import type { ExecutionRootTarget } from "@/lib/executionRoot";

export type TerminalExecutionRootRef = Pick<
  ExecutionRootTarget,
  "workspaceId" | "worktreePath" | "rootKey" | "workspaceName"
>;

export interface TerminalCommandLaunchRequest {
  seq: number;
  root: TerminalExecutionRootRef;
  title: string;
  command: string;
}

export interface ExecutionRootRemovedSignal {
  seq: number;
  workspaceId: string;
  worktreePath: string | null;
}

export interface CheckpointMutationSignal {
  seq: number;
  executionRoot: string;
  affectedPaths: readonly string[];
  refreshFileTree: boolean;
}

export interface HostUpdateMetadata {
  currentVersion: string | null;
  packagingKind: DesktopUpdatePackagingKind | null;
}

export interface WorkbenchSyncStoreState {
  pendingTerminalCommand: TerminalCommandLaunchRequest | null;
  lastCheckpointMutation: CheckpointMutationSignal | null;
  lastExecutionRootRemoved: ExecutionRootRemovedSignal | null;
  hostUpdateMetadata: HostUpdateMetadata;
  requestRunInTerminal: (params: {
    root: TerminalExecutionRootRef;
    title: string;
    command: string;
  }) => void;
  consumePendingTerminalCommand: (seq: number) => void;
  notifyCheckpointMutation: (params: {
    executionRoot: string;
    affectedPaths: readonly string[];
    refreshFileTree?: boolean;
  }) => void;
  notifyExecutionRootRemoved: (params: {
    workspaceId: string;
    worktreePath?: string | null;
  }) => void;
  setHostUpdateMetadata: (meta: HostUpdateMetadata) => void;
  reset: () => void;
}

const INITIAL_HOST_UPDATE_METADATA: HostUpdateMetadata = {
  currentVersion: null,
  packagingKind: null,
};

export const useWorkbenchSyncStore = create<WorkbenchSyncStoreState>((set) => ({
  pendingTerminalCommand: null,
  lastCheckpointMutation: null,
  lastExecutionRootRemoved: null,
  hostUpdateMetadata: INITIAL_HOST_UPDATE_METADATA,

  // Queues one official-channel CLI or ACP auth command for the integrated terminal domain to execute.
  requestRunInTerminal: ({ root, title, command }) =>
    set((state) => ({
      pendingTerminalCommand: {
        seq: (state.pendingTerminalCommand?.seq ?? 0) + 1,
        root,
        title,
        command,
      },
    })),

  // Clears a queued terminal launch once handled by the terminal store.
  consumePendingTerminalCommand: (seq) =>
    set((state) =>
      state.pendingTerminalCommand?.seq === seq
        ? { pendingTerminalCommand: null }
        : state,
    ),

  // Broadcasts a checkpoint restore mutation so workspace previews, Git status, and file tree refresh.
  notifyCheckpointMutation: ({
    executionRoot,
    affectedPaths,
    refreshFileTree = true,
  }) =>
    set((state) => ({
      lastCheckpointMutation: {
        seq: (state.lastCheckpointMutation?.seq ?? 0) + 1,
        executionRoot,
        affectedPaths,
        refreshFileTree,
      },
    })),

  // Broadcasts removed workspace or worktree execution root so terminal slices are reclaimed.
  notifyExecutionRootRemoved: ({ workspaceId, worktreePath = null }) =>
    set((state) => ({
      lastExecutionRootRemoved: {
        seq: (state.lastExecutionRootRemoved?.seq ?? 0) + 1,
        workspaceId,
        worktreePath,
      },
    })),

  // Updates mirrored updater version and packaging metadata for host feedback URL generation.
  setHostUpdateMetadata: (meta) =>
    set((state) =>
      state.hostUpdateMetadata.currentVersion === meta.currentVersion &&
      state.hostUpdateMetadata.packagingKind === meta.packagingKind
        ? state
        : { hostUpdateMetadata: meta },
    ),

  // Resets coordination signals for unit test isolation.
  reset: () =>
    set({
      pendingTerminalCommand: null,
      lastCheckpointMutation: null,
      lastExecutionRootRemoved: null,
      hostUpdateMetadata: INITIAL_HOST_UPDATE_METADATA,
    }),
}));
