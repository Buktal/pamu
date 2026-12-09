/**
 * Independent per-execution-root Zustand store managing multi-file tabs, collapsible file tree state,
 * CodeMirror 6 edit buffers, 16-tab clean LRU eviction per execution root, 16 MiB total dirty buffer
 * budget per execution root, single-file ordered saving, and external disk synchronization.
 */
import { create, type StoreApi, type UseBoundStore } from "zustand";
import { readWorkspaceFilePreview, writeWorkspaceFile } from "@/agent/client";
import {
  buildExecutionRootKey,
  normalizeExecutionRootPathKey,
  normalizeWorktreePath,
} from "@/lib/executionRoot";
import { normalizeRelativePath } from "../file-tree/fileTreeModel";
import {
  clearAllCodeMirrorBuffers,
  clearCodeMirrorBuffer,
  clearExecutionRootCodeMirrorBuffers,
} from "./codeMirrorBufferRegistry";
import { createFileEditorActions } from "./fileEditorActions";
import {
  areEditorContentsEquivalent,
  type EditorDirtyScope,
  type EnterEditModeOutcome,
  type ExitEditModeOutcome,
  type FailedEditorSaveTarget,
  type FileEditorNotice,
  getFileEditEligibility,
  MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_EXECUTION_ROOT,
  MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT,
  measureUtf8ByteLength,
  type OpenFileTabOutcome,
  type OpenFileTabParams,
  type SaveAllDirtyTabsOutcome,
  type SaveFileTabOutcome,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileEditorStoreState,
  type WorkspaceFileEditorTransport,
  type WorkspaceFileTabState,
} from "./fileEditorModel";
import {
  applyDismissSaveErrorToTab,
  applyDraftContentToTab,
  applyEnterEditModeToTab,
  computeClosedFileTabSlice,
  createInitialTab,
  deriveUnsavedFileSummaries,
  EMPTY_WORKSPACE_FILE_EDITOR_SLICE,
  findLruCleanTabToEvict,
  getExecutionRootFileEditorSlice,
  sumDirtyBytes,
} from "./fileEditorTransitions";
import { WorkspaceFileSaveQueue } from "./fileSaveQueue";

export {
  type EditorDirtyScope,
  EMPTY_WORKSPACE_FILE_EDITOR_SLICE,
  type EnterEditModeOutcome,
  type ExitEditModeOutcome,
  type FailedEditorSaveTarget,
  getExecutionRootFileEditorSlice,
  type OpenFileTabOutcome,
  type OpenFileTabParams,
  type SaveAllDirtyTabsOutcome,
  type SaveFileTabOutcome,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileEditorStoreState,
  type WorkspaceFileEditorTransport,
};

const FILE_TREE_COLLAPSED_STORAGE_KEY = "pamu.fileTreeCollapsed.v1";

const defaultTransport: WorkspaceFileEditorTransport = {
  readWorkspaceFilePreview,
  writeWorkspaceFile,
};

// Builds the shared 16 MiB dirty-buffer capacity notice payload.
function createDirtyBudgetExceededNotice(): FileEditorNotice {
  return {
    kind: "dirty_budget_exceeded",
    messageKey: "files.editorDirtyBudgetExceededNotice",
    params: { maxMiB: 16 },
  };
}

// Reads the persisted file-tree collapsed preference from WebView localStorage safely.
export function loadPersistedFileTreeCollapsed(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.localStorage === "undefined"
  ) {
    return false;
  }
  try {
    return window.localStorage.getItem(FILE_TREE_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

// Persists the file-tree collapsed preference to WebView localStorage without throwing in sandboxed runtimes.
function savePersistedFileTreeCollapsed(collapsed: boolean): void {
  if (
    typeof window === "undefined" ||
    typeof window.localStorage === "undefined"
  ) {
    return;
  }
  try {
    window.localStorage.setItem(
      FILE_TREE_COLLAPSED_STORAGE_KEY,
      collapsed ? "1" : "0",
    );
  } catch {
    // Ignore storage quota or private-mode errors cleanly.
  }
}

// Builds a composite lookup key for per-file request generations and save queues.
function fileKey(rootKey: string, relativePath: string): string {
  return `${rootKey}\0${relativePath}`;
}

// Resolves canonical execution-root metadata from an `openFileTab` parameter payload.
function resolveOpenTabRootMeta(params: OpenFileTabParams) {
  const worktreePath = normalizeWorktreePath(params.worktreePath);
  const rootKey =
    params.rootKey ?? buildExecutionRootKey(params.workspaceId, worktreePath);
  const executionPath =
    params.executionPath ?? worktreePath ?? params.workspacePath ?? null;
  const executionRootKey = params.executionRootKey?.trim()
    ? normalizeExecutionRootPathKey(params.executionRootKey)
    : executionPath
      ? normalizeExecutionRootPathKey(executionPath)
      : "";
  return {
    rootKey,
    workspaceId: params.workspaceId,
    worktreePath,
    executionRootKey,
    workspaceName: params.workspaceName ?? null,
    workspacePath: params.workspacePath ?? null,
    executionPath,
  };
}

// Builds a testable per-execution-root multi-file editor store backed by an injectable transport.
export function createWorkspaceFileEditorStore(
  transport: WorkspaceFileEditorTransport = defaultTransport,
  initialState?: Partial<
    Pick<WorkspaceFileEditorStoreState, "fileTreeCollapsed" | "byRoot">
  >,
): UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>> {
  let accessClock = 0;
  const previewLoadGen = new Map<string, number>();
  const saveQueue = new WorkspaceFileSaveQueue<SaveFileTabOutcome>();

  // Advances the monotonic access clock used for deterministic LRU clean-tab eviction.
  const tickAccess = () => {
    accessClock += 1;
    return accessClock;
  };

  return create<WorkspaceFileEditorStoreState>((set, get) => {
    // Updates one execution-root slice immutably without affecting sibling worktrees or workspaces.
    const updateSlice = (
      rootKey: string,
      updater: (slice: WorkspaceFileEditorSlice) => WorkspaceFileEditorSlice,
    ) => {
      set((state) => {
        const current = state.byRoot[rootKey] ?? {
          ...EMPTY_WORKSPACE_FILE_EDITOR_SLICE,
          rootKey,
        };
        return {
          byRoot: {
            ...state.byRoot,
            [rootKey]: updater(current),
          },
        };
      });
    };

    // Updates a single tab inside an execution-root slice and disposes cached CodeMirror state whenever `editorResetNonce` advances.
    const updateTab = (
      rootKey: string,
      relativePath: string,
      updater: (tab: WorkspaceFileTabState) => WorkspaceFileTabState,
    ) => {
      let shouldClearCodeMirror = false;
      updateSlice(rootKey, (slice) => {
        const idx = slice.tabs.findIndex(
          (tab) => tab.relativePath === relativePath,
        );
        if (idx === -1) return slice;
        const existing = slice.tabs[idx];
        if (!existing) return slice;
        const nextTab = updater(existing);
        if (nextTab === existing) return slice;
        if (nextTab.editorResetNonce !== existing.editorResetNonce) {
          shouldClearCodeMirror = true;
        }
        const nextTabs = slice.tabs.slice();
        nextTabs[idx] = nextTab;
        return { ...slice, tabs: nextTabs };
      });
      if (shouldClearCodeMirror) {
        clearCodeMirrorBuffer(rootKey, relativePath);
      }
    };

    const { loadTabPreview, ...lifecycleActions } = createFileEditorActions({
      transport,
      previewLoadGen,
      saveQueue,
      fileKey,
      getByRoot: () => get().byRoot,
      updateSlice,
      updateTab,
    });

    // Clears cached CodeMirror buffers and preview load generations for one execution root.
    const purgeRootRuntimeCaches = (rootKey: string) => {
      clearExecutionRootCodeMirrorBuffers(rootKey);
      const prefix = `${rootKey}\0`;
      for (const key of [...previewLoadGen.keys()]) {
        if (key.startsWith(prefix)) previewLoadGen.delete(key);
      }
    };

    return {
      fileTreeCollapsed:
        initialState?.fileTreeCollapsed ?? loadPersistedFileTreeCollapsed(),
      byRoot: initialState?.byRoot ?? {},

      // Toggles whether the workspace file tree panel is collapsed so the editor can take full width.
      toggleFileTreeCollapsed: () => {
        const next = !get().fileTreeCollapsed;
        savePersistedFileTreeCollapsed(next);
        set({ fileTreeCollapsed: next });
      },

      // Explicitly sets whether the workspace file tree panel is collapsed and persists the preference.
      setFileTreeCollapsed: (collapsed) => {
        savePersistedFileTreeCollapsed(collapsed);
        set({ fileTreeCollapsed: collapsed });
      },

      // Records the latest execution-root identity and paths for summaries and error sanitization.
      setExecutionRootMetadata: (root) => {
        updateSlice(root.rootKey, (slice) => ({
          ...slice,
          rootKey: root.rootKey,
          workspaceId: root.workspaceId,
          worktreePath: normalizeWorktreePath(root.worktreePath),
          executionRootKey: root.executionRootKey || slice.executionRootKey,
          workspaceName:
            root.workspaceName !== undefined
              ? root.workspaceName
              : slice.workspaceName,
          workspacePath:
            root.workspacePath !== undefined
              ? root.workspacePath
              : slice.workspacePath,
          executionPath:
            root.executionPath !== undefined
              ? root.executionPath
              : slice.executionPath,
        }));
      },

      // Opens or activates one file tab while enforcing the per-execution-root 16-tab cap via LRU clean-tab eviction.
      openFileTab: async (params) => {
        const meta = resolveOpenTabRootMeta(params);
        const { rootKey } = meta;
        const relativePath = normalizeRelativePath(params.relativePath);
        const now = tickAccess();
        const currentSlice = getExecutionRootFileEditorSlice(
          get().byRoot,
          rootKey,
        );
        const existing = currentSlice.tabs.find(
          (tab) => tab.relativePath === relativePath,
        );

        if (existing) {
          updateSlice(rootKey, (slice) => ({
            ...slice,
            rootKey,
            workspaceId: meta.workspaceId,
            worktreePath: meta.worktreePath,
            executionRootKey: meta.executionRootKey || slice.executionRootKey,
            workspaceName: meta.workspaceName ?? slice.workspaceName,
            workspacePath: meta.workspacePath ?? slice.workspacePath,
            executionPath: meta.executionPath ?? slice.executionPath,
            activeTabPath: relativePath,
            notice: null,
            tabs: slice.tabs.map((tab) =>
              tab.relativePath === relativePath
                ? { ...tab, lastAccessedAt: now }
                : tab,
            ),
          }));
          if (!existing.preview && !existing.loading) {
            await loadTabPreview(rootKey, relativePath, {
              silent: false,
              preserveViewMode: false,
            });
          }
          return { opened: true, relativePath };
        }

        let evictedPath: string | undefined;
        if (currentSlice.tabs.length >= MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT) {
          const lruCandidate = findLruCleanTabToEvict(currentSlice.tabs);
          if (!lruCandidate) {
            updateSlice(rootKey, (slice) => ({
              ...slice,
              rootKey,
              workspaceId: meta.workspaceId,
              worktreePath: meta.worktreePath,
              executionRootKey: meta.executionRootKey || slice.executionRootKey,
              workspaceName: meta.workspaceName ?? slice.workspaceName,
              workspacePath: meta.workspacePath ?? slice.workspacePath,
              executionPath: meta.executionPath ?? slice.executionPath,
              notice: {
                kind: "all_tabs_dirty",
                messageKey: "files.editorAllTabsDirtyNotice",
                params: { maxTabs: MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT },
              },
            }));
            return { opened: false, reason: "all_tabs_dirty" };
          }
          evictedPath = lruCandidate.relativePath;
          clearCodeMirrorBuffer(rootKey, evictedPath);
          previewLoadGen.delete(fileKey(rootKey, evictedPath));
        }

        const newTab = createInitialTab(relativePath, now);
        updateSlice(rootKey, (slice) => ({
          ...slice,
          rootKey,
          workspaceId: meta.workspaceId,
          worktreePath: meta.worktreePath,
          executionRootKey: meta.executionRootKey || slice.executionRootKey,
          workspaceName: meta.workspaceName ?? slice.workspaceName,
          workspacePath: meta.workspacePath ?? slice.workspacePath,
          executionPath: meta.executionPath ?? slice.executionPath,
          activeTabPath: relativePath,
          notice: null,
          tabs: [
            ...slice.tabs.filter((tab) => tab.relativePath !== evictedPath),
            newTab,
          ],
        }));

        await loadTabPreview(rootKey, relativePath, {
          silent: false,
          preserveViewMode: false,
        });
        return { opened: true, relativePath, evictedPath };
      },

      // Activates an existing open tab inside `rootKey` and refreshes its LRU timestamp.
      selectTab: (rootKey, rawPath) => {
        const relativePath = normalizeRelativePath(rawPath);
        const now = tickAccess();
        updateSlice(rootKey, (slice) => {
          if (!slice.tabs.some((tab) => tab.relativePath === relativePath)) {
            return slice;
          }
          return {
            ...slice,
            activeTabPath: relativePath,
            notice: null,
            tabs: slice.tabs.map((tab) =>
              tab.relativePath === relativePath
                ? { ...tab, lastAccessedAt: now }
                : tab,
            ),
          };
        });
      },

      // Unconditionally closes one open tab, disposes its cached CodeMirror buffer, and focuses the nearest tab.
      closeTab: (rootKey, rawPath) => {
        const relativePath = normalizeRelativePath(rawPath);
        clearCodeMirrorBuffer(rootKey, relativePath);
        previewLoadGen.delete(fileKey(rootKey, relativePath));
        updateSlice(rootKey, (slice) =>
          computeClosedFileTabSlice(slice, relativePath),
        );
      },

      // Closes all open tabs and disposes cached CodeMirror buffers for a single execution root.
      closeExecutionRootTabs: (rootKey) => {
        purgeRootRuntimeCaches(rootKey);
        set((state) => {
          if (!(rootKey in state.byRoot)) return state;
          const next = { ...state.byRoot };
          delete next[rootKey];
          return { byRoot: next };
        });
      },

      // Closes all open tabs and disposes cached CodeMirror buffers across every execution root of `workspaceId`.
      closeWorkspaceTabs: (workspaceId) => {
        const currentByRoot = get().byRoot;
        const matchingKeys = Object.keys(currentByRoot).filter(
          (key) => currentByRoot[key]?.workspaceId === workspaceId,
        );
        if (matchingKeys.length === 0) return;
        for (const key of matchingKeys) {
          purgeRootRuntimeCaches(key);
        }
        set((state) => {
          const next = { ...state.byRoot };
          let mutated = false;
          for (const key of matchingKeys) {
            if (key in next) {
              delete next[key];
              mutated = true;
            }
          }
          return mutated ? { byRoot: next } : state;
        });
      },

      // Switches rendered vs source preview mode for Markdown or safe SVG tabs.
      setTabViewMode: (rootKey, rawPath, viewMode) => {
        updateTab(rootKey, normalizeRelativePath(rawPath), (tab) => ({
          ...tab,
          viewMode,
        }));
      },

      // Toggles soft line wrapping for one tab across both read-only CodeView and CodeMirror 6.
      toggleTabWrapLines: (rootKey, rawPath) => {
        updateTab(rootKey, normalizeRelativePath(rawPath), (tab) => ({
          ...tab,
          wrapLines: !tab.wrapLines,
        }));
      },

      // Transitions an eligible read-only text tab into CodeMirror 6 edit mode while enforcing the per-root 16 MiB budget.
      enterEditMode: (rootKey, rawPath) => {
        const relativePath = normalizeRelativePath(rawPath);
        const slice = getExecutionRootFileEditorSlice(get().byRoot, rootKey);
        const tab = slice.tabs.find((t) => t.relativePath === relativePath);
        if (!tab) return { ok: false, reason: "not_editable" };
        if (tab.mode === "edit") return { ok: true };

        const eligibility = getFileEditEligibility(tab.preview, tab.viewMode);
        if (!eligibility.editable || tab.preview?.kind !== "text") {
          return { ok: false, reason: "not_editable" };
        }

        const textPreview = tab.preview;
        const incomingBytes = measureUtf8ByteLength(textPreview.content);
        if (
          !tab.dirty &&
          sumDirtyBytes(slice.tabs, relativePath) + incomingBytes >
            MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_EXECUTION_ROOT
        ) {
          updateSlice(rootKey, (current) => ({
            ...current,
            notice: createDirtyBudgetExceededNotice(),
          }));
          return { ok: false, reason: "dirty_budget_exceeded" };
        }

        updateSlice(rootKey, (current) => ({
          ...current,
          notice: null,
          tabs: current.tabs.map((entry) =>
            entry.relativePath === relativePath
              ? applyEnterEditModeToTab(entry, textPreview)
              : entry,
          ),
        }));
        return { ok: true };
      },

      // Updates an open tab's in-memory edit draft while enforcing the 16 MiB per-execution-root dirty budget.
      updateDraftContent: (rootKey, rawPath, content) => {
        const relativePath = normalizeRelativePath(rawPath);
        const slice = getExecutionRootFileEditorSlice(get().byRoot, rootKey);
        const tab = slice.tabs.find((t) => t.relativePath === relativePath);
        if (!tab || tab.baseContent === null) return false;

        const isDirty = !areEditorContentsEquivalent(content, tab.baseContent);
        // Conflicted tabs remain dirty relative to the newer disk revision and must stay accounted in the 16 MiB budget.
        const effectiveDirty = isDirty || tab.editState.kind === "conflict";
        const nextBytes = effectiveDirty ? measureUtf8ByteLength(content) : 0;
        if (
          sumDirtyBytes(slice.tabs, relativePath) + nextBytes >
          MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_EXECUTION_ROOT
        ) {
          updateSlice(rootKey, (current) => ({
            ...current,
            notice: createDirtyBudgetExceededNotice(),
          }));
          return false;
        }

        updateSlice(rootKey, (current) => ({
          ...current,
          notice:
            current.notice?.kind === "dirty_budget_exceeded"
              ? null
              : current.notice,
          tabs: current.tabs.map((entry) =>
            entry.relativePath === relativePath
              ? applyDraftContentToTab(entry, content, isDirty, nextBytes)
              : entry,
          ),
        }));
        return true;
      },

      // Returns a clean edit tab to read-only preview (or discards dirty edits when explicitly requested).
      exitEditMode: (rootKey, rawPath, options) => {
        const relativePath = normalizeRelativePath(rawPath);
        const slice = getExecutionRootFileEditorSlice(get().byRoot, rootKey);
        const tab = slice.tabs.find((t) => t.relativePath === relativePath);
        if (!tab) return { exited: true };
        if (tab.dirty && !options?.discardDirty) {
          return { exited: false, reason: "dirty" };
        }
        if (tab.dirty && options?.discardDirty) {
          void lifecycleActions.discardTabChanges(rootKey, relativePath);
        }
        updateTab(rootKey, relativePath, (entry) => ({
          ...entry,
          mode: "preview",
        }));
        return { exited: true };
      },

      // Dismisses the inline save error banner for one tab without altering its unsaved draft.
      dismissSaveError: (rootKey, rawPath) => {
        updateTab(rootKey, normalizeRelativePath(rawPath), (tab) =>
          applyDismissSaveErrorToTab(tab),
        );
      },

      // Dismisses any execution-root capacity or dirty-budget notice banner.
      dismissNotice: (rootKey) => {
        updateSlice(rootKey, (slice) => ({ ...slice, notice: null }));
      },

      ...lifecycleActions,

      // Returns all relative file paths currently holding unsaved edits in `rootKey`.
      getDirtyPathsForRoot: (rootKey) =>
        getExecutionRootFileEditorSlice(get().byRoot, rootKey)
          .tabs.filter((tab) => tab.dirty)
          .map((tab) => tab.relativePath),

      // Returns all open and/or dirty file paths in `rootKey` so their parent directories stay watched.
      getOpenAndDirtyPathsForRoot: (rootKey) =>
        getExecutionRootFileEditorSlice(get().byRoot, rootKey).tabs.map(
          (tab) => tab.relativePath,
        ),

      // Returns total UTF-8 byte usage across all dirty buffers in `rootKey`.
      getTotalDirtyBytesForRoot: (rootKey) =>
        sumDirtyBytes(
          getExecutionRootFileEditorSlice(get().byRoot, rootKey).tabs,
        ),

      // Derives host-compatible `UnsavedFileBufferSummary[]` snapshots scoped to one root, one workspace, or all workspaces.
      getUnsavedFileSummaries: (scope) =>
        deriveUnsavedFileSummaries(get().byRoot, scope),

      // Resets in-memory editor state, queues, and cached CodeMirror buffers cleanly between unit tests.
      resetForTests: () => {
        accessClock = 0;
        previewLoadGen.clear();
        saveQueue.reset();
        clearAllCodeMirrorBuffers();
        set({ fileTreeCollapsed: false, byRoot: {} });
      },
    };
  });
}

export const useWorkspaceFileEditorStore = createWorkspaceFileEditorStore();
