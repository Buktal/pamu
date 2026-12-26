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

export interface WorkspaceRelativeEntryTarget {
  workspaceId: string;
  worktreePath: string | null;
  rootKey: string;
  relativePath: string;
}

export interface TerminalFileOpenRequest extends WorkspaceRelativeEntryTarget {
  seq: number;
  line?: number;
  endLine?: number;
}

export interface WorkspaceFolderRevealRequest
  extends WorkspaceRelativeEntryTarget {
  seq: number;
  kind?: "file" | "directory";
}

export interface WorkspaceChangesOpenRequest
  extends WorkspaceRelativeEntryTarget {
  seq: number;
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
  pendingFolderReveal: WorkspaceFolderRevealRequest | null;
  pendingChangesFileOpen: WorkspaceChangesOpenRequest | null;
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
  requestOpenWorkspaceFile: (
    params: WorkspaceRelativeEntryTarget & {
      line?: number;
      endLine?: number;
    },
  ) => void;
  consumePendingFileOpen: (seq: number) => void;
  requestRevealWorkspaceEntry: (
    params: WorkspaceRelativeEntryTarget & {
      kind?: "file" | "directory";
    },
  ) => void;
  consumePendingFolderReveal: (seq: number) => void;
  requestOpenWorkspaceDiff: (params: WorkspaceRelativeEntryTarget) => void;
  consumePendingChangesFileOpen: (seq: number) => void;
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
}

const INITIAL_HOST_UPDATE_METADATA: HostUpdateMetadata = {
  currentVersion: null,
  packagingKind: null,
};

const INITIAL_WORKBENCH_SYNC_STATE = {
  pendingTerminalCommand: null,
  pendingFileOpen: null,
  pendingFolderReveal: null,
  pendingChangesFileOpen: null,
  pendingOpenManageWorktrees: null,
  pendingStartInWorktree: null,
  lastCheckpointMutation: null,
  lastExecutionRootRemoved: null,
  hostUpdateMetadata: INITIAL_HOST_UPDATE_METADATA,
} satisfies Pick<
  WorkbenchSyncStoreState,
  | "pendingTerminalCommand"
  | "pendingFileOpen"
  | "pendingFolderReveal"
  | "pendingChangesFileOpen"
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

    // Queues opening a validated execution-root file (and optional line range) in the Files read-only preview pane.
    requestOpenWorkspaceFile: ({
      workspaceId,
      worktreePath,
      rootKey,
      relativePath,
      line,
      endLine,
    }) =>
      set((state) => ({
        pendingFileOpen: {
          seq: (state.pendingFileOpen?.seq ?? 0) + 1,
          workspaceId,
          worktreePath,
          rootKey,
          relativePath,
          line,
          endLine,
        },
      })),

    // Clears a queued workspace file open request once consumed by `WorkspaceFilesPane`.
    consumePendingFileOpen: (seq) =>
      set((state) =>
        state.pendingFileOpen?.seq === seq ? { pendingFileOpen: null } : state,
      ),

    // Queues revealing a validated execution-root file or directory in the Files tree.
    requestRevealWorkspaceEntry: ({
      workspaceId,
      worktreePath,
      rootKey,
      relativePath,
      kind,
    }) =>
      set((state) => ({
        pendingFolderReveal: {
          seq: (state.pendingFolderReveal?.seq ?? 0) + 1,
          workspaceId,
          worktreePath,
          rootKey,
          relativePath,
          kind,
        },
      })),

    // Clears a queued folder/entry reveal request once consumed by `WorkspaceFilesPane`.
    consumePendingFolderReveal: (seq) =>
      set((state) =>
        state.pendingFolderReveal?.seq === seq
          ? { pendingFolderReveal: null }
          : state,
      ),

    // Queues selecting a workspace file in the Changes Git diff pane (falling back to Files when clean).
    requestOpenWorkspaceDiff: ({
      workspaceId,
      worktreePath,
      rootKey,
      relativePath,
    }) =>
      set((state) => ({
        pendingChangesFileOpen: {
          seq: (state.pendingChangesFileOpen?.seq ?? 0) + 1,
          workspaceId,
          worktreePath,
          rootKey,
          relativePath,
        },
      })),

    // Clears a queued Changes diff open request once consumed by `WorkspaceChangesPane`.
    consumePendingChangesFileOpen: (seq) =>
      set((state) =>
        state.pendingChangesFileOpen?.seq === seq
          ? { pendingChangesFileOpen: null }
          : state,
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
  }),
);
