/**
 * Read-only file tabs with global LRU bounds, execution-root isolation, and serial preview reads.
 * Retains at most 64 tabs and 32 MiB of preview payloads; inactive payloads reload on selection.
 */
import type {
  WorkspaceFilePreview,
  WorkspaceFileWriteRequest,
} from "@pamu/contracts";
import { minBy } from "es-toolkit";
import { create } from "zustand";
import { readWorkspaceFilePreview, writeWorkspaceFile } from "@/agent/client";
import { CommandFailure } from "@/agent/errors";
import { extractErrorMessage } from "@/i18n";
import type { CodeReviewCommentTarget } from "@/lib/code-comments";
import {
  type ExecutionRootContext,
  type ExecutionRootTarget,
  extractPathBasename,
} from "@/lib/executionRoot";
import { useLayoutStore } from "@/state";
import {
  type PreviewViewMode,
  sanitizePreviewErrorMessage,
} from "./filePreviewModel";
import {
  PreviewReadQueue,
  type PreviewReadTarget,
} from "./filePreviewRequests";
import {
  applySavedPreviewToTab,
  createEditStateFromPreview,
  isPreviewEditable,
  isTabDirty,
  previewPayloadBytes,
  type SaveFileTabResult,
  type WorkspaceFileEditState,
} from "./quickEditHelpers";

export type { SaveFileTabResult, WorkspaceFileEditState };
export { isPreviewEditable, isTabDirty };

const MAX_TABS = 64;
const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;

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
  ) => Promise<void>;
  clearTabReviewComment: (rootKey: string, relativePath: string) => void;
  selectFileTab: (rootKey: string, relativePath: string) => Promise<void>;
  closeFileTab: (rootKey: string, relativePath: string) => void;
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

// Updates one existing tab through the store's internal root contract.
function updateTab(
  byRoot: WorkspaceFilePreviewStoreState["byRoot"],
  rootKey: string,
  relativePath: string,
  change: (tab: WorkspaceFilePreviewTab) => WorkspaceFilePreviewTab,
): WorkspaceFilePreviewStoreState["byRoot"] {
  const root = byRoot[rootKey];
  if (!root) return byRoot;
  return {
    ...byRoot,
    [rootKey]: {
      ...root,
      tabs: root.tabs.map((tab) =>
        tab.relativePath === relativePath ? change(tab) : tab,
      ),
    },
  };
}

// Removes one tab and releases its root bucket when the final tab closes.
function removeTab(
  byRoot: WorkspaceFilePreviewStoreState["byRoot"],
  rootKey: string,
  relativePath: string,
): WorkspaceFilePreviewStoreState["byRoot"] {
  const root = byRoot[rootKey];
  if (!root) return byRoot;
  const index = root.tabs.findIndex((tab) => tab.relativePath === relativePath);
  if (index === -1) return byRoot;
  const tabs = root.tabs.filter((tab) => tab.relativePath !== relativePath);
  const next = { ...byRoot };
  if (tabs.length === 0) delete next[rootKey];
  else
    next[rootKey] = {
      ...root,
      tabs,
      activeTabPath:
        root.activeTabPath === relativePath
          ? tabs[Math.min(index, tabs.length - 1)].relativePath
          : root.activeTabPath,
    };
  return next;
}

// Evicts least-recently selected inactive content until the global payload limit is satisfied.
function trimPreviewPayloads(
  state: Pick<WorkspaceFilePreviewStoreState, "byRoot" | "activeRootKey">,
): WorkspaceFilePreviewStoreState["byRoot"] {
  const ready = Object.entries(state.byRoot).flatMap(([rootKey, root]) =>
    root.tabs
      .filter((tab) => tab.status.kind === "ready")
      .map((tab) => ({ rootKey, tab })),
  );
  let bytes = ready.reduce(
    (total, { tab }) =>
      total + (tab.status.kind === "ready" ? tab.status.payloadBytes : 0),
    0,
  );
  let byRoot = state.byRoot;
  const inactive = ready
    .filter(
      ({ rootKey, tab }) =>
        tab.edit === null &&
        (rootKey !== state.activeRootKey ||
          tab.relativePath !== byRoot[rootKey].activeTabPath),
    )
    .sort((left, right) => left.tab.lastUsed - right.tab.lastUsed);
  for (const { rootKey, tab } of inactive) {
    if (bytes <= MAX_PAYLOAD_BYTES) break;
    if (tab.status.kind === "ready") bytes -= tab.status.payloadBytes;
    byRoot = updateTab(byRoot, rootKey, tab.relativePath, (current) => ({
      ...current,
      status: { kind: "evicted" },
    }));
  }
  return byRoot;
}

/**
 * Coordinates bounded tab state and transport results behind the public preview store.
 */
class FilePreviewActions {
  private clock = 0;
  private token = 0;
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
      const state = this.store.get();
      const tab = state.byRoot[request.rootKey]?.tabs.find(
        (item) => item.relativePath === request.relativePath,
      );
      if (tab?.status.kind !== "loading" || tab.status.token !== request.token)
        return;
      const byRoot = updateTab(
        state.byRoot,
        request.rootKey,
        request.relativePath,
        (current) => ({
          ...current,
          viewMode:
            result.kind === "ready" &&
            result.preview.kind === "text" &&
            result.preview.truncated
              ? "source"
              : current.viewMode,
          status:
            result.kind === "ready"
              ? {
                  kind: "ready",
                  preview: result.preview,
                  payloadBytes: previewPayloadBytes(result.preview),
                }
              : result.kind === "evicted"
                ? { kind: "evicted" }
                : {
                    kind: "error",
                    error: sanitizePreviewErrorMessage(
                      extractErrorMessage(result.error) ?? result.error,
                      state.byRoot[request.rootKey].target.executionPath,
                    ),
                  },
        }),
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
  ): Promise<void> => {
    const requestedLine =
      target.targetLine !== undefined &&
      Number.isInteger(target.targetLine) &&
      target.targetLine > 0
        ? target.targetLine
        : null;
    const requestedEndLine =
      requestedLine !== null &&
      target.targetEndLine !== undefined &&
      Number.isInteger(target.targetEndLine) &&
      target.targetEndLine >= requestedLine
        ? target.targetEndLine
        : requestedLine;
    const nextReviewComment =
      target.reviewComment !== undefined ? target.reviewComment : undefined;
    const existing = this.store
      .get()
      .byRoot[target.rootKey]?.tabs.find(
        (tab) => tab.relativePath === target.relativePath,
      );
    const forceSourceView =
      requestedLine !== null || nextReviewComment !== undefined;
    if (existing) {
      if (forceSourceView) {
        const byRoot = updateTab(
          this.store.get().byRoot,
          target.rootKey,
          target.relativePath,
          (tab) => ({
            ...tab,
            viewMode: "source",
            ...(requestedLine !== null
              ? {
                  targetLine: {
                    line: requestedLine,
                    endLine: requestedEndLine ?? requestedLine,
                    nonce: ++this.clock,
                  },
                }
              : { targetLine: undefined }),
            ...(nextReviewComment !== undefined
              ? { reviewComment: nextReviewComment }
              : {}),
          }),
        );
        this.store.set({ byRoot });
      }
      return this.selectFileTab(target.rootKey, target.relativePath);
    }
    let byRoot = this.store.get().byRoot;
    const allTabs = Object.entries(byRoot).flatMap(([rootKey, root]) =>
      root.tabs.map((tab) => ({ rootKey, tab })),
    );
    if (allTabs.length >= MAX_TABS) {
      const evictable = allTabs.filter((entry) => !isTabDirty(entry.tab));
      const oldest = minBy(evictable, (entry) => entry.tab.lastUsed);
      if (oldest) {
        this.reads.cancel(oldest.rootKey, oldest.tab.relativePath);
        byRoot = removeTab(byRoot, oldest.rootKey, oldest.tab.relativePath);
      }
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
              wrapLines: false,
              lastUsed: ++this.clock,
              ...(requestedLine !== null
                ? {
                    targetLine: {
                      line: requestedLine,
                      endLine: requestedEndLine ?? requestedLine,
                      nonce: ++this.clock,
                    },
                  }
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

  // Releases every tab and queued read owned by an execution root.
  closeExecutionRootTabs = (rootKey: string): void => {
    this.reads.cancel(rootKey);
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
    this.token += 1;
    this.clock = 0;
    this.store.set({
      byRoot: {},
      activeRootKey: null,
    });
  };

  // Refreshes retained contents without clobbering dirty edit buffers or evicted inactive payloads.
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
          : this.load(rootKey, tab.relativePath, true),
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
          applySavedPreviewToTab(current, updated, sentContent, payloadBytes),
      );
      this.store.set({ byRoot: trimPreviewPayloads({ ...nextState, byRoot }) });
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
          current.edit
            ? {
                ...current,
                edit: {
                  ...current.edit,
                  saving: false,
                  conflict: isConflict ? true : current.edit.conflict,
                  saveError: message,
                },
              }
            : current,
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
    await this.load(rootKey, relativePath, true);
  };

  // Non-destructively checks whether an open editing tab changed on disk without clobbering drafts.
  private async checkExternalModification(
    rootKey: string,
    relativePath: string,
  ): Promise<void> {
    const root = this.store.get().byRoot[rootKey];
    if (!root) return;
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
      if (!tab?.edit || tab.edit.saving) return;
      const unchanged =
        latest.kind === "text" &&
        !latest.truncated &&
        latest.contentSha256 !== null &&
        latest.contentSha256 === tab.edit.baseSha256;
      if (unchanged) return;
      if (isTabDirty(tab)) {
        this.store.set({
          byRoot: updateTab(state.byRoot, rootKey, relativePath, (current) =>
            current.edit
              ? { ...current, edit: { ...current.edit, conflict: true } }
              : current,
          ),
        });
        return;
      }
      const byRoot = updateTab(
        state.byRoot,
        rootKey,
        relativePath,
        (current) => ({
          ...current,
          status: {
            kind: "ready",
            preview: latest,
            payloadBytes: previewPayloadBytes(latest),
          },
          edit: isPreviewEditable(latest)
            ? createEditStateFromPreview(latest)
            : null,
        }),
      );
      this.store.set({ byRoot: trimPreviewPayloads({ ...state, byRoot }) });
    } catch {
      const state = this.store.get();
      const tab = state.byRoot[rootKey]?.tabs.find(
        (item) => item.relativePath === relativePath,
      );
      if (!tab?.edit) return;
      if (isTabDirty(tab)) {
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

  // Loads one tab or awaits its coalesced request using a monotonic ownership token.
  private load(
    rootKey: string,
    relativePath: string,
    replacePending = false,
  ): Promise<void> {
    const state = this.store.get();
    const root = state.byRoot[rootKey];
    const tab = root?.tabs.find((item) => item.relativePath === relativePath);
    if (!root || !tab) return Promise.resolve();
    if (replacePending) this.reads.cancel(rootKey, relativePath);
    const token =
      !replacePending && tab.status.kind === "loading"
        ? tab.status.token
        : ++this.token;
    const pending = this.reads.enqueue({
      workspaceId: root.target.workspaceId,
      worktreePath: root.target.worktreePath,
      relativePath,
      rootKey,
      token,
    });
    this.store.set({
      byRoot: updateTab(state.byRoot, rootKey, relativePath, (current) => ({
        ...current,
        status: { kind: "loading", token },
      })),
    });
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

// Opens a workspace file in both the top-level right-pane tab strip and the read-only preview store.
export function openWorkspaceFileTabInSidePane(
  executionRoot: ExecutionRootContext,
  relativePath: string,
  options?: {
    targetLine?: number;
    targetEndLine?: number;
    reviewComment?: CodeReviewCommentTarget | null;
  },
): void {
  useLayoutStore.getState().openFileTab({
    rootKey: executionRoot.rootKey,
    workspaceId: executionRoot.workspaceId,
    worktreePath: executionRoot.worktreePath,
    relativePath,
    title: extractPathBasename(relativePath),
  });
  void useWorkspaceFilePreviewStore.getState().openFileTab({
    ...executionRoot,
    relativePath,
    ...(options?.targetLine !== undefined
      ? { targetLine: options.targetLine }
      : {}),
    ...(options?.targetEndLine !== undefined
      ? { targetEndLine: options.targetEndLine }
      : {}),
    ...(options?.reviewComment !== undefined
      ? { reviewComment: options.reviewComment }
      : {}),
  });
}
