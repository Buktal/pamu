/**
 * Lightweight declarative cross-domain coordination signals in `ui/state/`.
 * Decouples terminal command launches, clicked terminal workspace file opens, quoted terminal
 * composer inserts, and checkpoint/worktree workbench refreshes without cross-domain sibling imports.
 */
import type { DesktopUpdatePackagingKind } from "@pamu/contracts";
import { create, type StoreApi } from "zustand";
import type { ExecutionRootTarget } from "@/lib/executionRoot";
import { useNavigationStore } from "./navigationStore";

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

export interface TerminalFileOpenRequest {
  seq: number;
  workspaceId: string;
  worktreePath: string | null;
  rootKey: string;
  relativePath: string;
  line?: number;
}

export interface OpenManageWorktreesRequest {
  seq: number;
  workspaceId: string;
}

export interface StartThreadInWorktreeRequest {
  seq: number;
  workspaceId: string;
  worktreePath: string;
}

export interface WorkbenchSyncStoreState {
  pendingTerminalCommand: TerminalCommandLaunchRequest | null;
  pendingFileOpen: TerminalFileOpenRequest | null;
  pendingOpenManageWorktrees: OpenManageWorktreesRequest | null;
  pendingStartInWorktree: StartThreadInWorktreeRequest | null;
  lastCheckpointMutation: CheckpointMutationSignal | null;
  lastExecutionRootRemoved: ExecutionRootRemovedSignal | null;
  hostUpdateMetadata: HostUpdateMetadata;
  requestRunInTerminal: (params: {
    root: TerminalExecutionRootRef;
    title: string;
    command: string;
  }) => void;
  consumePendingTerminalCommand: (seq: number) => void;
  requestOpenWorkspaceFile: (params: {
    workspaceId: string;
    worktreePath: string | null;
    rootKey: string;
    relativePath: string;
    line?: number;
  }) => void;
  consumePendingFileOpen: (seq: number) => void;
  requestOpenManageWorktrees: (workspaceId: string) => void;
  consumePendingOpenManageWorktrees: (seq: number) => void;
  requestStartThreadInWorktree: (
    workspaceId: string,
    worktreePath: string,
  ) => void;
  consumePendingStartInWorktree: (
    workspaceId: string | null | undefined,
  ) => string | null;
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

const INITIAL_WORKBENCH_SYNC_STATE = {
  pendingTerminalCommand: null,
  pendingFileOpen: null,
  pendingOpenManageWorktrees: null,
  pendingStartInWorktree: null,
  lastCheckpointMutation: null,
  lastExecutionRootRemoved: null,
  hostUpdateMetadata: INITIAL_HOST_UPDATE_METADATA,
} satisfies Pick<
  WorkbenchSyncStoreState,
  | "pendingTerminalCommand"
  | "pendingFileOpen"
  | "pendingOpenManageWorktrees"
  | "pendingStartInWorktree"
  | "lastCheckpointMutation"
  | "lastExecutionRootRemoved"
  | "hostUpdateMetadata"
>;

// Builds managed-worktree dialog and new-thread handoff actions bound to the sync store.
function createWorktreeSyncActions(
  set: StoreApi<WorkbenchSyncStoreState>["setState"],
  get: StoreApi<WorkbenchSyncStoreState>["getState"],
) {
  return {
    // Queues opening the Managed Worktrees dialog for `workspaceId` without window CustomEvents.
    requestOpenManageWorktrees: (workspaceId: string) => {
      const trimmed = workspaceId.trim();
      if (!trimmed) return;
      set((state) => ({
        pendingOpenManageWorktrees: {
          seq: (state.pendingOpenManageWorktrees?.seq ?? 0) + 1,
          workspaceId: trimmed,
        },
      }));
    },

    // Clears a queued Managed Worktrees dialog open request once consumed by the shell coordinator.
    consumePendingOpenManageWorktrees: (seq: number) =>
      set((state) =>
        state.pendingOpenManageWorktrees?.seq === seq
          ? { pendingOpenManageWorktrees: null }
          : state,
      ),

    // Buffers a pre-selected managed worktree handoff and navigates atomically to Home for `workspaceId`.
    requestStartThreadInWorktree: (
      workspaceId: string,
      worktreePath: string,
    ) => {
      const trimmedWorkspace = workspaceId.trim();
      const trimmedWorktree = worktreePath.trim();
      if (!trimmedWorkspace || !trimmedWorktree) return;
      set((state) => ({
        pendingStartInWorktree: {
          seq: (state.pendingStartInWorktree?.seq ?? 0) + 1,
          workspaceId: trimmedWorkspace,
          worktreePath: trimmedWorktree,
        },
      }));
      useNavigationStore.getState().startNewThread(trimmedWorkspace);
    },

    // Consumes any buffered managed worktree handoff matching `workspaceId`.
    consumePendingStartInWorktree: (workspaceId: string | null | undefined) => {
      const pending = get().pendingStartInWorktree;
      if (!workspaceId || !pending || pending.workspaceId !== workspaceId) {
        return null;
      }
      set((state) =>
        state.pendingStartInWorktree?.seq === pending.seq
          ? { pendingStartInWorktree: null }
          : state,
      );
      return pending.worktreePath;
    },
  };
}

export const useWorkbenchSyncStore = create<WorkbenchSyncStoreState>(
  (set, get) => ({
    ...INITIAL_WORKBENCH_SYNC_STATE,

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

    // Queues opening a validated execution-root file (and optional line) in the Files read-only preview pane.
    requestOpenWorkspaceFile: ({
      workspaceId,
      worktreePath,
      rootKey,
      relativePath,
      line,
    }) =>
      set((state) => ({
        pendingFileOpen: {
          seq: (state.pendingFileOpen?.seq ?? 0) + 1,
          workspaceId,
          worktreePath,
          rootKey,
          relativePath,
          line,
        },
      })),

    // Clears a queued workspace file open request once consumed by `WorkspaceFilesPane`.
    consumePendingFileOpen: (seq) =>
      set((state) =>
        state.pendingFileOpen?.seq === seq ? { pendingFileOpen: null } : state,
      ),

    ...createWorktreeSyncActions(set, get),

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

    // Resets all coordination signals back to their initial empty state.
    reset: () => set(INITIAL_WORKBENCH_SYNC_STATE),
  }),
);
