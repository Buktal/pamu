/**
 * Dedicated Zustand store coordinating the Native Session Import wizard dialog:
 * dual entry scoping (workspace-scoped vs global), Provider instance switching, paginated scanning
 * with stale-response sequence protection, multi-select batch import, single-click external-lock
 * clone import (`importAsCopy: true`), three-state report tracking, and sidebar query invalidation.
 */

import type {
  ImportNativeSessionItem,
  ImportNativeSessionsRequest,
  ImportNativeSessionsResult,
  ListNativeSessionsRequest,
  ListNativeSessionsResult,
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

export interface SessionImportDialogDeps {
  listNativeSessions: (
    request: ListNativeSessionsRequest,
  ) => Promise<ListNativeSessionsResult>;
  importNativeSessions: (
    request: ImportNativeSessionsRequest,
  ) => Promise<ImportNativeSessionsResult>;
  invalidateWorkspaceQueries: () => Promise<void>;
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
  toggleSelectCandidate: (nativeSession: string) => void;
  selectAllCandidates: (nativeSessions: readonly string[]) => void;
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

const defaultDeps: SessionImportDialogDeps = {
  listNativeSessions,
  importNativeSessions,
  invalidateWorkspaceQueries: async () => {
    await Promise.all([
      appQueryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
      appQueryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
      appQueryClient.invalidateQueries({
        queryKey: ARCHIVED_THREADS_QUERY_KEY,
      }),
    ]);
  },
};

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
  deps: SessionImportDialogDeps;
  get: () => SessionImportDialogState;
  set: StoreApi<SessionImportDialogState>["setState"];
  seq: number;
  getLatestSeq: () => number;
  cursor: string | null;
  append: boolean;
}): Promise<void> {
  const { deps, get, set, seq, getLatestSeq, cursor, append } = params;
  const state = get();
  if (!state.selectedInstanceId) return;

  set(
    append
      ? { loadingMore: true, loadError: null }
      : {
          loading: true,
          loadingMore: false,
          loadError: null,
          sessions: [],
          nextCursor: null,
          truncated: false,
          selectedIds: [],
        },
  );

  try {
    const result = await deps.listNativeSessions({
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
    }));
  } catch (error) {
    if (seq !== getLatestSeq()) return;
    set({
      loading: false,
      loadingMore: false,
      loadError:
        extractErrorMessage(error) ?? i18n.t("sessionImport.loadErrorFallback"),
    });
  }
}

// Executes one batch or single-copy import request and invalidates sidebar queries on any import.
async function runImportItems(params: {
  deps: SessionImportDialogDeps;
  get: () => SessionImportDialogState;
  set: StoreApi<SessionImportDialogState>["setState"];
  items: ImportNativeSessionItem[];
  copySessionId: string | null;
}): Promise<ImportNativeSessionsResult | null> {
  const { deps, get, set, items, copySessionId } = params;
  const state = get();
  if (!state.selectedInstanceId || items.length === 0 || state.importing) {
    return null;
  }

  set({
    importing: true,
    importingCount: items.length,
    importingCopySessionId: copySessionId,
    importError: null,
  });

  try {
    const result = await deps.importNativeSessions({
      instanceId: state.selectedInstanceId,
      items,
    });
    if (hasImportedThreadsInReport(result)) {
      await deps.invalidateWorkspaceQueries();
    }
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
  deps: SessionImportDialogDeps;
  get: () => SessionImportDialogState;
  set: StoreApi<SessionImportDialogState>["setState"];
  nextScanSeq: () => number;
  getLatestSeq: () => number;
}

// Builds dialog open/close, instance/scope switching, and test reset actions.
function buildDialogLifecycleActions(
  ctx: SessionImportStoreContext,
): Pick<
  SessionImportDialogState,
  "openDialog" | "closeDialog" | "selectInstance" | "setScope" | "reset"
> {
  const { deps, get, set, nextScanSeq, getLatestSeq } = ctx;
  return {
    // Opens the wizard, pre-scoping to the requested workspace when launched from a workspace menu.
    openDialog: (options = {}) => {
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
        deps,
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
        deps,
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
  | "clearSelection"
> {
  const { get, set } = ctx;
  return {
    // Updates the client-side relative time window filter.
    setTimeRange: (timeRange) => set({ timeRange }),

    // Updates the client-side keyword search query.
    setKeyword: (keyword) => set({ keyword }),

    // Toggles selection membership for one directly selectable candidate row.
    toggleSelectCandidate: (nativeSession) => {
      const state = get();
      const target = state.sessions.find(
        (item) => item.nativeSession === nativeSession,
      );
      if (!target || !isCandidateDirectlySelectable(target)) return;
      const exists = state.selectedIds.includes(nativeSession);
      set({
        selectedIds: exists
          ? state.selectedIds.filter((id) => id !== nativeSession)
          : [...state.selectedIds, nativeSession],
      });
    },

    // Replaces the current multi-selection with the given visible selectable session identifiers.
    selectAllCandidates: (nativeSessions) => {
      const state = get();
      const selectableSet = new Set(
        state.sessions
          .filter(isCandidateDirectlySelectable)
          .map((item) => item.nativeSession),
      );
      const next = nativeSessions.filter((id) => selectableSet.has(id));
      set({ selectedIds: [...new Set(next)] });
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
  const { deps, get, set, nextScanSeq, getLatestSeq } = ctx;
  return {
    // Re-runs the first page scan for the active Provider instance and workspace scope.
    reload: async () => {
      if (get().importing || !get().selectedInstanceId) return;
      const seq = nextScanSeq();
      await runScanRequest({
        deps,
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
        deps,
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
        deps,
        get,
        set,
        items,
        copySessionId: null,
      });
    },

    // Imports one externally locked session as an independent cloned copy (`importAsCopy: true`).
    importCandidateAsCopy: async (candidate) => {
      const state = get();
      const item: ImportNativeSessionItem = {
        nativeSession: candidate.nativeSession,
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
        deps,
        get,
        set,
        items: [item],
        copySessionId: candidate.nativeSession,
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

// Creates an isolated Native Session Import dialog store with injectable transport and cache seams.
export function createSessionImportDialogStore(
  deps: SessionImportDialogDeps = defaultDeps,
): UseBoundStore<StoreApi<SessionImportDialogState>> {
  let scanSeq = 0;

  return create<SessionImportDialogState>((set, get) => {
    const ctx: SessionImportStoreContext = {
      deps,
      get,
      set,
      nextScanSeq: () => {
        scanSeq += 1;
        return scanSeq;
      },
      getLatestSeq: () => scanSeq,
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
