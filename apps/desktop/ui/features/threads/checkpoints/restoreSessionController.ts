/**
 * Shared checkpoint restore session controller reused by both `checkpointRestoreDialogStore`
 * and `rewindDialogStore`.
 * Centralizes preview loading, safe/conflict file selection, renamed-path workbench collection,
 * binary short-circuiting, true-LRU inline diff caching via `upsertLruRecord`, and stale-request
 * sequence cancellation.
 */

import type {
  CheckpointDiffMode,
  CheckpointDiffResult,
  CheckpointRestorePreview,
  CheckpointRestoreScope,
} from "@pamu/contracts";
import { getCheckpointDiff, previewCheckpointRestore } from "@/agent/client";
import { extractErrorMessage } from "@/i18n";
import { upsertLruRecord, utf8ByteLength } from "@/lib/utils";
import {
  createDefaultRestoreSelection,
  isSelectableRestoreFile,
  type ParsedCheckpointError,
  parseCheckpointError,
  requiresConflictOverwriteConfirmation,
  setSafeFilesSelection,
  toggleRestoreFileSelection,
} from "./checkpointRestoreModel";

/** Maximum number of inline file diffs retained in memory per restore dialog session. */
export const MAX_INLINE_DIFF_CACHE_ENTRIES = 24;

/** Maximum cumulative UTF-8 diff bytes retained in memory per restore dialog session. */
export const MAX_INLINE_DIFF_CACHE_BYTES = 16 * 1024 * 1024;

export const EMPTY_SELECTED_PATHS: ReadonlySet<string> = new Set();

export interface RestoreSessionDataState {
  preview: CheckpointRestorePreview | null;
  previewLoading: boolean;
  previewError: ParsedCheckpointError | null;
  selectedPaths: ReadonlySet<string>;
  confirmOverwriteConflicts: boolean;
  submitting: boolean;
  submitError: ParsedCheckpointError | null;
  toctouRefreshed: boolean;
  expandedDiffPath: string | null;
  inlineDiffMode: CheckpointDiffMode;
  inlineDiffCache: Record<string, CheckpointDiffResult>;
  inlineDiffOrder: string[];
  inlineDiffLoading: boolean;
  inlineDiffError: string | null;
}

export const INITIAL_RESTORE_SESSION_STATE: RestoreSessionDataState = {
  preview: null,
  previewLoading: false,
  previewError: null,
  selectedPaths: EMPTY_SELECTED_PATHS,
  confirmOverwriteConflicts: false,
  submitting: false,
  submitError: null,
  toctouRefreshed: false,
  expandedDiffPath: null,
  inlineDiffMode: "restore_preview",
  inlineDiffCache: {},
  inlineDiffOrder: [],
  inlineDiffLoading: false,
  inlineDiffError: null,
};

export interface RestoreSessionTarget {
  threadId: string;
  turnId: string;
  scope: CheckpointRestoreScope;
}

export interface RestoreSessionSeqCounters {
  previewGen: number;
  diffGen: number;
}

export interface RestoreSessionAdapter<TState extends RestoreSessionDataState> {
  set: (
    partial: Partial<TState> | ((state: TState) => Partial<TState>),
  ) => void;
  get: () => TState;
  seq: RestoreSessionSeqCounters;
  isOpen: (state: TState) => boolean;
  getTarget: (state: TState) => RestoreSessionTarget | null;
  applyScope?: (scope: CheckpointRestoreScope) => void;
}

// Builds a cache key for one `(scope, mode, path)` inline diff entry.
export function buildInlineDiffCacheKey(
  scope: CheckpointRestoreScope,
  mode: CheckpointDiffMode,
  path: string,
): string {
  return `${scope}\0${mode}\0${path}`;
}

// Collects all restored paths plus any renamed source `oldPath` entries for workbench synchronization.
export function collectAffectedRestorePaths(
  preview: CheckpointRestorePreview,
  selectedPaths: ReadonlySet<string>,
  restoredPaths: readonly string[],
): string[] {
  const affected: string[] = [...restoredPaths];
  const seen = new Set(restoredPaths);
  for (const file of preview.files) {
    if (!selectedPaths.has(file.path) || !file.oldPath) continue;
    if (!seen.has(file.oldPath)) {
      seen.add(file.oldPath);
      affected.push(file.oldPath);
    }
  }
  return affected;
}

// Returns the clean state reset patch used when TOCTOU conflict forces a fresh preview reload.
export function createToctouConflictResetPatch(): Pick<
  RestoreSessionDataState,
  | "submitting"
  | "toctouRefreshed"
  | "submitError"
  | "confirmOverwriteConflicts"
  | "preview"
  | "selectedPaths"
  | "expandedDiffPath"
  | "inlineDiffCache"
  | "inlineDiffOrder"
  | "inlineDiffLoading"
  | "inlineDiffError"
> {
  return {
    submitting: false,
    toctouRefreshed: true,
    submitError: null,
    confirmOverwriteConflicts: false,
    preview: null,
    selectedPaths: EMPTY_SELECTED_PATHS,
    ...createInlineDiffResetPatch(),
  };
}

// Returns the clean state reset patch used when scope changes or TOCTOU forces a fresh preview.
export function createInlineDiffResetPatch(): Pick<
  RestoreSessionDataState,
  | "expandedDiffPath"
  | "inlineDiffCache"
  | "inlineDiffOrder"
  | "inlineDiffLoading"
  | "inlineDiffError"
> {
  return {
    expandedDiffPath: null,
    inlineDiffCache: {},
    inlineDiffOrder: [],
    inlineDiffLoading: false,
    inlineDiffError: null,
  };
}

const inlineDiffByteLengthCache = new WeakMap<CheckpointDiffResult, number>();

// Memoizes UTF-8 byte lengths per immutable diff entry to avoid re-encoding up to 16 MiB on cache hits.
function getInlineDiffByteLength(
  item: CheckpointDiffResult | undefined,
): number {
  if (!item) return 0;
  const cached = inlineDiffByteLengthCache.get(item);
  if (cached !== undefined) return cached;
  const size = utf8ByteLength(item.diff);
  inlineDiffByteLengthCache.set(item, size);
  return size;
}

// Refreshes MRU order on a cache hit without scanning cumulative UTF-8 byte sizes.
function touchInlineDiffCacheEntry<TState extends RestoreSessionDataState>(
  adapter: RestoreSessionAdapter<TState>,
  cacheKey: string,
  entry: CheckpointDiffResult,
): void {
  adapter.set(
    (prev) =>
      ({
        inlineDiffLoading: false,
        inlineDiffError: null,
        inlineDiffOrder: [
          ...prev.inlineDiffOrder.filter((key) => key !== cacheKey),
          cacheKey,
        ],
        inlineDiffCache:
          prev.inlineDiffCache[cacheKey] === entry
            ? prev.inlineDiffCache
            : { ...prev.inlineDiffCache, [cacheKey]: entry },
      }) as Partial<TState>,
  );
}

// Commits one inline diff entry into the bounded count+byte LRU cache and clears loading/error state.
function commitInlineDiffCacheEntry<TState extends RestoreSessionDataState>(
  adapter: RestoreSessionAdapter<TState>,
  cacheKey: string,
  entry: CheckpointDiffResult,
): void {
  const entryBytes = getInlineDiffByteLength(entry);
  adapter.set((prev) => {
    const next = upsertLruRecord(
      prev.inlineDiffCache,
      prev.inlineDiffOrder,
      cacheKey,
      entry,
      cacheKey,
      MAX_INLINE_DIFF_CACHE_ENTRIES,
    );
    let record = next.record;
    let order = next.order;
    const sizes = new Map<string, number>();
    let totalBytes = 0;
    for (const key of order) {
      const size =
        key === cacheKey ? entryBytes : getInlineDiffByteLength(record[key]);
      sizes.set(key, size);
      totalBytes += size;
    }
    if (totalBytes > MAX_INLINE_DIFF_CACHE_BYTES && order.length > 1) {
      record = { ...record };
      const kept: string[] = [];
      for (const key of order) {
        if (totalBytes > MAX_INLINE_DIFF_CACHE_BYTES && key !== cacheKey) {
          totalBytes -= sizes.get(key) ?? 0;
          delete record[key];
        } else {
          kept.push(key);
        }
      }
      order = kept;
    }
    return {
      inlineDiffLoading: false,
      inlineDiffError: null,
      inlineDiffCache: record,
      inlineDiffOrder: order,
    } as Partial<TState>;
  });
}

// Checks whether an async inline-diff response still matches the active modal, target, mode, and path.
function isActiveDiffRequest<TState extends RestoreSessionDataState>(
  adapter: RestoreSessionAdapter<TState>,
  activeDiffGen: number,
  path: string,
  mode: CheckpointDiffMode,
  scope: CheckpointRestoreScope,
): boolean {
  const latest = adapter.get();
  const latestTarget = adapter.getTarget(latest);
  return (
    adapter.seq.diffGen === activeDiffGen &&
    adapter.isOpen(latest) &&
    latest.expandedDiffPath === path &&
    latest.inlineDiffMode === mode &&
    latestTarget?.scope === scope
  );
}

// Fetches and caches one file's inline diff with binary short-circuit, LRU hit refresh, and seq guards.
export async function loadRestoreInlineDiff<
  TState extends RestoreSessionDataState,
>(
  adapter: RestoreSessionAdapter<TState>,
  path: string,
  mode: CheckpointDiffMode,
  options?: { force?: boolean },
): Promise<void> {
  const state = adapter.get();
  const target = adapter.getTarget(state);
  if (!adapter.isOpen(state) || !target) return;

  const cacheKey = buildInlineDiffCacheKey(target.scope, mode, path);
  const cached = state.inlineDiffCache[cacheKey];
  if (!options?.force && cached) {
    adapter.seq.diffGen += 1;
    touchInlineDiffCacheEntry(adapter, cacheKey, cached);
    return;
  }

  const fileMeta = state.preview?.files.find((item) => item.path === path);
  if (fileMeta?.isBinary) {
    adapter.seq.diffGen += 1;
    commitInlineDiffCacheEntry(adapter, cacheKey, {
      threadId: target.threadId,
      turnId: target.turnId,
      mode,
      path,
      diff: "",
      truncated: false,
      totalBytes: 0,
    });
    return;
  }

  adapter.seq.diffGen += 1;
  const activeDiffGen = adapter.seq.diffGen;
  adapter.set({
    inlineDiffLoading: true,
    inlineDiffError: null,
  } as Partial<TState>);

  try {
    const result = await getCheckpointDiff({
      threadId: target.threadId,
      turnId: target.turnId,
      mode,
      scope: target.scope,
      path,
    });
    if (
      !isActiveDiffRequest(adapter, activeDiffGen, path, mode, target.scope)
    ) {
      return;
    }
    commitInlineDiffCacheEntry(adapter, cacheKey, result);
  } catch (error) {
    if (
      !isActiveDiffRequest(adapter, activeDiffGen, path, mode, target.scope)
    ) {
      return;
    }
    adapter.set({
      inlineDiffLoading: false,
      inlineDiffError: extractErrorMessage(error) ?? String(error),
    } as Partial<TState>);
  }
}

// Loads restore preview classifications for the active target and clears stale inline diff caches.
export async function loadRestorePreview<
  TState extends RestoreSessionDataState,
>(
  adapter: RestoreSessionAdapter<TState>,
  scopeOverride?: CheckpointRestoreScope,
): Promise<CheckpointRestorePreview | null> {
  const state = adapter.get();
  const target = adapter.getTarget(state);
  if (!adapter.isOpen(state) || !target) return null;

  const scope = scopeOverride ?? target.scope;
  adapter.seq.previewGen += 1;
  const activePreviewGen = adapter.seq.previewGen;
  adapter.seq.diffGen += 1;

  const scopeChanged = state.preview !== null && state.preview.scope !== scope;
  adapter.set((prev) => ({
    ...prev,
    previewLoading: true,
    previewError: null,
    submitError: null,
    ...(scopeChanged
      ? {
          preview: null,
          selectedPaths: EMPTY_SELECTED_PATHS,
          confirmOverwriteConflicts: false,
          ...createInlineDiffResetPatch(),
        }
      : {}),
  }));

  try {
    const preview = await previewCheckpointRestore({
      threadId: target.threadId,
      turnId: target.turnId,
      scope,
    });
    const latest = adapter.get();
    if (
      adapter.seq.previewGen !== activePreviewGen ||
      !adapter.isOpen(latest)
    ) {
      return null;
    }
    const selectedPaths = createDefaultRestoreSelection(preview.files);
    const previousExpanded = latest.expandedDiffPath;
    const keepExpanded =
      previousExpanded !== null &&
      preview.files.some(
        (file) =>
          file.path === previousExpanded && isSelectableRestoreFile(file),
      );

    adapter.set((prev) => ({
      ...prev,
      preview,
      previewLoading: false,
      previewError: null,
      selectedPaths,
      confirmOverwriteConflicts: false,
      ...createInlineDiffResetPatch(),
      expandedDiffPath: keepExpanded ? previousExpanded : null,
    }));

    if (keepExpanded && previousExpanded) {
      void loadRestoreInlineDiff(
        adapter,
        previousExpanded,
        adapter.get().inlineDiffMode,
        { force: true },
      );
    }
    return preview;
  } catch (error) {
    if (
      adapter.seq.previewGen !== activePreviewGen ||
      !adapter.isOpen(adapter.get())
    ) {
      return null;
    }
    adapter.set((prev) => ({
      ...prev,
      previewLoading: false,
      previewError: parseCheckpointError(error),
      ...(prev.preview && prev.preview.scope !== scope
        ? {
            preview: null,
            selectedPaths: EMPTY_SELECTED_PATHS,
            confirmOverwriteConflicts: false,
            ...createInlineDiffResetPatch(),
          }
        : {}),
    }));
    return null;
  }
}

// Builds the scope-switch action clearing stale preview/selection/diff state.
function createSetScopeAction<TState extends RestoreSessionDataState>(
  adapter: RestoreSessionAdapter<TState>,
) {
  return async (scope: CheckpointRestoreScope) => {
    const state = adapter.get();
    const target = adapter.getTarget(state);
    if (!target || target.scope === scope || state.submitting) return;
    adapter.seq.diffGen += 1;
    adapter.applyScope?.(scope);
    adapter.set((prev) => ({
      ...prev,
      preview: null,
      selectedPaths: EMPTY_SELECTED_PATHS,
      submitError: null,
      toctouRefreshed: false,
      confirmOverwriteConflicts: false,
      ...createInlineDiffResetPatch(),
    }));
    await loadRestorePreview(adapter, scope);
  };
}

// Builds the inline-diff expand/collapse toggle action.
function createToggleExpandedDiffPathAction<
  TState extends RestoreSessionDataState,
>(adapter: RestoreSessionAdapter<TState>) {
  return async (path: string) => {
    if (adapter.get().expandedDiffPath === path) {
      adapter.seq.diffGen += 1;
      adapter.set({
        expandedDiffPath: null,
        inlineDiffLoading: false,
        inlineDiffError: null,
      } as Partial<TState>);
      return;
    }
    adapter.set({
      expandedDiffPath: path,
      inlineDiffError: null,
    } as Partial<TState>);
    await loadRestoreInlineDiff(adapter, path, adapter.get().inlineDiffMode);
  };
}

// Builds reusable scope, selection, and inline-diff actions bound to one restore session adapter.
export function createRestoreSelectionAndDiffActions<
  TState extends RestoreSessionDataState,
>(adapter: RestoreSessionAdapter<TState>) {
  return {
    setScope: createSetScopeAction(adapter),
    toggleFileSelection: (path: string) => {
      const state = adapter.get();
      if (!state.preview || state.submitting) return;
      const nextSelected = toggleRestoreFileSelection(
        state.preview.files,
        state.selectedPaths,
        path,
      );
      const stillNeedsConfirm = requiresConflictOverwriteConfirmation(
        state.preview.files,
        nextSelected,
      );
      adapter.set((prev) => ({
        ...prev,
        selectedPaths: nextSelected,
        confirmOverwriteConflicts: stillNeedsConfirm
          ? state.confirmOverwriteConflicts
          : false,
        submitError: null,
      }));
    },
    setAllSafeSelected: (checked: boolean) => {
      const state = adapter.get();
      if (!state.preview || state.submitting) return;
      adapter.set((prev) => ({
        ...prev,
        selectedPaths: setSafeFilesSelection(
          state.preview?.files ?? [],
          state.selectedPaths,
          checked,
        ),
        submitError: null,
      }));
    },
    setConfirmOverwriteConflicts: (confirmed: boolean) => {
      if (adapter.get().submitting) return;
      adapter.set({
        confirmOverwriteConflicts: confirmed,
        submitError: null,
      } as Partial<TState>);
    },
    toggleExpandedDiffPath: createToggleExpandedDiffPathAction(adapter),
    setInlineDiffMode: async (mode: CheckpointDiffMode) => {
      const state = adapter.get();
      if (state.inlineDiffMode === mode) return;
      adapter.set({
        inlineDiffMode: mode,
        inlineDiffError: null,
      } as Partial<TState>);
      if (state.expandedDiffPath) {
        await loadRestoreInlineDiff(adapter, state.expandedDiffPath, mode);
      }
    },
    retryInlineDiff: async () => {
      const state = adapter.get();
      if (!state.expandedDiffPath) return;
      await loadRestoreInlineDiff(
        adapter,
        state.expandedDiffPath,
        state.inlineDiffMode,
        { force: true },
      );
    },
  };
}
