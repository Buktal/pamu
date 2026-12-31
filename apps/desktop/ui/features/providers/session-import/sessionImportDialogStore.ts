/**
 * Dedicated Zustand store coordinating the Native Session Import wizard dialog:
 * dual entry scoping (workspace-scoped vs global), Provider instance switching, paginated scanning
 * with stale-response sequence protection, multi-select batch import, single-click external-lock
 * clone import (`importAsCopy: true`), three-state report tracking, and sidebar query invalidation.
 */

import type {
  ImportNativeSessionItem,
  ImportNativeSessionsResult,
  NativeSessionImportCandidate,
} from "@pamu/contracts";
import { create, type StoreApi, type UseBoundStore } from "zustand";
import { importNativeSessions, listNativeSessions } from "@/agent/client";
import i18n, { extractErrorMessage } from "@/i18n";
import { appQueryClient } from "@/lib/queryClient";
import {
  ARCHIVED_THREADS_QUERY_KEY,
  THREADS_QUERY_KEY,
  WORKSPACES_QUERY_KEY,
} from "@/state";
import {
  buildBatchImportItems,
  hasImportedThreadsInReport,
  isCandidateDirectlySelectable,
  mergeNativeSessionPages,
  type SessionImportScope,
  type SessionImportTimeRange,
} from "./sessionImportModel";

export interface OpenNativeSessionImportOptions {
  workspaceId?: string | null;
  workspacePath?: string | null;
  instanceId?: string | null;
  defaultScope?: SessionImportScope;
}

export interface SessionImportDialogState {
  open: boolean;
  scopedWorkspaceId: string | null;
  scopedWorkspacePath: string | null;
  scope: SessionImportScope;
  selectedInstanceId: string | null;
  timeRange: SessionImportTimeRange;
  keyword: string;
  sessions: NativeSessionImportCandidate[];
  nextCursor: string | null;
  truncated: boolean;
  loading: boolean;
  loadingMore: boolean;
  loadError: string | null;
  loadMoreError: string | null;
  selectedIds: string[];
  importing: boolean;
  importingCount: number;
  importingCopySessionId: string | null;
  importError: string | null;
  report: ImportNativeSessionsResult | null;
  openDialog: (options?: OpenNativeSessionImportOptions) => void;
  closeDialog: () => void;
  selectInstance: (instanceId: string) => Promise<void>;
  setScope: (scope: SessionImportScope) => Promise<void>;
  setTimeRange: (timeRange: SessionImportTimeRange) => void;
  setKeyword: (keyword: string) => void;
  toggleSelectCandidate: (nativeSessionId: string) => void;
  selectAllCandidates: (nativeSessions: readonly string[]) => void;
  deselectCandidates: (nativeSessions: readonly string[]) => void;
  clearSelection: () => void;
  reload: () => Promise<void>;
  loadMore: () => Promise<void>;
  importSelected: () => Promise<ImportNativeSessionsResult | null>;
  importCandidateAsCopy: (
    candidate: NativeSessionImportCandidate,
  ) => Promise<ImportNativeSessionsResult | null>;
  returnToList: () => Promise<void>;
  reset: () => void;
}

// Invalidates workspace, active-thread, and archived-thread query caches after a native session import.
async function invalidateWorkspaceQueries(): Promise<void> {
  await Promise.all([
    appQueryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
    appQueryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
    appQueryClient.invalidateQueries({
      queryKey: ARCHIVED_THREADS_QUERY_KEY,
    }),
  ]);
}

// Returns the clean idle dialog slice shared across initial mount, close, and unit test reset.
function createIdleSlice(): Pick<
  SessionImportDialogState,
  | "open"
  | "scopedWorkspaceId"
  | "scopedWorkspacePath"
  | "scope"
  | "selectedInstanceId"
  | "timeRange"
  | "keyword"
  | "sessions"
  | "nextCursor"
  | "truncated"
  | "loading"
  | "loadingMore"
  | "loadError"
  | "loadMoreError"
  | "selectedIds"
  | "importing"
  | "importingCount"
  | "importingCopySessionId"
  | "importError"
  | "report"
> {
  return {
    open: false,
    scopedWorkspaceId: null,
    scopedWorkspacePath: null,
    scope: "all",
    selectedInstanceId: null,
    timeRange: "all",
    keyword: "",
    sessions: [],
    nextCursor: null,
    truncated: false,
    loading: false,
    loadingMore: false,
    loadError: null,
    loadMoreError: null,
    selectedIds: [],
    importing: false,
    importingCount: 0,
    importingCopySessionId: null,
    importError: null,
    report: null,
  };
}

// Resolves the `workspacePath` filter argument for `listNativeSessions` based on active scope.
function resolveScanWorkspacePath(
  state: Pick<SessionImportDialogState, "scope" | "scopedWorkspacePath">,
): string | null {
  return state.scope === "current" ? state.scopedWorkspacePath : null;
}

// Executes one paginated scan call with sequence-based stale-response dropping.
async function runScanRequest(params: {
  get: () => SessionImportDialogState;
  set: StoreApi<SessionImportDialogState>["setState"];
  seq: number;
  getLatestSeq: () => number;
  cursor: string | null;
  append: boolean;
}): Promise<void> {
  const { get, set, seq, getLatestSeq, cursor, append } = params;
  const state = get();
  if (!state.selectedInstanceId) return;

  set(
    append
      ? { loadingMore: true, loadMoreError: null }
      : {
          loading: true,
          loadingMore: false,
          loadError: null,
          loadMoreError: null,
          sessions: [],
          nextCursor: null,
          truncated: false,
          selectedIds: [],
        },
  );

  try {
    const result = await listNativeSessions({
      instanceId: state.selectedInstanceId,
      workspacePath: resolveScanWorkspacePath(state),
      cursor,
    });
    if (seq !== getLatestSeq()) return;
    set((prev) => ({
      sessions: append
        ? mergeNativeSessionPages(prev.sessions, result.sessions)
        : result.sessions,
      nextCursor: result.nextCursor,
      truncated: result.truncated,
      loading: false,
      loadingMore: false,
      loadError: null,
      loadMoreError: null,
    }));
  } catch (error) {
    if (seq !== getLatestSeq()) return;
    const message =
      extractErrorMessage(error) ?? i18n.t("sessionImport.loadErrorFallback");
    set(
      append
        ? { loadingMore: false, loadMoreError: message }
        : { loading: false, loadingMore: false, loadError: message },
    );
  }
}

// Executes one batch or single-copy import request and invalidates sidebar queries on any import.
async function runImportItems(params: {
  get: () => SessionImportDialogState;
  set: StoreApi<SessionImportDialogState>["setState"];
  items: ImportNativeSessionItem[];
  copySessionId: string | null;
  getSessionGen: () => number;
}): Promise<ImportNativeSessionsResult | null> {
  const { get, set, items, copySessionId, getSessionGen } = params;
  const state = get();
  if (!state.selectedInstanceId || items.length === 0 || state.importing) {
    return null;
  }

  const expectedSessionGen = getSessionGen();
  set({
    importing: true,
    importingCount: items.length,
    importingCopySessionId: copySessionId,
    importError: null,
  });

  try {
    const result = await importNativeSessions({
      instanceId: state.selectedInstanceId,
      items,
    });
    if (hasImportedThreadsInReport(result)) {
      await invalidateWorkspaceQueries();
    }
    if (getSessionGen() !== expectedSessionGen) return null;
    set({
      importing: false,
      importingCount: 0,
      importingCopySessionId: null,
      importError: null,
      selectedIds: [],
      report: result,
    });
    return result;
  } catch (error) {
    if (getSessionGen() !== expectedSessionGen) return null;
    const message =
      extractErrorMessage(error) ??
      i18n.t("sessionImport.reportImportFailedFallback");
    set({
      importing: false,
      importingCount: 0,
      importingCopySessionId: null,
      importError: message,
    });
    return null;
  }
}

interface SessionImportStoreContext {
  get: () => SessionImportDialogState;
  set: StoreApi<SessionImportDialogState>["setState"];
  nextScanSeq: () => number;
  getLatestSeq: () => number;
  nextSessionGen: () => number;
  getSessionGen: () => number;
}

// Builds dialog open/close, instance/scope switching, and test reset actions.
function buildDialogLifecycleActions(
  ctx: SessionImportStoreContext,
): Pick<
  SessionImportDialogState,
  "openDialog" | "closeDialog" | "selectInstance" | "setScope" | "reset"
> {
  const { get, set, nextScanSeq, getLatestSeq, nextSessionGen } = ctx;
  return {
    // Opens the wizard, pre-scoping to the requested workspace when launched from a workspace menu.
    openDialog: (options = {}) => {
      nextSessionGen();
      nextScanSeq();
      const workspaceId = options.workspaceId ?? null;
      const workspacePath = options.workspacePath ?? null;
      const hasWorkspace = Boolean(workspacePath);
      const initialScope: SessionImportScope =
        options.defaultScope === "all"
          ? "all"
          : hasWorkspace
            ? "current"
            : "all";
      set({
        ...createIdleSlice(),
        open: true,
        scopedWorkspaceId: workspaceId,
        scopedWorkspacePath: workspacePath,
        scope: initialScope,
        selectedInstanceId: options.instanceId ?? null,
      });
    },

    // Closes the wizard unless a batch import request is actively executing.
    closeDialog: () => {
      if (get().importing) return;
      nextSessionGen();
      nextScanSeq();
      set(createIdleSlice());
    },

    // Selects a Provider instance from the left rail and immediately scans its native sessions.
    selectInstance: async (instanceId) => {
      if (get().importing) return;
      const seq = nextScanSeq();
      set({
        selectedInstanceId: instanceId,
        report: null,
        importError: null,
        selectedIds: [],
      });
      await runScanRequest({
        get,
        set,
        seq,
        getLatestSeq,
        cursor: null,
        append: false,
      });
    },

    // Switches between workspace-scoped scanning and global all-directories scanning.
    setScope: async (scope) => {
      const state = get();
      if (state.importing) return;
      if (scope === "current" && !state.scopedWorkspacePath) return;
      if (state.scope === scope) return;
      const seq = nextScanSeq();
      set({ scope, report: null, importError: null, selectedIds: [] });
      await runScanRequest({
        get,
        set,
        seq,
        getLatestSeq,
        cursor: null,
        append: false,
      });
    },

    // Resets all dialog state for deterministic unit test isolation.
    reset: () => {
      nextSessionGen();
      nextScanSeq();
      set(createIdleSlice());
    },
  };
}

// Builds client-side filtering and multi-select candidate actions.
function buildSelectionAndFilterActions(
  ctx: SessionImportStoreContext,
): Pick<
  SessionImportDialogState,
  | "setTimeRange"
  | "setKeyword"
  | "toggleSelectCandidate"
  | "selectAllCandidates"
  | "deselectCandidates"
  | "clearSelection"
> {
  const { get, set } = ctx;
  return {
    // Updates the client-side relative time window filter.
    setTimeRange: (timeRange) => set({ timeRange }),

    // Updates the client-side keyword search query.
    setKeyword: (keyword) => set({ keyword }),

    // Toggles selection membership for one directly selectable candidate row.
    toggleSelectCandidate: (nativeSessionId) => {
      const state = get();
      const target = state.sessions.find(
        (item) => item.nativeSessionId === nativeSessionId,
      );
      if (!target || !isCandidateDirectlySelectable(target)) return;
      const exists = state.selectedIds.includes(nativeSessionId);
      set({
        selectedIds: exists
          ? state.selectedIds.filter((id) => id !== nativeSessionId)
          : [...state.selectedIds, nativeSessionId],
      });
    },

    // Adds the given visible selectable session identifiers into the current multi-selection.
    selectAllCandidates: (nativeSessions) => {
      const state = get();
      const selectableSet = new Set(
        state.sessions
          .filter(isCandidateDirectlySelectable)
          .map((item) => item.nativeSessionId),
      );
      const next = nativeSessions.filter((id) => selectableSet.has(id));
      set({ selectedIds: [...new Set([...state.selectedIds, ...next])] });
    },

    // Removes only the given visible session identifiers, preserving selections hidden by active filters.
    deselectCandidates: (nativeSessions) => {
      const removeSet = new Set(nativeSessions);
      set((prev) => ({
        selectedIds: prev.selectedIds.filter((id) => !removeSet.has(id)),
      }));
    },

    // Clears all selected candidates.
    clearSelection: () => set({ selectedIds: [] }),
  };
}

// Builds pagination, batch import, copy import, and post-report rescan actions.
function buildScanAndImportActions(
  ctx: SessionImportStoreContext,
): Pick<
  SessionImportDialogState,
  | "reload"
  | "loadMore"
  | "importSelected"
  | "importCandidateAsCopy"
  | "returnToList"
> {
  const { get, set, nextScanSeq, getLatestSeq, getSessionGen } = ctx;
  return {
    // Re-runs the first page scan for the active Provider instance and workspace scope.
    reload: async () => {
      if (get().importing || !get().selectedInstanceId) return;
      const seq = nextScanSeq();
      await runScanRequest({
        get,
        set,
        seq,
        getLatestSeq,
        cursor: null,
        append: false,
      });
    },

    // Appends the next cursor page for the active Provider instance without clearing prior rows.
    loadMore: async () => {
      const state = get();
      if (
        state.importing ||
        state.loading ||
        state.loadingMore ||
        !state.nextCursor ||
        !state.selectedInstanceId
      ) {
        return;
      }
      const seq = nextScanSeq();
      await runScanRequest({
        get,
        set,
        seq,
        getLatestSeq,
        cursor: state.nextCursor,
        append: true,
      });
    },

    // Submits all currently selected candidates to `importNativeSessions` and transitions to the report view.
    importSelected: async () => {
      const state = get();
      const items = buildBatchImportItems({
        candidates: state.sessions,
        selectedIds: new Set(state.selectedIds),
        scopedWorkspaceId: state.scopedWorkspaceId,
        scopedWorkspacePath: state.scopedWorkspacePath,
        scope: state.scope,
      });
      return runImportItems({
        get,
        set,
        items,
        copySessionId: null,
        getSessionGen,
      });
    },

    // Imports one externally locked session as an independent cloned copy (`importAsCopy: true`).
    importCandidateAsCopy: async (candidate) => {
      const state = get();
      const item: ImportNativeSessionItem = {
        nativeSessionId: candidate.nativeSessionId,
        workspaceId:
          state.scope === "current" && state.scopedWorkspaceId
            ? state.scopedWorkspaceId
            : null,
        workspacePath:
          candidate.workspacePath ??
          (state.scope === "current" ? state.scopedWorkspacePath : null),
        importAsCopy: true,
      };
      return runImportItems({
        get,
        set,
        items: [item],
        copySessionId: candidate.nativeSessionId,
        getSessionGen,
      });
    },

    // Leaves the three-state report view and rescans the active Provider instance so imported badges update.
    returnToList: async () => {
      if (get().importing) return;
      set({ report: null, importError: null });
      await get().reload();
    },
  };
}

// Creates an isolated Native Session Import dialog store backed by the shared desktop transport facade.
export function createSessionImportDialogStore(): UseBoundStore<
  StoreApi<SessionImportDialogState>
> {
  let scanSeq = 0;
  let sessionGen = 0;

  return create<SessionImportDialogState>((set, get) => {
    const ctx: SessionImportStoreContext = {
      get,
      set,
      nextScanSeq: () => {
        scanSeq += 1;
        return scanSeq;
      },
      getLatestSeq: () => scanSeq,
      nextSessionGen: () => {
        sessionGen += 1;
        return sessionGen;
      },
      getSessionGen: () => sessionGen,
    };
    return {
      ...createIdleSlice(),
      ...buildDialogLifecycleActions(ctx),
      ...buildSelectionAndFilterActions(ctx),
      ...buildScanAndImportActions(ctx),
    };
  });
}

/** Application singleton store backing `<NativeSessionImportDialog />`. */
export const useSessionImportDialogStore = createSessionImportDialogStore();

// Imperative helper opening the Native Session Import wizard from sidebar or settings entry points.
export function openNativeSessionImportDialog(
  options?: OpenNativeSessionImportOptions,
): void {
  useSessionImportDialogStore.getState().openDialog(options);
}
