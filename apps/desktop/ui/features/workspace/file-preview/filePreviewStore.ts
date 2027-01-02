/**
 * Read-only file tabs with global LRU bounds, execution-root isolation, and serial preview reads.
 * Retains at most 64 tabs and 32 MiB of preview payloads; inactive payloads reload on selection.
 */
import type {
  WorkspaceFilePreview,
  WorkspaceFileWriteRequest,
} from "@pamu/contracts";
import { create } from "zustand";
import { readWorkspaceFilePreview, writeWorkspaceFile } from "@/agent/client";
import { CommandFailure, hasCommandFailureCode } from "@/agent/errors";
import { invalidateWorkspaceMarkdownImages } from "@/components/markdown";
import { extractErrorMessage } from "@/i18n";
import type { CodeReviewCommentTarget } from "@/lib/code-comments";
import type { ExecutionRootTarget } from "@/lib/executionRoot";
import {
  buildFileSidePaneTabId,
  useLayoutStore,
  useSettingsStore,
} from "@/state";
import {
  type PreviewViewMode,
  sanitizePreviewErrorMessage,
} from "./filePreviewModel";
import {
  PreviewReadQueue,
  type PreviewReadTarget,
} from "./filePreviewRequests";
import {
  applyPreviewReadResult,
  applySavedPreviewToTab,
  areWorkspaceFilePreviewsEqual,
  createEditStateFromPreview,
  deleteMapKeysByPrefix,
  evictExcessPreviewPayloads,
  findOldestEvictableTab,
  isPreviewEditable,
  isTabDirty,
  isTabEvictable,
  MAX_FILE_PREVIEW_TABS,
  type OpenFileTabResult,
  previewPayloadBytes,
  reconcileExternalPreviewForEditingTab,
  removePreviewRootPaths,
  removePreviewTab as removeTab,
  resolveRequestedLineRange,
  retargetPreviewRootPaths,
  type SaveFileTabResult,
  updatePreviewTab,
  type WorkspaceFileEditState,
} from "./quickEditHelpers";

export type { OpenFileTabResult, SaveFileTabResult, WorkspaceFileEditState };
export { isPreviewEditable, isTabDirty, MAX_FILE_PREVIEW_TABS };

export interface WorkspaceFilePreviewTab {
  relativePath: string;
  viewMode: PreviewViewMode;
  wrapLines: boolean;
  lastUsed: number;
  targetLine?: { line: number; endLine?: number; nonce: number } | null;
  reviewComment?: CodeReviewCommentTarget | null;
  edit: WorkspaceFileEditState | null;
  status:
    | { kind: "loading"; token: number }
    | { kind: "ready"; preview: WorkspaceFilePreview; payloadBytes: number }
    | { kind: "error"; error: string }
    | { kind: "evicted" };
}

export interface WorkspaceFilePreviewSlice {
  tabs: WorkspaceFilePreviewTab[];
  activeTabPath: string | null;
}

export interface WorkspaceFilePreviewRoot extends WorkspaceFilePreviewSlice {
  target: ExecutionRootTarget;
}

export interface WorkspaceFilePreviewStoreState {
  byRoot: Record<string, WorkspaceFilePreviewRoot>;
  activeRootKey: string | null;
  openFileTab: (
    target: ExecutionRootTarget & {
      relativePath: string;
      targetLine?: number;
      targetEndLine?: number;
      reviewComment?: CodeReviewCommentTarget | null;
    },
  ) => Promise<OpenFileTabResult>;
  clearTabReviewComment: (rootKey: string, relativePath: string) => void;
  selectFileTab: (rootKey: string, relativePath: string) => Promise<void>;
  closeFileTab: (rootKey: string, relativePath: string) => void;
  retargetPaths: (rootKey: string, fromPath: string, toPath: string) => void;
  closeTabsForPath: (rootKey: string, targetPath: string) => void;
  closeExecutionRootTabs: (rootKey: string) => void;
  closeWorkspaceTabs: (workspaceId: string) => void;
  refreshExecutionRoot: (
    rootKey: string,
    paths?: readonly string[],
  ) => Promise<void>;
  setActiveRoot: (rootKey: string | null) => Promise<void>;
  setTabViewMode: (
    rootKey: string,
    relativePath: string,
    mode: PreviewViewMode,
  ) => void;
  toggleTabWrapLines: (rootKey: string, relativePath: string) => void;
  enterEditMode: (rootKey: string, relativePath: string) => void;
  updateDraftContent: (
    rootKey: string,
    relativePath: string,
    content: string,
  ) => void;
  cancelEditMode: (rootKey: string, relativePath: string) => void;
  saveFileTab: (
    rootKey: string,
    relativePath: string,
    options?: { forceOverwrite?: boolean },
  ) => Promise<SaveFileTabResult>;
  discardAndReloadTab: (rootKey: string, relativePath: string) => Promise<void>;
  reset: () => void;
}

interface StoreAccess {
  get: () => WorkspaceFilePreviewStoreState;
  set: (patch: Partial<WorkspaceFilePreviewStoreState>) => void;
}

const EMPTY_SLICE: WorkspaceFilePreviewSlice = {
  tabs: [],
  activeTabPath: null,
};

// Returns the existing root's tabs without allocating state for empty execution roots.
export function getExecutionRootFilePreviewSlice(
  byRoot: WorkspaceFilePreviewStoreState["byRoot"],
  rootKey: string | null,
): WorkspaceFilePreviewSlice {
  return (rootKey ? byRoot[rootKey] : null) ?? EMPTY_SLICE;
}

// Typed alias preserving contextual `WorkspaceFilePreviewTab` inference at store call sites.
const updateTab = (
  byRoot: WorkspaceFilePreviewStoreState["byRoot"],
  rootKey: string,
  relativePath: string,
  change: (tab: WorkspaceFilePreviewTab) => WorkspaceFilePreviewTab,
) => updatePreviewTab(byRoot, rootKey, relativePath, change);

// Evicts least-recently selected inactive clean content until the global payload limit is satisfied.
function trimPreviewPayloads(
  state: Pick<WorkspaceFilePreviewStoreState, "byRoot" | "activeRootKey">,
): WorkspaceFilePreviewStoreState["byRoot"] {
  return evictExcessPreviewPayloads(state.byRoot, state.activeRootKey);
}

/**
 * Coordinates bounded tab state and transport results behind the public preview store.
 */
class FilePreviewActions {
  private clock = 0;
  private token = 0;
  private readonly loadTokens = new Map<string, number>();
  private readonly externalCheckTokens = new Map<string, number>();
  private readonly reads: PreviewReadQueue;

  constructor(
    private readonly store: StoreAccess,
    private readonly read: (
      target: PreviewReadTarget,
    ) => Promise<WorkspaceFilePreview>,
    private readonly write: (params: {
      workspaceId: string;
      request: WorkspaceFileWriteRequest;
      worktreePath?: string | null;
    }) => Promise<WorkspaceFilePreview>,
  ) {
    this.reads = new PreviewReadQueue(read, (request, result) => {
      const key = `${request.rootKey}\0${request.relativePath}`;
      if (this.loadTokens.get(key) !== request.token) return;
      this.loadTokens.delete(key);
      const state = this.store.get();
      const tab = state.byRoot[request.rootKey]?.tabs.find(
        (item) => item.relativePath === request.relativePath,
      );
      if (!tab || tab.edit !== null) return;
      if (
        result.kind === "ready" &&
        tab.status.kind === "ready" &&
        areWorkspaceFilePreviewsEqual(tab.status.preview, result.preview)
      ) {
        return;
      }
      if (result.kind === "evicted" && tab.status.kind === "ready") return;
      const executionPath = state.byRoot[request.rootKey].target.executionPath;
      const byRoot = updateTab(
        state.byRoot,
        request.rootKey,
        request.relativePath,
        (current) =>
          applyPreviewReadResult(current, result, (err) =>
            sanitizePreviewErrorMessage(
              extractErrorMessage(err) ?? err,
              executionPath,
            ),
          ),
      );
      this.store.set({ byRoot: trimPreviewPayloads({ ...state, byRoot }) });
    });
  }

  // Opens or selects one read-only tab (optionally jumping to a source line and attaching a review annotation).
  openFileTab = async (
    target: ExecutionRootTarget & {
      relativePath: string;
      targetLine?: number;
      targetEndLine?: number;
      reviewComment?: CodeReviewCommentTarget | null;
    },
  ): Promise<OpenFileTabResult> => {
    const requestedRange = resolveRequestedLineRange(target);
    const nextReviewComment =
      target.reviewComment !== undefined ? target.reviewComment : undefined;
    const existing = this.store
      .get()
      .byRoot[target.rootKey]?.tabs.find(
        (tab) => tab.relativePath === target.relativePath,
      );
    const forceSourceView =
      requestedRange !== null || nextReviewComment !== undefined;
    if (existing) {
      if (forceSourceView) {
        const byRoot = updateTab(
          this.store.get().byRoot,
          target.rootKey,
          target.relativePath,
          (tab) => ({
            ...tab,
            viewMode: "source",
            targetLine: requestedRange
              ? { ...requestedRange, nonce: ++this.clock }
              : undefined,
            ...(nextReviewComment !== undefined
              ? { reviewComment: nextReviewComment }
              : {}),
          }),
        );
        this.store.set({ byRoot });
      }
      await this.selectFileTab(target.rootKey, target.relativePath);
      return { ok: true };
    }
    let byRoot = this.store.get().byRoot;
    const totalTabs = Object.values(byRoot).reduce(
      (sum, root) => sum + root.tabs.length,
      0,
    );
    if (totalTabs >= MAX_FILE_PREVIEW_TABS) {
      const oldest = findOldestEvictableTab(byRoot);
      if (!oldest) return { ok: false, reason: "dirty_tab_limit" };
      this.reads.cancel(oldest.rootKey, oldest.tab.relativePath);
      this.loadTokens.delete(`${oldest.rootKey}\0${oldest.tab.relativePath}`);
      byRoot = removeTab(byRoot, oldest.rootKey, oldest.tab.relativePath);
    }
    const root = byRoot[target.rootKey] ?? {
      target,
      tabs: [],
      activeTabPath: null,
    };
    this.store.set({
      activeRootKey: target.rootKey,
      byRoot: {
        ...byRoot,
        [target.rootKey]: {
          ...root,
          activeTabPath: target.relativePath,
          tabs: [
            ...root.tabs,
            {
              relativePath: target.relativePath,
              viewMode: forceSourceView ? "source" : "rendered",
              wrapLines: useSettingsStore.getState().settings.codeWordWrap,
              lastUsed: ++this.clock,
              ...(requestedRange
                ? { targetLine: { ...requestedRange, nonce: ++this.clock } }
                : {}),
              ...(nextReviewComment !== undefined
                ? { reviewComment: nextReviewComment }
                : {}),
              edit: null,
              status: { kind: "evicted" },
            },
          ],
        },
      },
    });
    await this.load(target.rootKey, target.relativePath);
    return { ok: true };
  };

  // Selects a retained tab, restoring its payload only when it has been evicted.
  selectFileTab = async (
    rootKey: string,
    relativePath: string,
  ): Promise<void> => {
    const existingRoot = this.store.get().byRoot[rootKey];
    if (
      !existingRoot?.tabs.some((item) => item.relativePath === relativePath)
    ) {
      return;
    }
    let byRoot = updateTab(
      this.store.get().byRoot,
      rootKey,
      relativePath,
      (tab) => ({ ...tab, lastUsed: ++this.clock }),
    );
    byRoot = {
      ...byRoot,
      [rootKey]: { ...byRoot[rootKey], activeTabPath: relativePath },
    };
    this.store.set({ byRoot, activeRootKey: rootKey });
    const tab = byRoot[rootKey].tabs.find(
      (item) => item.relativePath === relativePath,
    );
    if (tab && (tab.status.kind === "evicted" || tab.status.kind === "loading"))
      await this.load(rootKey, relativePath);
  };

  // Closes one tab, cancels its queued read, and restores the adjacent selected tab if needed.
  closeFileTab = (rootKey: string, relativePath: string): void => {
    this.reads.cancel(rootKey, relativePath);
    this.loadTokens.delete(`${rootKey}\0${relativePath}`);
    this.externalCheckTokens.delete(`${rootKey}\0${relativePath}`);
    const byRoot = removeTab(this.store.get().byRoot, rootKey, relativePath);
    this.store.set({ byRoot });
    const root = byRoot[rootKey];
    if (root?.activeTabPath && this.store.get().activeRootKey === rootKey) {
      const tabs = root.tabs;
      const tab =
        tabs[
          tabs.findIndex((item) => item.relativePath === root.activeTabPath)
        ];
      if (tab.status.kind === "evicted")
        void this.load(rootKey, tab.relativePath);
    }
  };

  // Retargets open tabs after a rename, cancelling stale loads and reloading changed extensions.
  retargetPaths = (rootKey: string, fromPath: string, toPath: string): void => {
    const result = retargetPreviewRootPaths(
      this.store.get().byRoot,
      rootKey,
      fromPath,
      toPath,
    );
    if (result.remappedPaths.length === 0) return;
    for (const { from } of result.remappedPaths) {
      this.reads.cancel(rootKey, from);
      this.loadTokens.delete(`${rootKey}\0${from}`);
      this.externalCheckTokens.delete(`${rootKey}\0${from}`);
    }
    this.store.set({ byRoot: result.byRoot });
    for (const path of result.reloadPaths) {
      const tab = result.byRoot[rootKey]?.tabs.find(
        (item) => item.relativePath === path,
      );
      if (tab?.edit !== null && tab?.edit !== undefined) {
        void this.checkExternalModification(rootKey, path);
      } else {
        void this.load(rootKey, path, {
          replacePending: true,
          silent: tab?.status.kind === "ready",
        });
      }
    }
  };

  // Closes all tabs under a trashed path, cancels queued reads, and reloads an evicted fallback tab.
  closeTabsForPath = (rootKey: string, targetPath: string): void => {
    const { byRoot, removedPaths } = removePreviewRootPaths(
      this.store.get().byRoot,
      rootKey,
      targetPath,
    );
    if (removedPaths.length === 0) return;
    for (const path of removedPaths) {
      this.reads.cancel(rootKey, path);
      this.loadTokens.delete(`${rootKey}\0${path}`);
      this.externalCheckTokens.delete(`${rootKey}\0${path}`);
    }
    this.store.set({ byRoot });
    const root = byRoot[rootKey];
    if (root?.activeTabPath && this.store.get().activeRootKey === rootKey) {
      const tab = root.tabs.find(
        (item) => item.relativePath === root.activeTabPath,
      );
      if (tab?.status.kind === "evicted")
        void this.load(rootKey, tab.relativePath);
    }
  };

  // Releases every tab and queued read owned by an execution root.
  closeExecutionRootTabs = (rootKey: string): void => {
    this.reads.cancel(rootKey);
    const prefix = `${rootKey}\0`;
    deleteMapKeysByPrefix(this.loadTokens, prefix);
    deleteMapKeysByPrefix(this.externalCheckTokens, prefix);
    const byRoot = { ...this.store.get().byRoot };
    delete byRoot[rootKey];
    this.store.set({ byRoot });
  };

  // Releases all retained roots belonging to a deleted workspace.
  closeWorkspaceTabs = (workspaceId: string): void => {
    for (const [rootKey, root] of Object.entries(this.store.get().byRoot)) {
      if (root.target.workspaceId === workspaceId)
        this.closeExecutionRootTabs(rootKey);
    }
  };

  // Cancels queued preview reads, invalidates in-flight tokens, and clears all tab slices.
  reset = (): void => {
    this.reads.cancelAll();
    this.loadTokens.clear();
    this.externalCheckTokens.clear();
    this.token += 1;
    this.clock = 0;
    this.store.set({
      byRoot: {},
      activeRootKey: null,
    });
  };

  // Refreshes retained contents silently in the background without clobbering dirty buffers or scroll state.
  refreshExecutionRoot = async (
    rootKey: string,
    paths?: readonly string[],
  ): Promise<void> => {
    const root = this.store.get().byRoot[rootKey];
    if (!root) return;
    const targets = root.tabs.filter(
      (tab) =>
        tab.status.kind !== "evicted" &&
        (!paths || paths.includes(tab.relativePath)),
    );
    await Promise.all(
      targets.map((tab) =>
        tab.edit !== null
          ? this.checkExternalModification(rootKey, tab.relativePath)
          : this.load(rootKey, tab.relativePath, {
              replacePending: true,
              silent: tab.status.kind === "ready",
            }),
      ),
    );
  };

  // Enters inline edit mode for an eligible non-truncated UTF-8 text preview tab.
  enterEditMode = (rootKey: string, relativePath: string): void => {
    const state = this.store.get();
    const tab = state.byRoot[rootKey]?.tabs.find(
      (item) => item.relativePath === relativePath,
    );
    if (tab?.status.kind !== "ready") return;
    if (!isPreviewEditable(tab.status.preview)) return;
    const preview = tab.status.preview;
    this.store.set({
      byRoot: updateTab(state.byRoot, rootKey, relativePath, (current) => ({
        ...current,
        edit: createEditStateFromPreview(preview),
      })),
    });
  };

  // Updates the active draft buffer for an editing tab and clears transient save errors.
  updateDraftContent = (
    rootKey: string,
    relativePath: string,
    content: string,
  ): void => {
    const state = this.store.get();
    this.store.set({
      byRoot: updateTab(state.byRoot, rootKey, relativePath, (current) =>
        current.edit
          ? {
              ...current,
              edit: {
                ...current.edit,
                draftContent: content,
                saveError: null,
              },
            }
          : current,
      ),
    });
  };

  // Exits inline edit mode and discards any unsaved draft buffer for one tab.
  cancelEditMode = (rootKey: string, relativePath: string): void => {
    const state = this.store.get();
    this.store.set({
      byRoot: updateTab(state.byRoot, rootKey, relativePath, (current) => ({
        ...current,
        edit: null,
      })),
    });
  };

  // Atomically persists draft edits with optimistic concurrency and updates cached preview state.
  saveFileTab = async (
    rootKey: string,
    relativePath: string,
    options?: { forceOverwrite?: boolean },
  ): Promise<SaveFileTabResult> => {
    const state = this.store.get();
    const root = state.byRoot[rootKey];
    const tab = root?.tabs.find((item) => item.relativePath === relativePath);
    if (!root || !tab?.edit || tab.edit.saving) return { ok: false };
    if (!options?.forceOverwrite) {
      if (tab.edit.conflict) return { ok: false, conflict: true };
      if (!isTabDirty(tab)) return { ok: false };
    }
    const capturedEpoch = tab.edit.editEpoch;
    const sentContent = tab.edit.draftContent;
    const expectedSha256 = tab.edit.baseSha256;
    this.store.set({
      byRoot: updateTab(state.byRoot, rootKey, relativePath, (current) =>
        current.edit
          ? {
              ...current,
              edit: { ...current.edit, saving: true, saveError: null },
            }
          : current,
      ),
    });
    try {
      const updated = await this.write({
        workspaceId: root.target.workspaceId,
        worktreePath: root.target.worktreePath,
        request: {
          relativePath,
          content: sentContent,
          expectedSha256,
          forceOverwrite: Boolean(options?.forceOverwrite),
        },
      });
      const nextState = this.store.get();
      const payloadBytes = previewPayloadBytes(updated);
      const byRoot = updateTab(
        nextState.byRoot,
        rootKey,
        relativePath,
        (current) =>
          !current.edit || current.edit.editEpoch !== capturedEpoch
            ? current
            : applySavedPreviewToTab(
                current,
                updated,
                sentContent,
                payloadBytes,
              ),
      );
      this.store.set({ byRoot: trimPreviewPayloads({ ...nextState, byRoot }) });
      invalidateWorkspaceMarkdownImages(rootKey, [relativePath]);
      return { ok: true };
    } catch (error) {
      const isConflict =
        error instanceof CommandFailure &&
        error.code === "workspace_file_conflict";
      const message = isConflict
        ? null
        : sanitizePreviewErrorMessage(
            extractErrorMessage(error) ?? error,
            root.target.executionPath,
          );
      const nextState = this.store.get();
      this.store.set({
        byRoot: updateTab(nextState.byRoot, rootKey, relativePath, (current) =>
          !current.edit || current.edit.editEpoch !== capturedEpoch
            ? current
            : {
                ...current,
                edit: {
                  ...current.edit,
                  saving: false,
                  conflict: isConflict ? true : current.edit.conflict,
                  saveError: message,
                },
              },
        ),
      });
      return isConflict
        ? { ok: false, conflict: true }
        : { ok: false, error: message ?? undefined };
    }
  };

  // Discards local draft changes and reloads the latest version from disk.
  discardAndReloadTab = async (
    rootKey: string,
    relativePath: string,
  ): Promise<void> => {
    this.cancelEditMode(rootKey, relativePath);
    await this.load(rootKey, relativePath, {
      replacePending: true,
      silent: true,
    });
  };

  // Non-destructively checks whether an open editing tab changed on disk without clobbering drafts or saved edits.
  private async checkExternalModification(
    rootKey: string,
    relativePath: string,
  ): Promise<void> {
    const initial = this.store.get();
    const root = initial.byRoot[rootKey];
    const startTab = root?.tabs.find(
      (item) => item.relativePath === relativePath,
    );
    if (!root || !startTab?.edit || startTab.edit.saving) return;
    const capturedEpoch = startTab.edit.editEpoch;
    const capturedBaseSha = startTab.edit.baseSha256;
    const checkKey = `${rootKey}\0${relativePath}`;
    const readToken = ++this.token;
    this.externalCheckTokens.set(checkKey, readToken);
    const isStale = (tab: WorkspaceFilePreviewTab | undefined) =>
      !tab?.edit ||
      tab.edit.saving ||
      tab.edit.editEpoch !== capturedEpoch ||
      tab.edit.baseSha256 !== capturedBaseSha ||
      this.externalCheckTokens.get(checkKey) !== readToken;
    try {
      const latest = await this.read({
        workspaceId: root.target.workspaceId,
        worktreePath: root.target.worktreePath,
        relativePath,
      });
      const state = this.store.get();
      const tab = state.byRoot[rootKey]?.tabs.find(
        (item) => item.relativePath === relativePath,
      );
      if (!tab || isStale(tab)) return;
      const updated = reconcileExternalPreviewForEditingTab(
        tab,
        latest,
        capturedBaseSha,
      );
      if (!updated) return;
      const byRoot = updateTab(
        state.byRoot,
        rootKey,
        relativePath,
        () => updated,
      );
      this.store.set({ byRoot: trimPreviewPayloads({ ...state, byRoot }) });
    } catch (error) {
      if (!hasCommandFailureCode(error, "workspace_entry_not_found")) {
        return;
      }
      const state = this.store.get();
      const tab = state.byRoot[rootKey]?.tabs.find(
        (item) => item.relativePath === relativePath,
      );
      if (isStale(tab)) return;
      if (tab && isTabDirty(tab)) {
        this.store.set({
          byRoot: updateTab(state.byRoot, rootKey, relativePath, (current) =>
            current.edit
              ? { ...current, edit: { ...current.edit, conflict: true } }
              : current,
          ),
        });
      }
    }
  }

  // Loads one tab or awaits its coalesced request, keeping ready content mounted when `silent` is set.
  private load(
    rootKey: string,
    relativePath: string,
    options?: { replacePending?: boolean; silent?: boolean },
  ): Promise<void> {
    const replacePending = options?.replacePending ?? false;
    const state = this.store.get();
    const root = state.byRoot[rootKey];
    const tab = root?.tabs.find((item) => item.relativePath === relativePath);
    if (!root || !tab) return Promise.resolve();
    if (replacePending) this.reads.cancel(rootKey, relativePath);
    const token =
      !replacePending && tab.status.kind === "loading"
        ? tab.status.token
        : ++this.token;
    this.loadTokens.set(`${rootKey}\0${relativePath}`, token);
    const pending = this.reads.enqueue({
      workspaceId: root.target.workspaceId,
      worktreePath: root.target.worktreePath,
      relativePath,
      rootKey,
      token,
    });
    if (!(options?.silent && tab.status.kind === "ready")) {
      this.store.set({
        byRoot: updateTab(state.byRoot, rootKey, relativePath, (current) => ({
          ...current,
          status: { kind: "loading", token },
        })),
      });
    }
    return pending;
  }
}

// Creates the public preview state wired directly to the desktop transport facade.
export function createWorkspaceFilePreviewStore() {
  return create<WorkspaceFilePreviewStoreState>((set, get) => {
    const actions = new FilePreviewActions(
      { get, set },
      readWorkspaceFilePreview,
      writeWorkspaceFile,
    );
    return {
      byRoot: {},
      activeRootKey: null,
      openFileTab: actions.openFileTab,
      selectFileTab: actions.selectFileTab,
      closeFileTab: actions.closeFileTab,
      retargetPaths: actions.retargetPaths,
      closeTabsForPath: actions.closeTabsForPath,
      closeExecutionRootTabs: actions.closeExecutionRootTabs,
      closeWorkspaceTabs: actions.closeWorkspaceTabs,
      refreshExecutionRoot: actions.refreshExecutionRoot,
      enterEditMode: actions.enterEditMode,
      updateDraftContent: actions.updateDraftContent,
      cancelEditMode: actions.cancelEditMode,
      saveFileTab: actions.saveFileTab,
      discardAndReloadTab: actions.discardAndReloadTab,
      setActiveRoot: async (activeRootKey) => {
        set({ activeRootKey });
        const root = activeRootKey ? get().byRoot[activeRootKey] : null;
        if (activeRootKey && root?.activeTabPath)
          await actions.selectFileTab(activeRootKey, root.activeTabPath);
      },
      setTabViewMode: (rootKey, path, viewMode) =>
        set({
          byRoot: updateTab(get().byRoot, rootKey, path, (tab) => ({
            ...tab,
            viewMode,
          })),
        }),
      toggleTabWrapLines: (rootKey, path) =>
        set({
          byRoot: updateTab(get().byRoot, rootKey, path, (tab) => ({
            ...tab,
            wrapLines: !tab.wrapLines,
          })),
        }),
      clearTabReviewComment: (rootKey, path) =>
        set({
          byRoot: updateTab(get().byRoot, rootKey, path, (tab) => ({
            ...tab,
            reviewComment: null,
            targetLine: null,
          })),
        }),
      reset: actions.reset,
    };
  });
}

export const useWorkspaceFilePreviewStore = createWorkspaceFilePreviewStore();

// Keeps layoutStore's LRU eviction guard synchronized with dirty or actively saving preview tabs.
useWorkspaceFilePreviewStore.subscribe((state) => {
  const protectedIds: string[] = [];
  for (const [rootKey, root] of Object.entries(state.byRoot)) {
    for (const tab of root.tabs) {
      if (!isTabEvictable(tab)) {
        protectedIds.push(buildFileSidePaneTabId(rootKey, tab.relativePath));
      }
    }
  }
  useLayoutStore.getState().setProtectedFileTabIds(protectedIds);
});
