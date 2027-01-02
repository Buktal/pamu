/**
 * Stateful controller hooks for the workspace sidebar: attention-only filtering,
 * collapse/pagination state, multi-select state machine with Escape & stale-ID convergence,
 * single-thread mutations, and floating batch actions.
 */

import type {
  DeleteThreadOptions,
  ForkThreadTarget,
  HostPlatform,
  Thread,
  ThreadExportFormat,
  Workspace,
} from "@pamu/contracts";
import {
  type MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { isDesktopHost } from "@/agent/shell";
import type { BatchDeleteTarget } from "@/components/thread-dialogs";
import { useProviderInstances } from "@/features/providers/status";
import { useScheduledTasksSubscription } from "@/features/schedules";
import {
  archiveThreadWithUndoToast,
  resolveActiveLogFilePath,
} from "@/features/shell/thread-menu";
import { useThreadExport } from "@/features/threads/export";
import {
  executeForkThread,
  type ForkThreadOptions,
} from "@/features/threads/fork";
import {
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/features/workspace/useWorkspaces";
import {
  archiveWorkspaceThreadsBatch,
  deleteWorkspaceThread,
  deleteWorkspaceThreadsBatch,
  removeWorkspaceFromList,
  renameWorkspaceThread,
  reorderWorkspaceList,
  restoreWorkspaceThreadsBatch,
  setWorkspaceThreadsPinnedBatch,
  toggleThreadPinned,
} from "@/features/workspace/workspaceCommands";
import {
  DEFAULT_VISIBLE_UNPINNED_THREADS,
  groupThreadsByWorkspace,
  SHOW_MORE_THREADS_STEP,
  type WorkspaceThreadGroup,
} from "@/features/workspace/workspaceUtils";
import { isModKeyPressed, useShortcut } from "@/lib/shortcuts";
import {
  appToast,
  useDialogStore,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
  useThreadActivityStore,
} from "@/state";
import type { SidebarBatchBusyAction } from "./SidebarBatchActionBar";
import {
  type PendingWorkspaceRemoval,
  requestRemoveWorkspace,
} from "./SidebarDialogs";
import {
  countAttentionThreads,
  filterAttentionWorkspaceGroups,
  type ThreadActivitySnapshot,
} from "./sidebarAttentionFilter";
import {
  applySidebarThreadClick,
  type BatchSelectionSummary,
  clearSidebarSelection,
  collectVisibleSidebarThreadIds,
  deriveBatchSelectionSummary,
  EMPTY_SIDEBAR_SELECTION,
  reconcileSidebarSelection,
  removeSidebarSelectionIds,
  type SidebarThreadSelectionState,
} from "./sidebarSelectionModel";

// Manages attention-only filtering, per-workspace collapse/pagination maps, and visible ID order.
function useSidebarListFilter(
  allGroups: readonly WorkspaceThreadGroup[],
  activitySnapshot: ThreadActivitySnapshot,
) {
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<Record<string, boolean>>({});
  const [visibleUnpinnedLimits, setVisibleUnpinnedLimits] = useState<
    Record<string, number>
  >({});

  const attentionCount = useMemo(
    () => countAttentionThreads(allGroups, activitySnapshot),
    [activitySnapshot, allGroups],
  );
  const displayedGroups = useMemo(
    () =>
      attentionOnly
        ? filterAttentionWorkspaceGroups(allGroups, activitySnapshot)
        : allGroups,
    [activitySnapshot, allGroups, attentionOnly],
  );
  const orderedVisibleThreadIds = useMemo(
    () =>
      collectVisibleSidebarThreadIds({
        groups: displayedGroups,
        collapsedIds,
        visibleUnpinnedLimits,
        attentionOnly,
      }),
    [attentionOnly, collapsedIds, displayedGroups, visibleUnpinnedLimits],
  );

  const toggleAttentionOnly = useCallback(
    () => setAttentionOnly((prev) => !prev),
    [],
  );
  const clearAttentionOnly = useCallback(() => setAttentionOnly(false), []);
  const toggleWorkspaceCollapsed = useCallback((workspaceId: string) => {
    setCollapsedIds((prev) => ({ ...prev, [workspaceId]: !prev[workspaceId] }));
  }, []);
  const expandWorkspaceGroup = useCallback((workspaceId: string) => {
    setCollapsedIds((prev) =>
      prev[workspaceId] ? { ...prev, [workspaceId]: false } : prev,
    );
  }, []);
  const handleShowMoreThreads = useCallback((workspaceId: string) => {
    setVisibleUnpinnedLimits((prev) => ({
      ...prev,
      [workspaceId]:
        (prev[workspaceId] ?? DEFAULT_VISIBLE_UNPINNED_THREADS) +
        SHOW_MORE_THREADS_STEP,
    }));
  }, []);

  return {
    attentionOnly,
    toggleAttentionOnly,
    clearAttentionOnly,
    attentionCount,
    displayedGroups,
    orderedVisibleThreadIds,
    collapsedIds,
    visibleUnpinnedLimits,
    toggleWorkspaceCollapsed,
    expandWorkspaceGroup,
    handleShowMoreThreads,
  };
}

// Manages multi-selection state, stale-ID convergence, workspace-switch reset, and Escape shortcut.
function useSidebarMultiSelection(params: {
  orderedVisibleThreadIds: readonly string[];
  threadsById: ReadonlyMap<string, Thread>;
  activitySnapshot: ThreadActivitySnapshot;
  activeView: string;
  activeWorkspaceId: string | null;
  activeThreadId: string | null;
  platform: HostPlatform;
  selectThread: (threadId: string, workspaceId: string) => void;
}) {
  const {
    orderedVisibleThreadIds,
    threadsById,
    activitySnapshot,
    activeView,
    activeWorkspaceId,
    activeThreadId,
    platform,
    selectThread,
  } = params;
  const [selection, setSelection] = useState<SidebarThreadSelectionState>(
    EMPTY_SIDEBAR_SELECTION,
  );
  const visibleThreadIdSet = useMemo(
    () => new Set(orderedVisibleThreadIds),
    [orderedVisibleThreadIds],
  );
  const effectiveSelection = useMemo(
    () => reconcileSidebarSelection(selection, visibleThreadIdSet),
    [selection, visibleThreadIdSet],
  );

  // Syncs reconciled state after deleted, archived, collapsed, or filtered threads leave view.
  useEffect(() => {
    if (effectiveSelection !== selection) {
      setSelection(effectiveSelection);
    }
  }, [effectiveSelection, selection]);

  // Clears active multi-selection when switching active workspace or leaving Home view.
  const prevContextRef = useRef({ activeView, activeWorkspaceId });
  useEffect(() => {
    const prev = prevContextRef.current;
    if (
      prev.activeView !== activeView ||
      prev.activeWorkspaceId !== activeWorkspaceId
    ) {
      prevContextRef.current = { activeView, activeWorkspaceId };
      setSelection((current) => clearSidebarSelection(current));
    }
  }, [activeView, activeWorkspaceId]);

  const clearSelection = useCallback(() => {
    setSelection((current) => clearSidebarSelection(current));
  }, []);

  // Registers Escape to clear multi-selection ahead of global view close while yielding to modals.
  useShortcut(
    "close-view",
    () => {
      if (effectiveSelection.selectedIds.length === 0) return false;
      clearSelection();
      return true;
    },
    {
      scope: "thread",
      priority: 25,
      allowWhenModalOpen: false,
      enabled: effectiveSelection.selectedIds.length > 0,
    },
  );

  const multiSelectedThreadIds = useMemo(
    () => new Set(effectiveSelection.selectedIds),
    [effectiveSelection.selectedIds],
  );
  const batchSummary = useMemo(
    () =>
      deriveBatchSelectionSummary(
        effectiveSelection.selectedIds,
        threadsById,
        activitySnapshot,
      ),
    [activitySnapshot, effectiveSelection.selectedIds, threadsById],
  );

  const handleSelectThread = useCallback(
    (
      threadId: string,
      workspaceId: string,
      event?: MouseEvent<HTMLButtonElement>,
    ) => {
      const modifiers = {
        shiftKey: Boolean(event?.shiftKey),
        modKey: event ? isModKeyPressed(event, platform) : false,
      };
      if (!modifiers.shiftKey && !modifiers.modKey) {
        setSelection((current) => clearSidebarSelection(current));
        selectThread(threadId, workspaceId);
        return;
      }
      const activeId = activeView === "home" ? activeThreadId : null;
      setSelection((current) => {
        const reconciled = reconcileSidebarSelection(
          current,
          visibleThreadIdSet,
        );
        return applySidebarThreadClick(reconciled, {
          threadId,
          orderedVisibleIds: orderedVisibleThreadIds,
          activeThreadId: activeId,
          modifiers,
        }).selection;
      });
    },
    [
      activeThreadId,
      activeView,
      orderedVisibleThreadIds,
      platform,
      selectThread,
      visibleThreadIdSet,
    ],
  );

  return {
    multiSelectedThreadIds,
    batchSummary,
    setSelection,
    clearSelection,
    handleSelectThread,
  };
}

// Manages floating bottom batch actions (Archive, Pin/Unpin, Mark read, confirmed Delete).
function useSidebarBatchActions(params: {
  batchSummary: BatchSelectionSummary;
  threadsById: ReadonlyMap<string, Thread>;
  setSelection: React.Dispatch<
    React.SetStateAction<SidebarThreadSelectionState>
  >;
  clearSelection: () => void;
}) {
  const { batchSummary, threadsById, setSelection, clearSelection } = params;
  const { t } = useTranslation();
  const [batchBusyAction, setBatchBusyAction] =
    useState<SidebarBatchBusyAction>(null);
  const [pendingBatchDelete, setPendingBatchDelete] =
    useState<BatchDeleteTarget | null>(null);

  const handleBatchArchive = useCallback(async () => {
    if (
      batchBusyAction !== null ||
      batchSummary.archivableThreads.length === 0
    ) {
      return;
    }
    setBatchBusyAction("archive");
    try {
      const { archivedThreads } = await archiveWorkspaceThreadsBatch(
        batchSummary.archivableThreads,
      );
      if (archivedThreads.length > 0) {
        const archivedIds = archivedThreads.map((thread) => thread.id);
        setSelection((current) =>
          removeSidebarSelectionIds(current, new Set(archivedIds)),
        );
        appToast.info(
          t("sidebar.batchArchivedToast", { count: archivedThreads.length }),
          {
            action: {
              label: t("sidebar.undoArchiveAction"),
              onClick: () => {
                void restoreWorkspaceThreadsBatch(archivedIds);
              },
            },
          },
        );
      }
    } finally {
      setBatchBusyAction(null);
    }
  }, [batchBusyAction, batchSummary.archivableThreads, setSelection, t]);

  const handleBatchTogglePin = useCallback(async () => {
    if (batchBusyAction !== null || batchSummary.count === 0) return;
    const targetIds = batchSummary.selectedThreads
      .filter(
        (thread) => (thread.pinnedAt !== null) !== batchSummary.nextPinned,
      )
      .map((thread) => thread.id);
    if (targetIds.length === 0) {
      clearSelection();
      return;
    }
    setBatchBusyAction("pin");
    try {
      const { succeededIds, failedIds } = await setWorkspaceThreadsPinnedBatch(
        targetIds,
        batchSummary.nextPinned,
      );
      if (failedIds.length === 0) {
        clearSelection();
      } else if (succeededIds.length > 0) {
        setSelection((current) =>
          removeSidebarSelectionIds(current, new Set(succeededIds)),
        );
      }
    } finally {
      setBatchBusyAction(null);
    }
  }, [batchBusyAction, batchSummary, clearSelection, setSelection]);

  const handleBatchMarkRead = useCallback(() => {
    if (batchBusyAction !== null || batchSummary.unreadThreadIds.length === 0) {
      return;
    }
    useThreadActivityStore
      .getState()
      .markThreadsViewed(batchSummary.unreadThreadIds);
    clearSelection();
  }, [batchBusyAction, batchSummary.unreadThreadIds, clearSelection]);

  const handleRequestBatchDelete = useCallback(() => {
    if (batchBusyAction !== null || batchSummary.count === 0) return;
    setPendingBatchDelete({
      title: t("sidebar.batchDeleteTargetTitle", { count: batchSummary.count }),
      threadIds: batchSummary.selectedThreads.map((thread) => thread.id),
    });
  }, [batchBusyAction, batchSummary, t]);

  const handleConfirmBatchDelete = useCallback(
    async (threadIds: string[]): Promise<boolean> => {
      const targets = threadIds
        .map((id) => threadsById.get(id))
        .filter((thread): thread is Thread => thread !== undefined);
      if (targets.length === 0) {
        clearSelection();
        return true;
      }
      setBatchBusyAction("delete");
      try {
        const { deletedIds } = await deleteWorkspaceThreadsBatch(targets);
        if (deletedIds.length > 0) {
          setSelection((current) =>
            removeSidebarSelectionIds(current, new Set(deletedIds)),
          );
        }
        return deletedIds.length > 0;
      } finally {
        setBatchBusyAction(null);
      }
    },
    [clearSelection, setSelection, threadsById],
  );

  return {
    batchBusyAction,
    pendingBatchDelete,
    closeBatchDelete: useCallback(() => setPendingBatchDelete(null), []),
    handleBatchArchive,
    handleBatchTogglePin,
    handleBatchMarkRead,
    handleRequestBatchDelete,
    handleConfirmBatchDelete,
  };
}

// Manages single-thread and workspace sidebar CRUD mutations and dialog staging.
function useSidebarThreadMutations(params: {
  expandWorkspaceGroup: (workspaceId: string) => void;
  clearSelection: () => void;
  startNewThread: (workspaceId?: string | null) => void;
  runExport: (thread: Thread, format: ThreadExportFormat) => Promise<unknown>;
}) {
  const { expandWorkspaceGroup, clearSelection, startNewThread, runExport } =
    params;
  const [forkingThreadId, setForkingThreadId] = useState<string | null>(null);
  const [pendingDeleteThread, setPendingDeleteThread] = useState<Thread | null>(
    null,
  );
  const [pendingRemoveWorkspace, setPendingRemoveWorkspace] =
    useState<PendingWorkspaceRemoval | null>(null);

  const handleRequestRemoveWorkspace = useCallback((workspace: Workspace) => {
    void requestRemoveWorkspace(workspace, setPendingRemoveWorkspace);
  }, []);

  const handleConfirmRemoveWorkspace = useCallback(
    async (workspace: Workspace): Promise<boolean> =>
      removeWorkspaceFromList(workspace.id),
    [],
  );

  const handleQuickNewThread = useCallback(
    (workspace: Workspace) => {
      expandWorkspaceGroup(workspace.id);
      clearSelection();
      startNewThread(workspace.id);
    },
    [clearSelection, expandWorkspaceGroup, startNewThread],
  );

  const handleReorderWorkspaces = useCallback((nextIds: string[]) => {
    void reorderWorkspaceList(nextIds);
  }, []);

  const handleRenameThread = useCallback(
    async (thread: Thread, title: string): Promise<boolean> => {
      const updated = await renameWorkspaceThread(thread.id, title);
      return updated !== null;
    },
    [],
  );

  const handleForkThread = useCallback(
    async (
      thread: Thread,
      target: ForkThreadTarget,
      options?: ForkThreadOptions,
    ): Promise<void> => {
      if (forkingThreadId !== null) return;
      setForkingThreadId(thread.id);
      try {
        await executeForkThread({
          sourceThreadId: thread.id,
          target,
          carryUncommittedChanges: options?.carryUncommittedChanges,
        });
      } finally {
        setForkingThreadId((current) =>
          current === thread.id ? null : current,
        );
      }
    },
    [forkingThreadId],
  );

  const handleTogglePinThread = useCallback(
    async (thread: Thread, pinned: boolean): Promise<void> => {
      await toggleThreadPinned(thread.id, pinned);
    },
    [],
  );

  const handleArchiveThread = useCallback(
    async (thread: Thread): Promise<void> => {
      await archiveThreadWithUndoToast(thread);
    },
    [],
  );

  const handleExportThread = useCallback(
    (thread: Thread, format: ThreadExportFormat) => {
      void runExport(thread, format);
    },
    [runExport],
  );

  const handleConfirmDeleteThread = useCallback(
    async (thread: Thread, options?: DeleteThreadOptions): Promise<boolean> => {
      const result = await deleteWorkspaceThread(thread, { options });
      return result !== null;
    },
    [],
  );

  return {
    forkingThreadId,
    pendingDeleteThread,
    setPendingDeleteThread,
    pendingRemoveWorkspace,
    closeRemoveWorkspace: useCallback(
      () => setPendingRemoveWorkspace(null),
      [],
    ),
    handleRequestRemoveWorkspace,
    handleConfirmRemoveWorkspace,
    handleQuickNewThread,
    handleReorderWorkspaces,
    handleRenameThread,
    handleForkThread,
    handleTogglePinThread,
    handleArchiveThread,
    handleExportThread,
    handleConfirmDeleteThread,
  };
}

// Reads sidebar shell stores and live thread-activity fields using snapshot-stable selectors.
function useSidebarStoreSelectors() {
  const { i18n } = useTranslation();
  const hostInfo = useSettingsStore((state) => state.hostInfo);
  const theme = useSettingsStore((state) => state.settings.theme);
  const shortcutOverrides = useSettingsStore(
    (state) => state.settings.shortcutOverrides,
  );
  const setTheme = useSettingsStore((state) => state.setTheme);
  const activeView = useNavigationStore((state) => state.activeView);
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);
  const setActiveView = useNavigationStore((state) => state.setActiveView);
  const openSchedules = useNavigationStore((state) => state.openSchedules);
  const selectThread = useNavigationStore((state) => state.selectThread);
  const startNewThread = useNavigationStore((state) => state.startNewThread);
  const commandPaletteOpen = useDialogStore(
    (state) => state.commandPaletteOpen,
  );
  const setCommandPaletteOpen = useDialogStore(
    (state) => state.setCommandPaletteOpen,
  );
  const sidebarOpen = useLayoutStore((state) => state.sidebarOpen);
  const toggleSidebar = useLayoutStore((state) => state.toggleSidebar);

  // Subscribe to individual stable record fields to satisfy React 19 snapshot stability.
  const runningThreadIds = useThreadActivityStore(
    (state) => state.runningThreadIds,
  );
  const pendingApprovalThreadIds = useThreadActivityStore(
    (state) => state.pendingApprovalThreadIds,
  );
  const pendingSideChatApprovalByThreadId = useThreadActivityStore(
    (state) => state.pendingSideChatApprovalByThreadId,
  );
  const unreadOutcomeByThreadId = useThreadActivityStore(
    (state) => state.unreadOutcomeByThreadId,
  );
  const activitySnapshot = useMemo<ThreadActivitySnapshot>(
    () => ({
      runningThreadIds,
      pendingApprovalThreadIds,
      pendingSideChatApprovalByThreadId,
      unreadOutcomeByThreadId,
    }),
    [
      pendingApprovalThreadIds,
      pendingSideChatApprovalByThreadId,
      runningThreadIds,
      unreadOutcomeByThreadId,
    ],
  );

  return {
    locale: i18n.language,
    platform: hostInfo.platform,
    logFilePath: resolveActiveLogFilePath(hostInfo.logDir),
    theme,
    shortcutOverrides,
    setTheme,
    activeView,
    activeWorkspaceId,
    activeThreadId,
    setActiveView,
    openSchedules,
    selectThread,
    startNewThread,
    commandPaletteOpen,
    setCommandPaletteOpen,
    sidebarOpen,
    toggleSidebar,
    activitySnapshot,
  };
}

// Composes all sidebar queries, stores, filtering, selection, and mutation handlers for `Sidebar`.
export function useSidebarController() {
  const stores = useSidebarStoreSelectors();
  const { exportingThreadId, runExport } = useThreadExport();
  const { instances } = useProviderInstances();
  const availableInstanceIds = useMemo(
    () => new Set(instances.map((entry) => entry.instance.id)),
    [instances],
  );
  const {
    workspaces,
    isLoading: workspacesLoading,
    isError: workspacesError,
    refetch: refetchWorkspaces,
  } = useWorkspacesQuery();
  const {
    threads,
    isLoading: threadsLoading,
    isError: threadsError,
    refetch: refetchThreads,
  } = useThreadsQuery();
  const hostActionsAvailable = isDesktopHost();
  useScheduledTasksSubscription(hostActionsAvailable);

  const grouped = useMemo(
    () => groupThreadsByWorkspace(workspaces, threads, ""),
    [threads, workspaces],
  );
  const threadsById = useMemo(
    () => new Map(threads.map((thread) => [thread.id, thread])),
    [threads],
  );

  const filter = useSidebarListFilter(grouped.groups, stores.activitySnapshot);
  const selection = useSidebarMultiSelection({
    orderedVisibleThreadIds: filter.orderedVisibleThreadIds,
    threadsById,
    activitySnapshot: stores.activitySnapshot,
    activeView: stores.activeView,
    activeWorkspaceId: stores.activeWorkspaceId,
    activeThreadId: stores.activeThreadId,
    platform: stores.platform,
    selectThread: stores.selectThread,
  });
  const batch = useSidebarBatchActions({
    batchSummary: selection.batchSummary,
    threadsById,
    setSelection: selection.setSelection,
    clearSelection: selection.clearSelection,
  });
  const mutations = useSidebarThreadMutations({
    expandWorkspaceGroup: filter.expandWorkspaceGroup,
    clearSelection: selection.clearSelection,
    startNewThread: stores.startNewThread,
    runExport,
  });

  return {
    ...stores,
    exportingThreadId,
    availableInstanceIds,
    hostActionsAvailable,
    hasWorkspaces: grouped.groups.length > 0,
    workspacesLoading,
    threadsLoading,
    workspacesError,
    threadsError,
    refetchWorkspaces,
    refetchThreads,
    ...filter,
    ...selection,
    ...batch,
    ...mutations,
  };
}
