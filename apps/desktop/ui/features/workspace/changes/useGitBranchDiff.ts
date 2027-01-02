/**
 * Stateful view-model hook for the read-only `Branch vs Base` cumulative diff view.
 * Loads `merge-base(base, HEAD)..HEAD` changed files lazily when active, applies the shared
 * test-file filter, resets stale inactive root/branch state, and guards against stale responses.
 */
import type {
  GitBranchDiffFilesResult,
  GitChangeEntry,
  GitDiffResult,
} from "@pamu/contracts";
import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { getGitBranchDiffFiles, getGitDiff } from "@/agent/workspaceClient";
import { extractErrorMessage } from "@/i18n";
import type { ExecutionRootTarget } from "@/lib/executionRoot";
import { filterChangeEntries } from "./changesFilter";

type BoundBranchDiffRoot = Pick<
  ExecutionRootTarget,
  "workspaceId" | "worktreePath" | "rootKey"
>;

export interface GitBranchDiffState {
  root: BoundBranchDiffRoot | null;
  result: GitBranchDiffFilesResult | null;
  files: GitChangeEntry[];
  visibleFiles: GitChangeEntry[];
  hiddenTestCount: number;
  loading: boolean;
  error: string | null;
  selectedPath: string | null;
  selectedEntry: GitChangeEntry | null;
  activeDiff: GitDiffResult | null;
  diffLoading: boolean;
  diffError: string | null;
  selectFile: (entry: GitChangeEntry) => void;
  clearSelection: () => void;
  retryDiff: () => void;
  refresh: () => void;
}

interface BranchDiffListRefs {
  listGen: number;
  loadedRoot: BoundBranchDiffRoot | null;
  loadedBranchSig: string | undefined;
  result: GitBranchDiffFilesResult | null;
  selectedPath: string | null;
}

interface BranchDiffListSetters {
  setResult: (next: GitBranchDiffFilesResult | null) => void;
  setLoading: (next: boolean) => void;
  setError: (next: string | null) => void;
  setSelectedPath: (next: string | null) => void;
}

// Reconciles selected file path against visible branch-diff entries after filtering or refresh.
function pickSelectedPath(
  entries: readonly GitChangeEntry[],
  currentPath: string | null,
): string | null {
  if (entries.length === 0) return null;
  if (currentPath && entries.some((entry) => entry.path === currentPath)) {
    return currentPath;
  }
  return entries[0]?.path ?? null;
}

// Manages single-file `branch_vs_base` diff fetching with root and request generation guards.
function useBranchDiffContent(rootGenRef: MutableRefObject<number>) {
  const [activeDiff, setActiveDiff] = useState<GitDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const diffGenRef = useRef(0);

  const invalidateDiff = useCallback(() => {
    diffGenRef.current += 1;
  }, []);

  const clearDiff = useCallback(() => {
    diffGenRef.current += 1;
    setActiveDiff(null);
    setDiffLoading(false);
    setDiffError(null);
  }, []);

  const loadDiff = useCallback(
    async (target: BoundBranchDiffRoot, path: string | null) => {
      const expectedRootGen = rootGenRef.current;
      const expectedDiffGen = ++diffGenRef.current;
      if (!path) {
        setActiveDiff(null);
        setDiffLoading(false);
        setDiffError(null);
        return;
      }
      setDiffLoading(true);
      setDiffError(null);
      try {
        const diff = await getGitDiff({
          workspaceId: target.workspaceId,
          worktreePath: target.worktreePath,
          path,
          scope: "branch_vs_base",
        });
        if (
          rootGenRef.current !== expectedRootGen ||
          diffGenRef.current !== expectedDiffGen
        ) {
          return;
        }
        setActiveDiff(diff);
        setDiffLoading(false);
      } catch (err) {
        if (
          rootGenRef.current !== expectedRootGen ||
          diffGenRef.current !== expectedDiffGen
        ) {
          return;
        }
        setActiveDiff(null);
        setDiffLoading(false);
        setDiffError(extractErrorMessage(err));
      }
    },
    [rootGenRef],
  );

  return {
    activeDiff,
    diffLoading,
    diffError,
    invalidateDiff,
    clearDiff,
    loadDiff,
  };
}

interface BranchDiffContentActions {
  invalidateDiff: () => void;
  clearDiff: () => void;
  loadDiff: (target: BoundBranchDiffRoot, path: string | null) => Promise<void>;
}

// Fetches branch-diff files with generation guards and reconciles initial file selection.
async function fetchAndApplyBranchDiffList(
  target: BoundBranchDiffRoot,
  expectedRootGen: number,
  expectedListGen: number,
  rootGenRef: MutableRefObject<number>,
  hideTestFilesRef: MutableRefObject<boolean>,
  refs: MutableRefObject<BranchDiffListRefs>,
  setters: BranchDiffListSetters,
  diffActions: BranchDiffContentActions,
): Promise<void> {
  try {
    const nextResult = await getGitBranchDiffFiles(
      target.workspaceId,
      target.worktreePath,
    );
    if (
      rootGenRef.current !== expectedRootGen ||
      refs.current.listGen !== expectedListGen
    ) {
      return;
    }
    const rawFiles = nextResult.available ? nextResult.files : [];
    const { visible } = filterChangeEntries(rawFiles, hideTestFilesRef.current);
    const nextSelected = pickSelectedPath(visible, refs.current.selectedPath);
    refs.current.result = nextResult;
    refs.current.selectedPath = nextSelected;
    setters.setResult(nextResult);
    setters.setLoading(false);
    setters.setSelectedPath(nextSelected);
    if (nextSelected) {
      await diffActions.loadDiff(target, nextSelected);
    } else {
      diffActions.clearDiff();
    }
  } catch (err) {
    if (
      rootGenRef.current !== expectedRootGen ||
      refs.current.listGen !== expectedListGen
    ) {
      return;
    }
    setters.setLoading(false);
    setters.setError(extractErrorMessage(err));
  }
}

// Manages branch-diff changed-file list state, selection refs, and stale-response guards.
function useBranchDiffList(
  rootGenRef: MutableRefObject<number>,
  hideTestFilesRef: MutableRefObject<boolean>,
  diffActions: BranchDiffContentActions,
) {
  const { invalidateDiff, clearDiff, loadDiff } = diffActions;
  const [root, setRoot] = useState<BoundBranchDiffRoot | null>(null);
  const [result, setResult] = useState<GitBranchDiffFilesResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const refs = useRef<BranchDiffListRefs>({
    listGen: 0,
    loadedRoot: null,
    loadedBranchSig: undefined,
    result: null,
    selectedPath: null,
  });

  const resetList = useCallback(() => {
    rootGenRef.current += 1;
    refs.current.listGen += 1;
    refs.current.loadedRoot = null;
    refs.current.loadedBranchSig = undefined;
    refs.current.result = null;
    refs.current.selectedPath = null;
    setRoot(null);
    setResult(null);
    setLoading(false);
    setError(null);
    setSelectedPath(null);
    clearDiff();
  }, [clearDiff, rootGenRef]);

  const loadList = useCallback(
    async (
      target: BoundBranchDiffRoot | null,
      nextBranchSig: string | undefined,
    ) => {
      if (!target) {
        resetList();
        return;
      }
      if ((refs.current.loadedRoot?.rootKey ?? null) !== target.rootKey) {
        rootGenRef.current += 1;
        refs.current.result = null;
        refs.current.selectedPath = null;
        setResult(null);
        setSelectedPath(null);
        clearDiff();
      } else {
        invalidateDiff();
      }
      const expectedRootGen = rootGenRef.current;
      const expectedListGen = ++refs.current.listGen;
      refs.current.loadedRoot = target;
      refs.current.loadedBranchSig = nextBranchSig;
      setRoot(target);
      setLoading(true);
      setError(null);
      await fetchAndApplyBranchDiffList(
        target,
        expectedRootGen,
        expectedListGen,
        rootGenRef,
        hideTestFilesRef,
        refs,
        { setResult, setLoading, setError, setSelectedPath },
        { clearDiff, invalidateDiff, loadDiff },
      );
    },
    [
      clearDiff,
      hideTestFilesRef,
      invalidateDiff,
      loadDiff,
      resetList,
      rootGenRef,
    ],
  );

  return {
    root,
    result,
    loading,
    error,
    selectedPath,
    setSelectedPath,
    refs,
    resetList,
    loadList,
  };
}

// Synchronizes activation fetches, inactive stale root/branch resets, and test-filter changes.
function useBranchDiffEffects(
  rootKey: string | null,
  workspaceId: string | null,
  worktreePath: string | null,
  active: boolean,
  hideTestFiles: boolean,
  refreshNonce: number,
  branchSignature: string | undefined,
  rootGenRef: MutableRefObject<number>,
  list: ReturnType<typeof useBranchDiffList>,
  diff: ReturnType<typeof useBranchDiffContent>,
) {
  const prevHideTestFilesRef = useRef(hideTestFiles);

  useEffect(() => {
    return () => {
      rootGenRef.current += 1;
    };
  }, [rootGenRef]);

  useEffect(() => {
    void refreshNonce;
    if (!active) {
      const rootChanged =
        (list.refs.current.loadedRoot?.rootKey ?? null) !== rootKey;
      const branchChanged =
        branchSignature !== undefined &&
        list.refs.current.loadedBranchSig !== undefined &&
        list.refs.current.loadedBranchSig !== branchSignature;
      if (!rootKey || rootChanged || branchChanged) {
        if (
          list.refs.current.loadedRoot !== null ||
          list.refs.current.result !== null
        ) {
          list.resetList();
        } else {
          list.refs.current.loadedBranchSig = undefined;
        }
      }
      return;
    }
    const target =
      workspaceId && rootKey ? { workspaceId, worktreePath, rootKey } : null;
    void list.loadList(target, branchSignature);
  }, [
    active,
    branchSignature,
    list.loadList,
    list.refs,
    list.resetList,
    refreshNonce,
    rootKey,
    workspaceId,
    worktreePath,
  ]);

  useEffect(() => {
    if (prevHideTestFilesRef.current === hideTestFiles) return;
    prevHideTestFilesRef.current = hideTestFiles;
    const rawFiles = list.refs.current.result?.available
      ? list.refs.current.result.files
      : [];
    const { visible } = filterChangeEntries(rawFiles, hideTestFiles);
    const nextSelected = pickSelectedPath(
      visible,
      list.refs.current.selectedPath,
    );
    if (nextSelected === list.refs.current.selectedPath) return;
    list.refs.current.selectedPath = nextSelected;
    list.setSelectedPath(nextSelected);
    if (!nextSelected) {
      diff.clearDiff();
    } else if (list.refs.current.loadedRoot) {
      void diff.loadDiff(list.refs.current.loadedRoot, nextSelected);
    }
  }, [
    diff.clearDiff,
    diff.loadDiff,
    hideTestFiles,
    list.refs,
    list.setSelectedPath,
  ]);
}

// React hook managing `Branch vs Base` changed files, test-file filtering, and selected file diffs.
export function useGitBranchDiff(
  executionRoot: BoundBranchDiffRoot | null,
  active: boolean,
  hideTestFiles: boolean,
  refreshNonce: number,
  branchSignature?: string,
): GitBranchDiffState {
  const rootGenRef = useRef(0);
  const hideTestFilesRef = useRef(hideTestFiles);
  hideTestFilesRef.current = hideTestFiles;

  const diff = useBranchDiffContent(rootGenRef);
  const list = useBranchDiffList(rootGenRef, hideTestFilesRef, diff);
  const rootKey = executionRoot?.rootKey ?? null;
  const workspaceId = executionRoot?.workspaceId ?? null;
  const worktreePath = executionRoot?.worktreePath ?? null;

  useBranchDiffEffects(
    rootKey,
    workspaceId,
    worktreePath,
    active,
    hideTestFiles,
    refreshNonce,
    branchSignature,
    rootGenRef,
    list,
    diff,
  );

  const files = useMemo(
    () => (list.result?.available ? list.result.files : []),
    [list.result],
  );
  const filtered = useMemo(
    () => filterChangeEntries(files, hideTestFiles),
    [files, hideTestFiles],
  );
  const selectedEntry = useMemo(
    () =>
      filtered.visible.find((entry) => entry.path === list.selectedPath) ??
      null,
    [filtered.visible, list.selectedPath],
  );
  const selectFile = useCallback(
    (entry: GitChangeEntry) => {
      list.refs.current.selectedPath = entry.path;
      list.setSelectedPath(entry.path);
      if (list.refs.current.loadedRoot) {
        void diff.loadDiff(list.refs.current.loadedRoot, entry.path);
      }
    },
    [diff.loadDiff, list.refs, list.setSelectedPath],
  );
  const clearSelection = useCallback(() => {
    list.refs.current.selectedPath = null;
    list.setSelectedPath(null);
    diff.clearDiff();
  }, [diff.clearDiff, list.refs, list.setSelectedPath]);
  const retryDiff = useCallback(() => {
    if (!list.refs.current.loadedRoot || !list.refs.current.selectedPath) {
      return;
    }
    void diff.loadDiff(
      list.refs.current.loadedRoot,
      list.refs.current.selectedPath,
    );
  }, [diff.loadDiff, list.refs]);
  const refresh = useCallback(() => {
    const target =
      workspaceId && rootKey ? { workspaceId, worktreePath, rootKey } : null;
    void list.loadList(target, branchSignature);
  }, [branchSignature, list.loadList, rootKey, workspaceId, worktreePath]);

  return {
    root: list.root,
    result: list.result,
    files,
    visibleFiles: filtered.visible,
    hiddenTestCount: filtered.hiddenCount,
    loading: list.loading,
    error: list.error,
    selectedPath: list.selectedPath,
    selectedEntry,
    activeDiff: diff.activeDiff,
    diffLoading: diff.diffLoading,
    diffError: diff.diffError,
    selectFile,
    clearSelection,
    retryDiff,
    refresh,
  };
}
