/**
 * Stateful view-model hook for the read-only Git commit History tab.
 * Manages cursor-paginated `git log` loading, lazy per-commit file expansion,
 * and bounded 8 MiB read-only commit file diffs for the active execution root.
 */

import type {
  GitChangeEntry,
  GitCommitDiffResult,
  GitCommitFileEntry,
  GitCommitSummary,
  GitDiffResult,
} from "@pamu/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getGitCommitDiff,
  getGitCommitFiles,
  getGitLog,
} from "@/agent/workspaceClient";
import { extractErrorMessage } from "@/i18n";
import type { ExecutionRootContext } from "@/lib/executionRoot";

const HISTORY_PAGE_SIZE = 50;

export interface SelectedHistoryFile {
  commitOid: string;
  shortOid: string;
  file: GitCommitFileEntry;
}

export interface GitHistoryState {
  commits: GitCommitSummary[];
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  loadMoreError: string | null;
  expandedOid: string | null;
  filesByOid: Record<string, GitCommitFileEntry[]>;
  filesLoadingOid: string | null;
  filesErrorByOid: Record<string, string>;
  selectedFile: SelectedHistoryFile | null;
  selectedEntry: GitChangeEntry | null;
  activeDiff: GitDiffResult | null;
  diffLoading: boolean;
  diffError: string | null;
  loadMore: () => void;
  toggleCommit: (commit: GitCommitSummary) => void;
  selectCommitFile: (
    commit: GitCommitSummary,
    file: GitCommitFileEntry,
  ) => void;
  clearSelection: () => void;
  retryDiff: () => void;
  refresh: () => void;
}

function toHistoryChangeEntry(file: GitCommitFileEntry): GitChangeEntry {
  return {
    path: file.path,
    workspaceRelativePath: file.workspaceRelativePath,
    originalPath: file.originalPath,
    kind: file.kind,
    staged: false,
    conflicted: false,
    untracked: false,
    additions: file.additions,
    deletions: file.deletions,
    isBinary: file.isBinary,
  };
}

function toHistoryDiffResult(diff: GitCommitDiffResult): GitDiffResult {
  return {
    path: diff.path,
    scope: "staged",
    oldContent: diff.oldContent,
    newContent: diff.newContent,
    patch: diff.patch,
    isBinary: diff.isBinary,
    truncated: diff.truncated,
    byteLength: diff.byteLength,
    limitBytes: diff.limitBytes,
  };
}

// Manages paginated commit log loading and execution-root resets.
function useHistoryLogList(
  rootKey: string | null,
  workspaceId: string | null,
  worktreePath: string | null,
  active: boolean,
  refreshKey: string,
) {
  const [commits, setCommits] = useState<GitCommitSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [reloadGeneration, setReloadGeneration] = useState(0);
  const logSeqRef = useRef(0);
  const prevRootKeyRef = useRef<string | null>(rootKey);

  useEffect(() => {
    if (prevRootKeyRef.current === rootKey) return;
    prevRootKeyRef.current = rootKey;
    logSeqRef.current += 1;
    setCommits([]);
    setNextCursor(null);
    setHasMore(false);
    setLoading(false);
    setLoadingMore(false);
    setError(null);
    setLoadMoreError(null);
  }, [rootKey]);

  useEffect(() => {
    if (!active || !workspaceId || !refreshKey) return;
    const seq = ++logSeqRef.current;
    setLoading(true);
    setLoadingMore(false);
    setError(null);
    setLoadMoreError(null);
    void getGitLog({
      workspaceId,
      cursor: null,
      limit: HISTORY_PAGE_SIZE,
      worktreePath,
    })
      .then((page) => {
        if (logSeqRef.current !== seq) return;
        setCommits(page.commits);
        setNextCursor(page.nextCursor);
        setHasMore(page.hasMore);
        setReloadGeneration((n) => n + 1);
      })
      .catch((err) => {
        if (logSeqRef.current !== seq) return;
        setError(extractErrorMessage(err));
      })
      .finally(() => {
        if (logSeqRef.current === seq) {
          setLoading(false);
        }
      });
  }, [active, workspaceId, worktreePath, refreshKey]);

  const loadMore = useCallback(() => {
    if (!workspaceId || !hasMore || !nextCursor || loading || loadingMore) {
      return;
    }
    const seq = ++logSeqRef.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    void getGitLog({
      workspaceId,
      cursor: nextCursor,
      limit: HISTORY_PAGE_SIZE,
      worktreePath,
    })
      .then((page) => {
        if (logSeqRef.current !== seq) return;
        setCommits((prev) => {
          const seen = new Set(prev.map((c) => c.oid));
          const appended = page.commits.filter((c) => !seen.has(c.oid));
          return [...prev, ...appended];
        });
        setNextCursor(page.nextCursor);
        setHasMore(page.hasMore);
      })
      .catch((err) => {
        if (logSeqRef.current !== seq) return;
        setLoadMoreError(extractErrorMessage(err));
      })
      .finally(() => {
        if (logSeqRef.current === seq) {
          setLoadingMore(false);
        }
      });
  }, [workspaceId, hasMore, nextCursor, loading, loadingMore, worktreePath]);

  return {
    commits,
    hasMore,
    loading,
    loadingMore,
    error,
    loadMoreError,
    reloadGeneration,
    loadMore,
  };
}

// Manages lazy-loaded per-commit file lists for expanded history rows.
function useHistoryCommitFiles(
  rootKey: string | null,
  workspaceId: string | null,
  worktreePath: string | null,
  reloadGeneration: number,
) {
  const [expandedOid, setExpandedOid] = useState<string | null>(null);
  const [filesByOid, setFilesByOid] = useState<
    Record<string, GitCommitFileEntry[]>
  >({});
  const [filesLoadingOid, setFilesLoadingOid] = useState<string | null>(null);
  const [filesErrorByOid, setFilesErrorByOid] = useState<
    Record<string, string>
  >({});
  const filesSeqRef = useRef(0);
  const prevResetKeyRef = useRef(`${rootKey ?? ""}:${reloadGeneration}`);

  useEffect(() => {
    const nextResetKey = `${rootKey ?? ""}:${reloadGeneration}`;
    if (prevResetKeyRef.current === nextResetKey) return;
    prevResetKeyRef.current = nextResetKey;
    filesSeqRef.current += 1;
    setFilesByOid({});
    setFilesErrorByOid({});
    setFilesLoadingOid(null);
    setExpandedOid(null);
  }, [rootKey, reloadGeneration]);

  const loadCommitFiles = useCallback(
    async (commitOid: string) => {
      if (!workspaceId) return;
      const seq = ++filesSeqRef.current;
      setFilesLoadingOid(commitOid);
      setFilesErrorByOid((prev) => {
        if (!(commitOid in prev)) return prev;
        const next = { ...prev };
        delete next[commitOid];
        return next;
      });
      try {
        const res = await getGitCommitFiles({
          workspaceId,
          commitOid,
          worktreePath,
        });
        if (filesSeqRef.current !== seq) return;
        setFilesByOid((prev) => ({ ...prev, [commitOid]: res.files }));
      } catch (err) {
        if (filesSeqRef.current !== seq) return;
        setFilesErrorByOid((prev) => ({
          ...prev,
          [commitOid]: extractErrorMessage(err) ?? String(err),
        }));
      } finally {
        if (filesSeqRef.current === seq) {
          setFilesLoadingOid((prev) => (prev === commitOid ? null : prev));
        }
      }
    },
    [workspaceId, worktreePath],
  );

  const toggleCommit = useCallback(
    (commit: GitCommitSummary) => {
      if (expandedOid === commit.oid) {
        setExpandedOid(null);
        return;
      }
      setExpandedOid(commit.oid);
      if (!(commit.oid in filesByOid)) {
        void loadCommitFiles(commit.oid);
      }
    },
    [expandedOid, filesByOid, loadCommitFiles],
  );

  return {
    expandedOid,
    filesByOid,
    filesLoadingOid,
    filesErrorByOid,
    toggleCommit,
  };
}

// Manages selected historical file and its read-only diff loading state.
function useHistoryCommitDiff(
  rootKey: string | null,
  workspaceId: string | null,
  worktreePath: string | null,
  reloadGeneration: number,
) {
  const [selectedFile, setSelectedFile] = useState<SelectedHistoryFile | null>(
    null,
  );
  const [commitDiff, setCommitDiff] = useState<GitCommitDiffResult | null>(
    null,
  );
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const diffSeqRef = useRef(0);
  const prevResetKeyRef = useRef(`${rootKey ?? ""}:${reloadGeneration}`);

  useEffect(() => {
    const nextResetKey = `${rootKey ?? ""}:${reloadGeneration}`;
    if (prevResetKeyRef.current === nextResetKey) return;
    prevResetKeyRef.current = nextResetKey;
    diffSeqRef.current += 1;
    setSelectedFile(null);
    setCommitDiff(null);
    setDiffError(null);
    setDiffLoading(false);
  }, [rootKey, reloadGeneration]);

  const loadCommitDiff = useCallback(
    async (commitOid: string, path: string) => {
      if (!workspaceId) return;
      const seq = ++diffSeqRef.current;
      setDiffLoading(true);
      setDiffError(null);
      setCommitDiff(null);
      try {
        const res = await getGitCommitDiff({
          workspaceId,
          commitOid,
          path,
          worktreePath,
        });
        if (diffSeqRef.current !== seq) return;
        setCommitDiff(res);
      } catch (err) {
        if (diffSeqRef.current !== seq) return;
        setDiffError(extractErrorMessage(err));
      } finally {
        if (diffSeqRef.current === seq) {
          setDiffLoading(false);
        }
      }
    },
    [workspaceId, worktreePath],
  );

  const selectCommitFile = useCallback(
    (commit: GitCommitSummary, file: GitCommitFileEntry) => {
      setSelectedFile({
        commitOid: commit.oid,
        shortOid: commit.shortOid,
        file,
      });
      void loadCommitDiff(commit.oid, file.path);
    },
    [loadCommitDiff],
  );

  const clearSelection = useCallback(() => {
    diffSeqRef.current += 1;
    setSelectedFile(null);
    setCommitDiff(null);
    setDiffError(null);
    setDiffLoading(false);
  }, []);

  const retryDiff = useCallback(() => {
    if (!selectedFile) return;
    void loadCommitDiff(selectedFile.commitOid, selectedFile.file.path);
  }, [loadCommitDiff, selectedFile]);

  const selectedEntry = useMemo(
    () => (selectedFile ? toHistoryChangeEntry(selectedFile.file) : null),
    [selectedFile],
  );

  const activeDiff = useMemo(
    () => (commitDiff ? toHistoryDiffResult(commitDiff) : null),
    [commitDiff],
  );

  return {
    selectedFile,
    selectedEntry,
    activeDiff,
    diffLoading,
    diffError,
    selectCommitFile,
    clearSelection,
    retryDiff,
  };
}

// Manages paginated commit history, expandable commit files, and read-only historical diffs.
export function useGitHistory(
  executionRoot: ExecutionRootContext | null,
  active: boolean,
  refreshNonce: number,
): GitHistoryState {
  const [manualNonce, setManualNonce] = useState(0);
  const rootKey = executionRoot?.rootKey ?? null;
  const workspaceId = executionRoot?.workspaceId ?? null;
  const worktreePath = executionRoot?.worktreePath ?? null;
  const refreshKey = `${refreshNonce}:${manualNonce}`;

  const log = useHistoryLogList(
    rootKey,
    workspaceId,
    worktreePath,
    active,
    refreshKey,
  );
  const files = useHistoryCommitFiles(
    rootKey,
    workspaceId,
    worktreePath,
    log.reloadGeneration,
  );
  const diff = useHistoryCommitDiff(
    rootKey,
    workspaceId,
    worktreePath,
    log.reloadGeneration,
  );
  const refresh = useCallback(() => {
    setManualNonce((n) => n + 1);
  }, []);

  return {
    commits: log.commits,
    hasMore: log.hasMore,
    loading: log.loading,
    loadingMore: log.loadingMore,
    error: log.error,
    loadMoreError: log.loadMoreError,
    expandedOid: files.expandedOid,
    filesByOid: files.filesByOid,
    filesLoadingOid: files.filesLoadingOid,
    filesErrorByOid: files.filesErrorByOid,
    selectedFile: diff.selectedFile,
    selectedEntry: diff.selectedEntry,
    activeDiff: diff.activeDiff,
    diffLoading: diff.diffLoading,
    diffError: diff.diffError,
    loadMore: log.loadMore,
    toggleCommit: files.toggleCommit,
    selectCommitFile: diff.selectCommitFile,
    clearSelection: diff.clearSelection,
    retryDiff: diff.retryDiff,
    refresh,
  };
}
