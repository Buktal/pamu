/**
 * Lightweight declarative cross-domain coordination signals in `ui/state/`.
 * Decouples terminal command launches, clicked terminal workspace file opens, quoted terminal
 * composer inserts, and checkpoint/worktree workbench refreshes without cross-domain sibling imports.
 */
import type {
  DesktopUpdatePackagingKind,
  TerminalSessionInfo,
  WorktreeBootstrapSummary,
} from "@pamu/contracts";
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

export interface TerminalSessionAdoptionRequest {
  seq: number;
  root: TerminalExecutionRootRef;
  session: TerminalSessionInfo;
  openDrawer?: boolean;
}

export interface WorktreeBootstrapRequest {
  seq: number;
  workspaceId: string;
  workspaceName: string;
  worktreePath: string;
  bootstrap: WorktreeBootstrapSummary;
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
  pendingTerminalSessionAdoption: TerminalSessionAdoptionRequest | null;
  pendingWorktreeBootstrap: WorktreeBootstrapRequest | null;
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
  requestAdoptTerminalSession: (params: {
    root: TerminalExecutionRootRef;
    session: TerminalSessionInfo;
    openDrawer?: boolean;
  }) => void;
  consumePendingTerminalSessionAdoption: (seq: number) => void;
  requestWorktreeBootstrap: (params: {
    workspaceId: string;
    workspaceName: string;
    worktreePath: string;
    bootstrap: WorktreeBootstrapSummary;
  }) => void;
  consumePendingWorktreeBootstrap: (seq: number) => void;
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

export interface TerminalTailSnapshot {
  text: string;
  label: string;
  truncated: boolean;
}

export interface TerminalTailReaderEntry {
  rootKey: string;
  terminalId: string;
  label: string;
  isFocused: boolean;
  readTail: () => { text: string; truncated: boolean };
}

const terminalTailReaders = new Map<string, TerminalTailReaderEntry>();

// Registers an active terminal viewport's scrollback tail reader and returns a cleanup disposer.
export function registerTerminalTailReader(
  entry: TerminalTailReaderEntry,
): () => void {
  terminalTailReaders.set(entry.terminalId, entry);
  return () => {
    if (terminalTailReaders.get(entry.terminalId) === entry) {
      terminalTailReaders.delete(entry.terminalId);
    }
  };
}

// Reads the active terminal scrollback tail for `rootKey` (preferring the focused pane), or `null` when no terminal is open.
export function readActiveTerminalTail(
  rootKey: string | null,
): TerminalTailSnapshot | null {
  let fallback: TerminalTailReaderEntry | null = null;
  let focused: TerminalTailReaderEntry | null = null;
  for (const entry of terminalTailReaders.values()) {
    if (rootKey && entry.rootKey !== rootKey) continue;
    if (entry.isFocused) {
      focused = entry;
    }
    fallback = entry;
  }
  const selected = focused ?? fallback;
  if (!selected) return null;
  const tail = selected.readTail();
  return {
    text: tail.text,
    label: selected.label,
    truncated: tail.truncated,
  };
}

const INITIAL_HOST_UPDATE_METADATA: HostUpdateMetadata = {
  currentVersion: null,
  packagingKind: null,
};

const INITIAL_WORKBENCH_SYNC_STATE = {
  pendingTerminalCommand: null,
  pendingTerminalSessionAdoption: null,
  pendingWorktreeBootstrap: null,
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
  | "pendingTerminalSessionAdoption"
  | "pendingWorktreeBootstrap"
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

// Builds terminal command, adopted session, and worktree bootstrap signal actions.
function createTerminalAndBootstrapSyncActions(
  set: StoreApi<WorkbenchSyncStoreState>["setState"],
) {
  return {
    // Queues one official-channel CLI or ACP auth command for the integrated terminal domain to execute.
    requestRunInTerminal: ({
      root,
      title,
      command,
    }: {
      root: TerminalExecutionRootRef;
      title: string;
      command: string;
    }) =>
      set((state) => ({
        pendingTerminalCommand: {
          seq: (state.pendingTerminalCommand?.seq ?? 0) + 1,
          root,
          title,
          command,
        },
      })),

    // Clears a queued terminal launch once handled by the terminal store.
    consumePendingTerminalCommand: (seq: number) =>
      set((state) =>
        state.pendingTerminalCommand?.seq === seq
          ? { pendingTerminalCommand: null }
          : state,
      ),

    // Queues registering an already-spawned backend terminal session (e.g. Setup PTY) in the terminal drawer.
    requestAdoptTerminalSession: ({
      root,
      session,
      openDrawer = true,
    }: {
      root: TerminalExecutionRootRef;
      session: TerminalSessionInfo;
      openDrawer?: boolean;
    }) =>
      set((state) => ({
        pendingTerminalSessionAdoption: {
          seq: (state.pendingTerminalSessionAdoption?.seq ?? 0) + 1,
          root,
          session,
          openDrawer,
        },
      })),

    // Clears a queued terminal session adoption once handled by the terminal store.
    consumePendingTerminalSessionAdoption: (seq: number) =>
      set((state) =>
        state.pendingTerminalSessionAdoption?.seq === seq
          ? { pendingTerminalSessionAdoption: null }
          : state,
      ),

    // Queues post-creation worktree bootstrap notices and managed setup execution across feature domains.
    requestWorktreeBootstrap: ({
      workspaceId,
      workspaceName,
      worktreePath,
      bootstrap,
    }: {
      workspaceId: string;
      workspaceName: string;
      worktreePath: string;
      bootstrap: WorktreeBootstrapSummary;
    }) =>
      set((state) => ({
        pendingWorktreeBootstrap: {
          seq: (state.pendingWorktreeBootstrap?.seq ?? 0) + 1,
          workspaceId,
          workspaceName,
          worktreePath,
          bootstrap,
        },
      })),

    // Clears a queued worktree bootstrap request once dispatched by the shell coordinator.
    consumePendingWorktreeBootstrap: (seq: number) =>
      set((state) =>
        state.pendingWorktreeBootstrap?.seq === seq
          ? { pendingWorktreeBootstrap: null }
          : state,
      ),
  };
}

export const useWorkbenchSyncStore = create<WorkbenchSyncStoreState>(
  (set, get) => ({
    ...INITIAL_WORKBENCH_SYNC_STATE,
    ...createTerminalAndBootstrapSyncActions(set),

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
