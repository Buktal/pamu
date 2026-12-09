/**
 * Unified unsaved-changes guard store coordinating tab-close and workspace navigation prompts.
 * Intercepts closing dirty file tabs (scoped by execution `rootKey`), switching workspaces, and
 * removing workspaces across all execution roots while leaving same-workspace thread switches across
 * worktrees uninterrupted. Delegates save/discard execution, host sync, and first-failure tab focusing
 * to `continuationBarrier.ts`.
 */

import type { UnsavedFileBufferSummary } from "@pamu/contracts";
import { create, type StoreApi, type UseBoundStore } from "zustand";
import {
  type BarrierTranslateFn,
  type ContinuationBarrierDeps,
  type ContinuationBarrierScope,
  type FailedSaveOutcome,
  type FailedSaveTabTarget,
  focusFailedSaveTab,
  runDiscardAndContinueBarrier,
  runSaveAndContinueBarrier,
  type SaveAllDirtyAndFocusOutcome,
  saveAllDirtyAndFocusFailure,
} from "@/features/shell/lifecycle";
import {
  getExecutionRootFileEditorSlice,
  useWorkspaceFileEditorStore,
} from "../file-editor/fileEditorStore";
import { normalizeRelativePath } from "../file-tree/fileTreeModel";

export {
  type FailedSaveOutcome,
  type FailedSaveTabTarget,
  focusFailedSaveTab,
  type SaveAllDirtyAndFocusOutcome,
  saveAllDirtyAndFocusFailure,
};

export type UnsavedGuardPrompt =
  | {
      kind: "close_tab";
      workspaceId: string;
      worktreePath: string | null;
      rootKey: string;
      executionRootKey: string;
      file: UnsavedFileBufferSummary;
      onProceed: () => void | Promise<void>;
    }
  | {
      kind: "switch_workspace";
      workspaceId: string;
      files: UnsavedFileBufferSummary[];
      onProceed: () => void | Promise<void>;
    }
  | {
      kind: "remove_workspace";
      workspaceId: string;
      files: UnsavedFileBufferSummary[];
      onProceed: () => void | Promise<void>;
    };

export type UnsavedGuardActionOutcome =
  | { status: "completed" }
  | { status: "cancelled" }
  | {
      status: "aborted";
      failedTab: FailedSaveTabTarget;
      outcome: FailedSaveOutcome;
    };

export type UnsavedGuardTranslateFn = BarrierTranslateFn;

export type UnsavedGuardDeps = ContinuationBarrierDeps;

export interface UnsavedGuardStoreState {
  prompt: UnsavedGuardPrompt | null;
  saving: boolean;
  requestCloseTab: (rootKey: string, relativePath: string) => boolean;
  requestWorkspaceSwitch: (params: {
    fromWorkspaceId: string | null;
    toWorkspaceId: string | null;
    onProceed: () => void | Promise<void>;
  }) => boolean;
  requestRemoveWorkspace: (params: {
    workspaceId: string;
    onProceed: () => void | Promise<void>;
  }) => boolean;
  saveAndContinue: () => Promise<UnsavedGuardActionOutcome>;
  discardAndContinue: () => Promise<UnsavedGuardActionOutcome>;
  cancel: () => void;
  resetForTests: () => void;
}

// Maps an active unsaved-guard prompt into the canonical continuation barrier scope.
function promptToBarrierScope(
  prompt: UnsavedGuardPrompt,
): ContinuationBarrierScope {
  if (prompt.kind === "close_tab") {
    return {
      kind: "single_tab",
      workspaceId: prompt.workspaceId,
      worktreePath: prompt.worktreePath,
      rootKey: prompt.rootKey,
      executionRootKey: prompt.executionRootKey,
      relativePath: prompt.file.relativePath,
    };
  }
  return {
    kind: "workspace",
    workspaceId: prompt.workspaceId,
    closeWorkspaceTabs: prompt.kind === "remove_workspace",
  };
}

// Creates a testable unsaved-changes guard store coordinating tab-close and workspace navigation prompts.
export function createUnsavedGuardStore(
  deps: UnsavedGuardDeps = {},
): UseBoundStore<StoreApi<UnsavedGuardStoreState>> {
  const editorStore = deps.editorStore ?? useWorkspaceFileEditorStore;

  return create<UnsavedGuardStoreState>((set, get) => ({
    prompt: null,
    saving: false,

    // Closes a clean tab immediately or opens the 3-choice confirmation prompt for a dirty tab in `rootKey`.
    requestCloseTab: (rootKey, rawPath) => {
      const relativePath = normalizeRelativePath(rawPath);
      const slice = getExecutionRootFileEditorSlice(
        editorStore.getState().byRoot,
        rootKey,
      );
      const tab = slice.tabs.find(
        (entry) => entry.relativePath === relativePath,
      );
      if (!tab?.dirty) {
        editorStore.getState().closeTab(rootKey, relativePath);
        return true;
      }

      set({
        prompt: {
          kind: "close_tab",
          workspaceId: slice.workspaceId,
          worktreePath: slice.worktreePath,
          rootKey: slice.rootKey || rootKey,
          executionRootKey: slice.executionRootKey,
          file: {
            workspaceId: slice.workspaceId,
            worktreePath: slice.worktreePath,
            executionRootKey: slice.executionRootKey,
            workspaceName: slice.workspaceName,
            relativePath: tab.relativePath,
            hasConflict: tab.editState.kind === "conflict",
            missingOnDisk: tab.editState.kind === "missing",
          },
          onProceed: () => {
            editorStore.getState().closeTab(rootKey, relativePath);
          },
        },
        saving: false,
      });
      return false;
    },

    // Guards switching to a different workspace when any execution root of the current workspace has unsaved buffers; never interrupts same-workspace thread/worktree switches.
    requestWorkspaceSwitch: ({ fromWorkspaceId, toWorkspaceId, onProceed }) => {
      if (!fromWorkspaceId || fromWorkspaceId === toWorkspaceId) {
        void onProceed();
        return true;
      }
      const dirtyFiles = editorStore
        .getState()
        .getUnsavedFileSummaries({ workspaceId: fromWorkspaceId });
      if (dirtyFiles.length === 0) {
        void onProceed();
        return true;
      }

      set({
        prompt: {
          kind: "switch_workspace",
          workspaceId: fromWorkspaceId,
          files: dirtyFiles,
          onProceed,
        },
        saving: false,
      });
      return false;
    },

    // Guards removing a workspace that holds unsaved buffers across any of its execution roots.
    requestRemoveWorkspace: ({ workspaceId, onProceed }) => {
      const dirtyFiles = editorStore
        .getState()
        .getUnsavedFileSummaries({ workspaceId });
      if (dirtyFiles.length === 0) {
        void onProceed();
        return true;
      }

      set({
        prompt: {
          kind: "remove_workspace",
          workspaceId,
          files: dirtyFiles,
          onProceed,
        },
        saving: false,
      });
      return false;
    },

    // Saves affected dirty file(s) sequentially; completes pending navigation/close on success or aborts & jumps on first failure.
    saveAndContinue: async () => {
      const current = get().prompt;
      if (!current || get().saving) {
        return { status: "cancelled" };
      }

      set({ saving: true });
      const outcome = await runSaveAndContinueBarrier({
        scope: promptToBarrierScope(current),
        editorStore,
        navigationStore: deps.navigationStore,
        layoutStore: deps.layoutStore,
        noticeStore: deps.noticeStore,
        syncUnsavedFn: deps.syncUnsavedFn,
        translate: deps.translate,
        resolveThreadIdForExecutionRoot: deps.resolveThreadIdForExecutionRoot,
        onBeforeFocusFailure: () => {
          set({ prompt: null, saving: false });
        },
        onBeforeProceed: () => {
          set({ prompt: null, saving: false });
        },
        onProceed: current.onProceed,
      });

      if (outcome.status === "aborted") {
        return outcome;
      }
      return { status: "completed" };
    },

    // Discards affected unsaved edits and immediately completes the pending close, switch, or removal action.
    discardAndContinue: async () => {
      const current = get().prompt;
      if (!current || get().saving) {
        return { status: "cancelled" };
      }

      set({ prompt: null, saving: false });
      await runDiscardAndContinueBarrier({
        scope: promptToBarrierScope(current),
        editorStore,
        syncUnsavedFn: deps.syncUnsavedFn,
        onProceed: current.onProceed,
      });
      return { status: "completed" };
    },

    // Dismisses the guard dialog without mutating buffers unless a batch save is actively running.
    cancel: () => {
      if (get().saving) return;
      set({ prompt: null });
    },

    // Resets guard state cleanly between unit tests.
    resetForTests: () => {
      set({ prompt: null, saving: false });
    },
  }));
}

export const useUnsavedGuardStore = createUnsavedGuardStore();
