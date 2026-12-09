/**
 * Shared continuation barrier module coordinating unsaved-buffer save/discard flows,
 * first-failure abort with failed-tab focus recovery across execution roots, host unsaved-summary
 * synchronization, exit-continuation classification, and decoupled exit-settling lock release
 * across shell, workspace-pane, and desktop updater stores.
 */

import type {
  RuntimeExitSummary,
  Thread,
  UnsavedFileBufferSummary,
} from "@pamu/contracts";
import type { StoreApi, UseBoundStore } from "zustand";
import { syncUnsavedBuffers } from "@/agent/shell";
import type {
  FailedEditorSaveTarget,
  SaveFileTabOutcome,
} from "@/features/workspace-pane/file-editor";
import {
  useWorkspaceFileEditorStore,
  type WorkspaceFileEditorStoreState,
} from "@/features/workspace-pane/file-editor";
import i18n, { type TranslationKey, type TranslationParams } from "@/i18n";
import {
  normalizeExecutionRootPathKey,
  normalizeWorktreePath,
} from "@/lib/executionRoot";
import { appQueryClient } from "@/lib/queryClient";
import { useLayoutStore, useNavigationStore, useNoticeStore } from "@/state";

const THREADS_CACHE_KEY = ["threads"] as const;
const ARCHIVED_THREADS_CACHE_KEY = ["archived-threads"] as const;

export type FailedSaveOutcome = Exclude<
  SaveFileTabOutcome,
  { kind: "saved" | "noop" }
>;

export type FailedSaveTabTarget = FailedEditorSaveTarget;

export type BarrierTranslateFn = (
  key: TranslationKey,
  params?: TranslationParams,
) => string;

export interface ContinuationBarrierDeps {
  editorStore?: UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>>;
  navigationStore?: typeof useNavigationStore;
  layoutStore?: typeof useLayoutStore;
  noticeStore?: typeof useNoticeStore;
  syncUnsavedFn?: (files: UnsavedFileBufferSummary[]) => Promise<void>;
  translate?: BarrierTranslateFn;
  /** Optional resolver mapping a failed execution root back to a thread ID so Files pane focuses its worktree. */
  resolveThreadIdForExecutionRoot?: (
    workspaceId: string,
    worktreePath: string | null,
  ) => string | null;
}

export type ContinuationBarrierScope =
  | {
      kind: "single_tab";
      workspaceId: string;
      worktreePath: string | null;
      rootKey: string;
      executionRootKey: string;
      relativePath: string;
    }
  | {
      kind: "execution_root";
      workspaceId: string;
      worktreePath: string | null;
      rootKey: string;
      closeRootTabs?: boolean;
    }
  | { kind: "workspace"; workspaceId: string; closeWorkspaceTabs?: boolean }
  | { kind: "all" };

export type SaveAllDirtyAndFocusOutcome =
  | { ok: true; savedCount: number }
  | {
      ok: false;
      savedCount: number;
      failedTab: FailedSaveTabTarget;
      outcome: FailedSaveOutcome;
    };

export type SaveAndContinueBarrierOutcome<TProceed = void> =
  | { status: "completed"; value: TProceed }
  | {
      status: "aborted";
      failedTab: FailedSaveTabTarget;
      outcome: FailedSaveOutcome;
    };

export type ExitContinuationMode =
  | "unsaved_only"
  | "active_work_only"
  | "combined"
  | "none";

export interface ExitContinuationSummaryInput {
  activeTurns?: readonly unknown[] | number;
  pendingInteractions?: readonly unknown[] | number;
  pendingApprovals?: number;
  activeWorktreeCreations?: readonly unknown[] | number;
  activeCheckpointRestores?: readonly unknown[] | number;
  activeGitDeliveries?: readonly unknown[] | number;
  activeCompactions?: readonly unknown[] | number;
  activeTerminals?: readonly unknown[] | number;
  activeLocalGitWrites?: readonly unknown[] | number;
  activeMcpToolCalls?: readonly unknown[] | number;
  activeInstallerTasks?: readonly unknown[] | number;
  unsavedFiles?: readonly unknown[] | number;
  summary?: RuntimeExitSummary | null;
}

type ExitSettlingReleaser = () => void;

const exitSettlingReleasers = new Set<ExitSettlingReleaser>();

// Registers a callback invoked when an interrupted update or continuation flow releases the exit-settling lock.
export function registerExitSettlingReleaser(
  releaser: ExitSettlingReleaser,
): () => void {
  exitSettlingReleasers.add(releaser);
  return () => {
    exitSettlingReleasers.delete(releaser);
  };
}

// Releases all registered exit-settling locks without introducing reverse store dependencies.
export function releaseExitSettlingLock(): void {
  for (const releaser of exitSettlingReleasers) {
    releaser();
  }
}

// Normalizes either a numeric count or an item array into a non-negative entry count.
function countSummaryField(
  value: readonly unknown[] | number | undefined,
): number {
  if (typeof value === "number") return value;
  return value?.length ?? 0;
}

// Classifies an exit or update-restart summary into a canonical continuation mode shared across dialogs.
export function classifyExitContinuationMode(
  input: ExitContinuationSummaryInput | null | undefined,
): ExitContinuationMode {
  if (!input) return "none";
  const hasUnsaved =
    countSummaryField(input.unsavedFiles) > 0 ||
    (input.summary?.unsavedFiles.length ?? 0) > 0;
  const hasActiveWork =
    countSummaryField(input.activeTurns) > 0 ||
    countSummaryField(input.pendingInteractions) > 0 ||
    (input.pendingApprovals ?? 0) > 0 ||
    countSummaryField(input.activeWorktreeCreations) > 0 ||
    countSummaryField(input.activeCheckpointRestores) > 0 ||
    countSummaryField(input.activeGitDeliveries) > 0 ||
    countSummaryField(input.activeCompactions) > 0 ||
    countSummaryField(input.activeTerminals) > 0 ||
    countSummaryField(input.activeLocalGitWrites) > 0 ||
    countSummaryField(input.activeMcpToolCalls) > 0 ||
    countSummaryField(input.activeInstallerTasks) > 0 ||
    (input.summary?.activeTurns.length ?? 0) > 0 ||
    (input.summary?.pendingInteractions.length ?? 0) > 0 ||
    (input.summary?.activeWorktreeCreations?.length ?? 0) > 0 ||
    (input.summary?.activeCheckpointRestores?.length ?? 0) > 0 ||
    (input.summary?.activeGitDeliveries?.length ?? 0) > 0 ||
    (input.summary?.activeCompactions?.length ?? 0) > 0 ||
    (input.summary?.activeTerminals?.length ?? 0) > 0 ||
    (input.summary?.activeLocalGitWrites?.length ?? 0) > 0 ||
    (input.summary?.activeMcpToolCalls?.length ?? 0) > 0 ||
    (input.summary?.activeInstallerTasks?.length ?? 0) > 0;

  if (hasUnsaved && hasActiveWork) return "combined";
  if (hasUnsaved) return "unsaved_only";
  if (hasActiveWork) return "active_work_only";
  return "none";
}

// Flushes the current unsaved file buffer summaries to the desktop host, ignoring transient transport errors.
async function flushHostUnsavedSummaries(
  editorStore: UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>>,
  syncUnsavedFn: (files: UnsavedFileBufferSummary[]) => Promise<void>,
): Promise<void> {
  const summaries = editorStore.getState().getUnsavedFileSummaries();
  await syncUnsavedFn(summaries).catch(() => {});
}

// Looks up a cached active or archived thread bound to `(workspaceId, worktreePath)` so focus jumps to the right root.
function defaultResolveThreadIdForExecutionRoot(
  workspaceId: string,
  worktreePath: string | null,
): string | null {
  const activeThreads =
    appQueryClient.getQueryData<Thread[]>(THREADS_CACHE_KEY) ?? [];
  const archivedThreads =
    appQueryClient.getQueryData<Thread[]>(ARCHIVED_THREADS_CACHE_KEY) ?? [];
  const candidates = [...activeThreads, ...archivedThreads];
  const targetWt = normalizeWorktreePath(worktreePath);
  const targetWtKey = targetWt ? normalizeExecutionRootPathKey(targetWt) : null;

  for (const thread of candidates) {
    if (thread.workspaceId !== workspaceId) continue;
    const threadWt = normalizeWorktreePath(thread.worktreePath);
    if (targetWtKey === null && threadWt === null) {
      return thread.id;
    }
    if (
      targetWtKey !== null &&
      threadWt !== null &&
      normalizeExecutionRootPathKey(threadWt) === targetWtKey
    ) {
      return thread.id;
    }
  }
  return null;
}

// Returns true when the currently active thread is bound to a worktree rather than the workspace main directory.
function isActiveThreadOnWorktree(threadId: string | null): boolean {
  if (!threadId) return false;
  const activeThreads =
    appQueryClient.getQueryData<Thread[]>(THREADS_CACHE_KEY) ?? [];
  const archivedThreads =
    appQueryClient.getQueryData<Thread[]>(ARCHIVED_THREADS_CACHE_KEY) ?? [];
  const thread =
    activeThreads.find((entry) => entry.id === threadId) ??
    archivedThreads.find((entry) => entry.id === threadId);
  return thread ? normalizeWorktreePath(thread.worktreePath) !== null : false;
}

// Opens the right Files pane, aligns workspace/thread execution root, focuses the offending tab, and shows an abort notice.
export function focusFailedSaveTab(
  failedTab: FailedSaveTabTarget,
  outcome: FailedSaveOutcome,
  deps: Pick<
    ContinuationBarrierDeps,
    | "editorStore"
    | "navigationStore"
    | "layoutStore"
    | "noticeStore"
    | "translate"
    | "resolveThreadIdForExecutionRoot"
  > = {},
): void {
  const editorStore = deps.editorStore ?? useWorkspaceFileEditorStore;
  const navigationStore = deps.navigationStore ?? useNavigationStore;
  const layoutStore = deps.layoutStore ?? useLayoutStore;
  const noticeStore = deps.noticeStore ?? useNoticeStore;
  const translate: BarrierTranslateFn =
    deps.translate ??
    ((key, params) => (params ? i18n.t(key, params) : i18n.t(key)));
  const resolveThreadId =
    deps.resolveThreadIdForExecutionRoot ??
    defaultResolveThreadIdForExecutionRoot;

  const nav = navigationStore.getState();
  const targetWorktree = normalizeWorktreePath(failedTab.worktreePath);
  if (targetWorktree !== null) {
    const matchingThreadId = resolveThreadId(
      failedTab.workspaceId,
      targetWorktree,
    );
    if (matchingThreadId && nav.activeThreadId !== matchingThreadId) {
      nav.selectThread(matchingThreadId, failedTab.workspaceId);
    } else if (nav.activeWorkspaceId !== failedTab.workspaceId) {
      nav.startNewTask(failedTab.workspaceId);
    } else if (nav.activeView !== "home") {
      nav.setActiveView("home");
    }
  } else if (nav.activeWorkspaceId !== failedTab.workspaceId) {
    nav.startNewTask(failedTab.workspaceId);
  } else if (isActiveThreadOnWorktree(nav.activeThreadId)) {
    const mainThreadId = resolveThreadId(failedTab.workspaceId, null);
    if (mainThreadId) {
      nav.selectThread(mainThreadId, failedTab.workspaceId);
    } else {
      nav.startNewTask(failedTab.workspaceId);
    }
  } else if (nav.activeView !== "home") {
    nav.setActiveView("home");
  }

  layoutStore.getState().openSidePaneTab("files");
  editorStore.getState().selectTab(failedTab.rootKey, failedTab.relativePath);

  const messageKey =
    outcome.kind === "conflict"
      ? "files.unsavedGuardSaveAbortedConflict"
      : outcome.kind === "path_changed"
        ? "files.unsavedGuardSaveAbortedPathChanged"
        : "files.unsavedGuardSaveAbortedError";
  noticeStore
    .getState()
    .setErrorMessage(translate(messageKey, { path: failedTab.relativePath }));
}

// Sequentially saves dirty tabs (scoped or global), syncs host unsaved state, and aborts/focuses on first failure.
export async function saveAllDirtyAndFocusFailure(
  params: ContinuationBarrierDeps & {
    workspaceId?: string;
    rootKey?: string;
    onBeforeFocusFailure?: () => void | Promise<void>;
  } = {},
): Promise<SaveAllDirtyAndFocusOutcome> {
  const editorStore = params.editorStore ?? useWorkspaceFileEditorStore;
  const navigationStore = params.navigationStore ?? useNavigationStore;
  const layoutStore = params.layoutStore ?? useLayoutStore;
  const noticeStore = params.noticeStore ?? useNoticeStore;
  const syncUnsavedFn = params.syncUnsavedFn ?? syncUnsavedBuffers;

  const scope =
    params.rootKey !== undefined
      ? { rootKey: params.rootKey }
      : params.workspaceId !== undefined
        ? { workspaceId: params.workspaceId }
        : undefined;
  const batchOutcome = await editorStore.getState().saveAllDirtyTabs(scope);
  await flushHostUnsavedSummaries(editorStore, syncUnsavedFn);

  if (!batchOutcome.ok) {
    await params.onBeforeFocusFailure?.();
    focusFailedSaveTab(batchOutcome.failedTab, batchOutcome.outcome, {
      editorStore,
      navigationStore,
      layoutStore,
      noticeStore,
      translate: params.translate,
      resolveThreadIdForExecutionRoot: params.resolveThreadIdForExecutionRoot,
    });
  }

  return batchOutcome;
}

// Runs the shared save-and-continue barrier for one tab, one execution root, one workspace, or all workspaces.
export async function runSaveAndContinueBarrier<TProceed = void>(
  params: ContinuationBarrierDeps & {
    scope: ContinuationBarrierScope;
    onBeforeFocusFailure?: () => void | Promise<void>;
    onBeforeProceed?: () => void | Promise<void>;
    onProceed: () => TProceed | Promise<TProceed>;
    syncAfterProceed?: boolean;
  },
): Promise<SaveAndContinueBarrierOutcome<TProceed>> {
  const editorStore = params.editorStore ?? useWorkspaceFileEditorStore;
  const navigationStore = params.navigationStore ?? useNavigationStore;
  const layoutStore = params.layoutStore ?? useLayoutStore;
  const noticeStore = params.noticeStore ?? useNoticeStore;
  const syncUnsavedFn = params.syncUnsavedFn ?? syncUnsavedBuffers;

  if (params.scope.kind === "single_tab") {
    const outcome = await editorStore
      .getState()
      .saveTab(params.scope.rootKey, params.scope.relativePath);
    await flushHostUnsavedSummaries(editorStore, syncUnsavedFn);

    if (outcome.kind !== "saved" && outcome.kind !== "noop") {
      const failedTab: FailedSaveTabTarget = {
        workspaceId: params.scope.workspaceId,
        worktreePath: params.scope.worktreePath,
        rootKey: params.scope.rootKey,
        executionRootKey: params.scope.executionRootKey,
        relativePath: params.scope.relativePath,
      };
      await params.onBeforeFocusFailure?.();
      focusFailedSaveTab(failedTab, outcome, {
        editorStore,
        navigationStore,
        layoutStore,
        noticeStore,
        translate: params.translate,
        resolveThreadIdForExecutionRoot: params.resolveThreadIdForExecutionRoot,
      });
      return { status: "aborted", failedTab, outcome };
    }
  } else {
    const batchOutcome = await saveAllDirtyAndFocusFailure({
      workspaceId:
        params.scope.kind === "workspace"
          ? params.scope.workspaceId
          : undefined,
      rootKey:
        params.scope.kind === "execution_root"
          ? params.scope.rootKey
          : undefined,
      editorStore,
      navigationStore,
      layoutStore,
      noticeStore,
      syncUnsavedFn,
      translate: params.translate,
      resolveThreadIdForExecutionRoot: params.resolveThreadIdForExecutionRoot,
      onBeforeFocusFailure: params.onBeforeFocusFailure,
    });

    if (!batchOutcome.ok) {
      return {
        status: "aborted",
        failedTab: batchOutcome.failedTab,
        outcome: batchOutcome.outcome,
      };
    }
  }

  await params.onBeforeProceed?.();
  if (params.scope.kind === "workspace" && params.scope.closeWorkspaceTabs) {
    editorStore.getState().closeWorkspaceTabs(params.scope.workspaceId);
  } else if (
    params.scope.kind === "execution_root" &&
    params.scope.closeRootTabs
  ) {
    editorStore.getState().closeExecutionRootTabs(params.scope.rootKey);
  }
  const value = await params.onProceed();
  if (params.syncAfterProceed !== false) {
    await flushHostUnsavedSummaries(editorStore, syncUnsavedFn);
  }
  return { status: "completed", value };
}

// Runs the shared discard-and-continue barrier, clearing scoped dirty buffers, syncing host summaries, and continuing.
export async function runDiscardAndContinueBarrier<TProceed = void>(
  params: Pick<ContinuationBarrierDeps, "editorStore" | "syncUnsavedFn"> & {
    scope: ContinuationBarrierScope;
    onBeforeProceed?: () => void | Promise<void>;
    onProceed: () => TProceed | Promise<TProceed>;
  },
): Promise<TProceed> {
  const editorStore = params.editorStore ?? useWorkspaceFileEditorStore;
  const syncUnsavedFn = params.syncUnsavedFn ?? syncUnsavedBuffers;

  if (params.scope.kind === "single_tab") {
    await params.onBeforeProceed?.();
    const value = await params.onProceed();
    await flushHostUnsavedSummaries(editorStore, syncUnsavedFn);
    return value;
  }

  if (params.scope.kind === "execution_root") {
    editorStore
      .getState()
      .discardAllDirtyTabs({ rootKey: params.scope.rootKey });
    if (params.scope.closeRootTabs) {
      editorStore.getState().closeExecutionRootTabs(params.scope.rootKey);
    }
    await params.onBeforeProceed?.();
    const value = await params.onProceed();
    await flushHostUnsavedSummaries(editorStore, syncUnsavedFn);
    return value;
  }

  if (params.scope.kind === "workspace") {
    editorStore
      .getState()
      .discardAllDirtyTabs({ workspaceId: params.scope.workspaceId });
    if (params.scope.closeWorkspaceTabs) {
      editorStore.getState().closeWorkspaceTabs(params.scope.workspaceId);
    }
    await params.onBeforeProceed?.();
    const value = await params.onProceed();
    await flushHostUnsavedSummaries(editorStore, syncUnsavedFn);
    return value;
  }

  editorStore.getState().discardAllDirtyTabs();
  // Flush cleared host barrier state before invoking global shutdown or update restart continuations.
  await flushHostUnsavedSummaries(editorStore, syncUnsavedFn);
  await params.onBeforeProceed?.();
  return await params.onProceed();
}
