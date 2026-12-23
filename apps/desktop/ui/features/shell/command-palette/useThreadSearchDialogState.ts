/**
 * Manages state, debounced thread/file search, command palette entries, and keyboard navigation
 * for `ThreadSearchDialog`.
 */

import type {
  Thread,
  ThreadSearchHit,
  ThreadSearchResponse,
  Workspace,
  WorkspaceFileEntry,
} from "@pamu/contracts";
import { debounce } from "es-toolkit";
import type { TFunction } from "i18next";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { searchThreads } from "@/agent/client";
import { searchWorkspaceFiles } from "@/agent/workspaceClient";
import {
  useActiveThread,
  useActiveWorkspace,
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/features/workspace";
import { fileTreeRevealStore } from "@/features/workspace/file-tree";
import { extractErrorMessage } from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import { isImeComposing } from "@/lib/shortcuts";
import { useDialogStore, useLayoutStore, useNavigationStore } from "@/state";
import {
  buildUnifiedPaletteRows,
  filterCommandPaletteEntries,
  groupCommandPaletteEntries,
  parsePaletteQuery,
  type UnifiedPaletteRow,
} from "./commandPaletteModel";
import {
  groupSearchHits,
  resolveDefaultSearchScope,
  stepSearchSelectionIndex,
  type ThreadSearchScope,
} from "./threadSearchModel";
import { useThreadSearchPaletteEntries } from "./useThreadSearchPaletteEntries";

const SEARCH_DEBOUNCE_MS = 140;
const RECENT_THREAD_LIMIT = 8;
const PALETTE_FILE_LIMIT = 8;

type SearchTranslator = TFunction;

// Converts a recent active Thread into a title-style row when the search input is blank.
function recentThreadToHit(
  thread: Thread,
  workspaceNameById: ReadonlyMap<string, string>,
  fallbackTitle: string,
): ThreadSearchHit {
  const title = thread.title ?? fallbackTitle;
  return {
    threadId: thread.id,
    workspaceId: thread.workspaceId,
    workspaceName: thread.workspaceId
      ? (workspaceNameById.get(thread.workspaceId) ?? null)
      : null,
    workspacePath: thread.workspace,
    threadTitle: title,
    turnId: null,
    kind: "title",
    snippet: title,
    matchedAt: thread.updatedAt,
    threadUpdatedAt: thread.updatedAt,
  };
}

// Executes parallel thread and workspace-file searches without letting thread-search failure erase file hits.
export async function executeCommandPaletteSearch(req: {
  query: string;
  workspaceId: string | null;
  includeArchived: boolean;
  fileWorkspaceId: string | null;
  worktreePath: string | null;
  errorFallback: string;
}): Promise<{
  response: ThreadSearchResponse | null;
  searchError: string | null;
  fileHits: WorkspaceFileEntry[];
}> {
  const threadsPromise = searchThreads({
    query: req.query,
    workspaceId: req.workspaceId,
    limit: null,
    includeArchived: req.includeArchived,
  });
  const filesPromise = req.fileWorkspaceId
    ? searchWorkspaceFiles({
        workspaceId: req.fileWorkspaceId,
        worktreePath: req.worktreePath,
        query: req.query,
        limit: PALETTE_FILE_LIMIT,
      })
    : Promise.resolve(null);

  const [threadsResult, filesResult] = await Promise.allSettled([
    threadsPromise,
    filesPromise,
  ]);
  const response =
    threadsResult.status === "fulfilled" ? threadsResult.value : null;
  const searchError =
    threadsResult.status === "rejected"
      ? extractErrorMessage(threadsResult.reason) || req.errorFallback
      : null;
  const fileHits =
    filesResult.status === "fulfilled" && filesResult.value
      ? filesResult.value.entries
      : [];
  return { response, searchError, fileHits };
}

// Executes debounced FTS5 thread and workspace file searches with request-id staleness guarding.
function useDebouncedThreadFileSearch(params: {
  open: boolean;
  shouldSearchThreads: boolean;
  trimmedQuery: string;
  scopedWorkspaceId: string | null;
  includeArchived: boolean;
  activeWorkspaceId: string | null;
  activeWorktreePath: string | null;
  errorFallback: string;
  onResetSelection: () => void;
}) {
  const {
    open,
    shouldSearchThreads,
    trimmedQuery,
    scopedWorkspaceId,
    includeArchived,
    activeWorkspaceId,
    activeWorktreePath,
    errorFallback,
    onResetSelection,
  } = params;
  const [response, setResponse] = useState<ThreadSearchResponse | null>(null);
  const [fileHits, setFileHits] = useState<WorkspaceFileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const debouncedSearch = useMemo(
    () =>
      debounce(
        (req: {
          query: string;
          workspaceId: string | null;
          includeArchived: boolean;
          fileWorkspaceId: string | null;
          worktreePath: string | null;
          requestId: number;
          errorFallback: string;
        }) => {
          void executeCommandPaletteSearch(req).then((result) => {
            if (requestIdRef.current !== req.requestId) return;
            setResponse(result.response);
            setSearchError(result.searchError);
            setFileHits(result.fileHits);
            setLoading(false);
          });
        },
        SEARCH_DEBOUNCE_MS,
      ),
    [],
  );

  // Cancels any pending debounced thread search on unmount.
  useEffect(() => () => debouncedSearch.cancel(), [debouncedSearch]);

  // Runs debounced Rust/preview search with request-id guard against stale out-of-order responses.
  useEffect(() => {
    if (!open || !shouldSearchThreads) {
      debouncedSearch.cancel();
      requestIdRef.current += 1;
      setResponse(null);
      setFileHits([]);
      setLoading(false);
      setSearchError(null);
      if (open) onResetSelection();
      return;
    }

    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setLoading(true);
    setSearchError(null);

    debouncedSearch({
      query: trimmedQuery,
      workspaceId: scopedWorkspaceId,
      includeArchived,
      fileWorkspaceId: activeWorkspaceId,
      worktreePath: activeWorktreePath,
      requestId,
      errorFallback,
    });
  }, [
    activeWorkspaceId,
    activeWorktreePath,
    debouncedSearch,
    errorFallback,
    includeArchived,
    onResetSelection,
    open,
    scopedWorkspaceId,
    shouldSearchThreads,
    trimmedQuery,
  ]);

  return {
    response,
    fileHits,
    loading,
    searchError,
    clearSearchError: useCallback(() => setSearchError(null), []),
  };
}

// Handles ArrowUp/ArrowDown/Enter/Escape keyboard navigation while yielding to CJK IME composition.
export interface PaletteKeyboardEvent {
  key: string;
  preventDefault: () => void;
  stopPropagation: () => void;
  nativeEvent: Pick<KeyboardEvent, "isComposing" | "keyCode" | "key">;
}

export function handlePaletteKeyDown(
  event: PaletteKeyboardEvent,
  params: {
    unifiedRows: readonly UnifiedPaletteRow[];
    activeSelectedIndex: number;
    setSelectedIndex: React.Dispatch<React.SetStateAction<number>>;
    setSearchDialogOpen: (open: boolean) => void;
    onSelectFile: (entry: WorkspaceFileEntry) => void;
    onSelectHit: (hit: ThreadSearchHit) => void;
  },
): void {
  if (isImeComposing(event.nativeEvent)) return;
  const {
    unifiedRows,
    activeSelectedIndex,
    setSelectedIndex,
    setSearchDialogOpen,
    onSelectFile,
    onSelectHit,
  } = params;

  if (event.key === "ArrowDown") {
    event.preventDefault();
    setSelectedIndex((prev) =>
      stepSearchSelectionIndex(prev, unifiedRows.length, 1),
    );
    return;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    setSelectedIndex((prev) =>
      stepSearchSelectionIndex(prev, unifiedRows.length, -1),
    );
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    const target =
      activeSelectedIndex >= 0 ? unifiedRows[activeSelectedIndex] : undefined;
    if (!target) return;
    if (target.kind === "command") {
      target.entry.execute();
    } else if (target.kind === "file") {
      onSelectFile(target.entry);
    } else {
      onSelectHit(target.hit);
    }
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    setSearchDialogOpen(false);
  }
}

// Combines filtered commands, recent/matched thread hits, and file hits into unified listbox rows.
function useThreadSearchRows(params: {
  workspaces: Workspace[];
  threads: Thread[];
  activeWorkspace: Workspace | null;
  activeWorkspaceId: string | null;
  activeWorktreePath: string | null;
  scopedWorkspaceId: string | null;
  query: string;
  hasQuery: boolean;
  commandOnly: boolean;
  shouldSearchThreads: boolean;
  response: ThreadSearchResponse | null;
  fileHits: WorkspaceFileEntry[];
  setSearchDialogOpen: (open: boolean) => void;
  t: SearchTranslator;
}) {
  const {
    workspaces,
    threads,
    activeWorkspace,
    activeWorkspaceId,
    activeWorktreePath,
    scopedWorkspaceId,
    query,
    hasQuery,
    commandOnly,
    shouldSearchThreads,
    response,
    fileHits,
    setSearchDialogOpen,
    t,
  } = params;

  const paletteEntries = useThreadSearchPaletteEntries({
    workspaces,
    activeWorkspace,
    activeWorkspaceId,
    activeWorktreePath,
    setSearchDialogOpen,
    t,
  });
  const groupedCommands = useMemo(
    () =>
      groupCommandPaletteEntries(
        filterCommandPaletteEntries(paletteEntries, query),
      ),
    [paletteEntries, query],
  );
  const workspaceNameById = useMemo(
    () => new Map(workspaces.map((ws) => [ws.id, ws.name])),
    [workspaces],
  );
  const recentHits = useMemo<ThreadSearchHit[]>(() => {
    if (hasQuery || commandOnly) return [];
    return threads
      .filter(
        (thread) =>
          scopedWorkspaceId === null ||
          thread.workspaceId === scopedWorkspaceId,
      )
      .slice(0, RECENT_THREAD_LIMIT)
      .map((thread) =>
        recentThreadToHit(
          thread,
          workspaceNameById,
          t("sidebar.newThreadFallbackTitle", {
            provider: providerDisplayLabel(thread.provider.provider),
          }),
        ),
      );
  }, [commandOnly, hasQuery, scopedWorkspaceId, t, threads, workspaceNameById]);
  const grouped = useMemo(
    () =>
      groupSearchHits(
        commandOnly ? [] : hasQuery ? (response?.hits ?? []) : recentHits,
      ),
    [commandOnly, hasQuery, recentHits, response?.hits],
  );
  const visibleFileHits = shouldSearchThreads ? fileHits : [];
  const unifiedRows = useMemo(
    () =>
      buildUnifiedPaletteRows(
        groupedCommands,
        grouped.flatHits,
        visibleFileHits,
      ),
    [grouped.flatHits, groupedCommands, visibleFileHits],
  );

  return { groupedCommands, grouped, visibleFileHits, unifiedRows };
}

// Wires active selection scrolling, hit/file navigation callbacks, and combobox keyboard handling.
function useThreadSearchSelectionActions(params: {
  listboxId: string;
  listRef: React.RefObject<HTMLDivElement | null>;
  unifiedRows: readonly UnifiedPaletteRow[];
  selectedIndex: number;
  setSelectedIndex: React.Dispatch<React.SetStateAction<number>>;
  shouldSearchThreads: boolean;
  trimmedQuery: string;
  activeWorkspaceId: string | null;
  activeWorktreePath: string | null;
  setSearchDialogOpen: (open: boolean) => void;
}) {
  const {
    listboxId,
    listRef,
    unifiedRows,
    selectedIndex,
    setSelectedIndex,
    shouldSearchThreads,
    trimmedQuery,
    activeWorkspaceId,
    activeWorktreePath,
    setSearchDialogOpen,
  } = params;
  const openSearchHit = useNavigationStore((state) => state.openSearchHit);

  const activeSelectedIndex =
    unifiedRows.length === 0
      ? -1
      : selectedIndex >= 0 && selectedIndex < unifiedRows.length
        ? selectedIndex
        : 0;
  const activeOptionId =
    activeSelectedIndex >= 0
      ? `${listboxId}-option-${activeSelectedIndex}`
      : undefined;

  // Keeps the active keyboard-selected row scrolled inside the dialog viewport.
  useEffect(() => {
    if (activeSelectedIndex < 0) return;
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(
      `[data-search-index="${activeSelectedIndex}"]`,
    );
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeSelectedIndex, listRef]);

  // Opens the selected search hit in its workspace and closes the search dialog.
  const handleSelectHit = useCallback(
    (hit: ThreadSearchHit) => {
      openSearchHit({
        threadId: hit.threadId,
        workspaceId: hit.workspaceId,
        turnId: hit.turnId,
        query: shouldSearchThreads ? trimmedQuery : "",
        matchKind:
          hit.kind === "assistant"
            ? "assistant"
            : hit.kind === "user"
              ? "user"
              : undefined,
      });
    },
    [openSearchHit, shouldSearchThreads, trimmedQuery],
  );

  // Reveals and previews the selected workspace file in the right Files pane.
  const handleSelectFile = useCallback(
    (entry: WorkspaceFileEntry) => {
      if (!activeWorkspaceId) return;
      setSearchDialogOpen(false);
      useNavigationStore.getState().setActiveView("home");
      fileTreeRevealStore.getState().requestReveal(
        {
          workspaceId: activeWorkspaceId,
          worktreePath: activeWorktreePath,
          rootKey: buildExecutionRootKey(activeWorkspaceId, activeWorktreePath),
        },
        entry.relativePath,
      );
      useLayoutStore.getState().openSidePaneTab("files");
    },
    [activeWorkspaceId, activeWorktreePath, setSearchDialogOpen],
  );

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) =>
    handlePaletteKeyDown(event, {
      unifiedRows,
      activeSelectedIndex,
      setSelectedIndex,
      setSearchDialogOpen,
      onSelectFile: handleSelectFile,
      onSelectHit: handleSelectHit,
    });

  return {
    activeSelectedIndex,
    activeOptionId,
    handleSelectHit,
    handleSelectFile,
    handleInputKeyDown,
  };
}

// Resets query, scope default, and input focus whenever the command palette opens or closes.
function useDialogLifecycleReset(params: {
  open: boolean;
  activeWorkspaceId: string | null;
  inputRef: React.RefObject<HTMLInputElement | null>;
  setScope: (scope: ThreadSearchScope) => void;
  setSelectedIndex: (index: number) => void;
  setQuery: (query: string) => void;
  setIncludeArchived: (include: boolean) => void;
  clearSearchError: () => void;
}) {
  const {
    open,
    activeWorkspaceId,
    inputRef,
    setScope,
    setSelectedIndex,
    setQuery,
    setIncludeArchived,
    clearSearchError,
  } = params;

  useEffect(() => {
    if (open) {
      setScope(resolveDefaultSearchScope(activeWorkspaceId));
      setSelectedIndex(0);
      clearSearchError();
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
      return;
    }
    setQuery("");
    setIncludeArchived(false);
    setSelectedIndex(0);
  }, [
    activeWorkspaceId,
    clearSearchError,
    inputRef,
    open,
    setIncludeArchived,
    setQuery,
    setScope,
    setSelectedIndex,
  ]);
}

// Resolves active workspace, threads, and worktree context for thread and file search scoping.
function useActiveSearchWorkspaceContext() {
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const { workspaces } = useWorkspacesQuery();
  const { threads } = useThreadsQuery();
  const activeWorkspace = useActiveWorkspace(workspaces);
  const activeThread = useActiveThread(threads, []);
  const activeWorktreePath =
    activeThread && activeThread.workspaceId === activeWorkspaceId
      ? (activeThread.worktreePath ?? null)
      : null;

  return {
    workspaces,
    threads,
    activeWorkspace,
    activeWorkspaceId,
    activeWorktreePath,
  };
}

// Wires dialog lifecycle, search results, recent threads, command palette filtering, and keyboard controls.
export function useThreadSearchDialogState(listboxId: string) {
  const { t } = useTranslation();
  const open = useDialogStore((state) => state.commandPaletteOpen);
  const setCommandPaletteOpen = useDialogStore(
    (state) => state.setCommandPaletteOpen,
  );
  const context = useActiveSearchWorkspaceContext();

  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<ThreadSearchScope>(() =>
    resolveDefaultSearchScope(context.activeWorkspaceId),
  );
  const [includeArchived, setIncludeArchived] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const resetSelection = useCallback(() => setSelectedIndex(0), []);

  const effectiveScope: ThreadSearchScope =
    scope === "current" && context.activeWorkspaceId === null ? "all" : scope;
  const scopedWorkspaceId =
    effectiveScope === "current" ? context.activeWorkspaceId : null;
  const parsedQuery = useMemo(() => parsePaletteQuery(query), [query]);
  const trimmedQuery = parsedQuery.text;
  const hasQuery = trimmedQuery.length > 0;
  const shouldSearchThreads = hasQuery && !parsedQuery.commandOnly;

  const search = useDebouncedThreadFileSearch({
    open,
    shouldSearchThreads,
    trimmedQuery,
    scopedWorkspaceId,
    includeArchived,
    activeWorkspaceId: context.activeWorkspaceId,
    activeWorktreePath: context.activeWorktreePath,
    errorFallback: t("threadSearch.errorFallback"),
    onResetSelection: resetSelection,
  });

  useDialogLifecycleReset({
    open,
    activeWorkspaceId: context.activeWorkspaceId,
    inputRef,
    setScope,
    setSelectedIndex,
    setQuery,
    setIncludeArchived,
    clearSearchError: search.clearSearchError,
  });

  const rows = useThreadSearchRows({
    ...context,
    scopedWorkspaceId,
    query,
    hasQuery,
    commandOnly: parsedQuery.commandOnly,
    shouldSearchThreads,
    response: search.response,
    fileHits: search.fileHits,
    setSearchDialogOpen: setCommandPaletteOpen,
    t,
  });

  const actions = useThreadSearchSelectionActions({
    listboxId,
    listRef,
    unifiedRows: rows.unifiedRows,
    selectedIndex,
    setSelectedIndex,
    shouldSearchThreads,
    trimmedQuery,
    activeWorkspaceId: context.activeWorkspaceId,
    activeWorktreePath: context.activeWorktreePath,
    setSearchDialogOpen: setCommandPaletteOpen,
  });

  return {
    t,
    open,
    setCommandPaletteOpen,
    activeWorkspace: context.activeWorkspace,
    activeWorkspaceId: context.activeWorkspaceId,
    query,
    setQuery,
    setScope,
    includeArchived,
    setIncludeArchived,
    response: search.response,
    loading: search.loading,
    searchError: search.searchError,
    setSelectedIndex,
    inputRef,
    listRef,
    effectiveScope,
    parsedQuery,
    trimmedQuery,
    hasQuery,
    shouldSearchThreads,
    ...rows,
    ...actions,
  };
}
