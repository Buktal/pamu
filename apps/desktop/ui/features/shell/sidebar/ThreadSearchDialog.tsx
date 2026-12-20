/**
 * Unified Mod+K command palette and workspace/global full-text thread search dialog.
 * Combines instant command/workspace/settings matching with debounced Rust FTS5 thread search,
 * highlighted snippets, unified keyboard navigation, and cross-page turn jumping.
 */

import type {
  Thread,
  ThreadSearchHit,
  ThreadSearchResponse,
  WorkspaceFileEntry,
} from "@pamu/contracts";
import { debounce } from "es-toolkit";
import { AlertTriangle, CornerDownLeft, Info, Search, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { searchThreads } from "@/agent/client";
import { openInExternalEditor } from "@/agent/shell";
import { searchWorkspaceFiles } from "@/agent/workspaceClient";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { useTerminalStore } from "@/features/terminal/terminalStore";
import {
  useActiveThread,
  useActiveWorkspace,
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/features/workspace";
import { fileTreeRevealStore } from "@/features/workspace/file-tree";
import { extractErrorMessage } from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { providerDisplayLabel } from "@/lib/providerLabel";
import {
  formatShortcutKeys,
  getShortcutSpec,
  isImeComposing,
} from "@/lib/shortcuts";
import {
  appToast,
  type SettingsSection,
  useDialogStore,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
  useThreadNavigationStore,
} from "@/state";
import { CommandPaletteResultsList } from "./CommandPaletteRows";
import {
  buildCommandPaletteEntries,
  buildUnifiedPaletteRows,
  filterCommandPaletteEntries,
  groupCommandPaletteEntries,
  parsePaletteQuery,
  selectCommandPaletteWorkspace,
} from "./commandPaletteModel";
import {
  groupSearchHits,
  resolveDefaultSearchScope,
  stepSearchSelectionIndex,
  type ThreadSearchScope,
} from "./threadSearchModel";

const SEARCH_DEBOUNCE_MS = 140;
const RECENT_THREAD_LIMIT = 8;
const PALETTE_FILE_LIMIT = 8;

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

// Unified command palette & full-text search dialog bound to Mod+K and sidebar trigger.
export function ThreadSearchDialog() {
  const { t } = useTranslation();
  const listboxId = useId();
  const open = useDialogStore((state) => state.searchDialogOpen);
  const setSearchDialogOpen = useDialogStore(
    (state) => state.setSearchDialogOpen,
  );
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const openSearchHit = useThreadNavigationStore(
    (state) => state.openSearchHit,
  );
  const hostPlatform = useSettingsStore((state) => state.hostInfo.platform);

  const { workspaces } = useWorkspacesQuery();
  const { threads } = useThreadsQuery();
  const activeWorkspace = useActiveWorkspace(workspaces);
  const activeThread = useActiveThread(threads, []);
  const activeWorktreePath =
    activeThread && activeThread.workspaceId === activeWorkspaceId
      ? (activeThread.worktreePath ?? null)
      : null;

  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<ThreadSearchScope>(() =>
    resolveDefaultSearchScope(activeWorkspaceId),
  );
  const [includeArchived, setIncludeArchived] = useState(false);
  const [response, setResponse] = useState<ThreadSearchResponse | null>(null);
  const [fileHits, setFileHits] = useState<WorkspaceFileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const requestIdRef = useRef(0);

  const effectiveScope: ThreadSearchScope =
    scope === "current" && activeWorkspaceId === null ? "all" : scope;
  const scopedWorkspaceId =
    effectiveScope === "current" ? activeWorkspaceId : null;
  const parsedQuery = useMemo(() => parsePaletteQuery(query), [query]);
  const trimmedQuery = parsedQuery.text;
  const hasQuery = trimmedQuery.length > 0;
  const shouldSearchThreads = hasQuery && !parsedQuery.commandOnly;

  const workspaceNameById = useMemo(
    () => new Map(workspaces.map((ws) => [ws.id, ws.name])),
    [workspaces],
  );

  // Resets query, scope default, and focus cleanly whenever the dialog opens or closes.
  useEffect(() => {
    if (open) {
      setScope(resolveDefaultSearchScope(activeWorkspaceId));
      setSelectedIndex(0);
      setSearchError(null);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
      return;
    }
    requestIdRef.current += 1;
    setQuery("");
    setIncludeArchived(false);
    setResponse(null);
    setFileHits([]);
    setLoading(false);
    setSearchError(null);
    setSelectedIndex(0);
  }, [activeWorkspaceId, open]);

  const debouncedSearch = useMemo(
    () =>
      debounce(
        (params: {
          query: string;
          workspaceId: string | null;
          includeArchived: boolean;
          fileWorkspaceId: string | null;
          worktreePath: string | null;
          requestId: number;
          errorFallback: string;
        }) => {
          const threadsPromise = searchThreads({
            query: params.query,
            workspaceId: params.workspaceId,
            limit: null,
            includeArchived: params.includeArchived,
          });
          const filesPromise = params.fileWorkspaceId
            ? searchWorkspaceFiles({
                workspaceId: params.fileWorkspaceId,
                worktreePath: params.worktreePath,
                query: params.query,
                limit: PALETTE_FILE_LIMIT,
              })
            : Promise.resolve(null);

          void Promise.allSettled([threadsPromise, filesPromise]).then(
            ([threadsResult, filesResult]) => {
              if (requestIdRef.current !== params.requestId) return;
              if (threadsResult.status === "fulfilled") {
                setResponse(threadsResult.value);
              } else {
                setResponse(null);
                setSearchError(
                  extractErrorMessage(threadsResult.reason) ||
                    params.errorFallback,
                );
              }
              if (filesResult.status === "fulfilled" && filesResult.value) {
                setFileHits(filesResult.value.entries);
              } else {
                setFileHits([]);
              }
              setLoading(false);
            },
          );
        },
        SEARCH_DEBOUNCE_MS,
      ),
    [],
  );

  // Cancels any pending debounced thread search on unmount.
  useEffect(() => () => debouncedSearch.cancel(), [debouncedSearch]);

  // Runs debounced Rust/preview search with request-id guard against stale out-of-order responses.
  useEffect(() => {
    if (!open) {
      debouncedSearch.cancel();
      return;
    }
    if (!shouldSearchThreads) {
      debouncedSearch.cancel();
      requestIdRef.current += 1;
      setResponse(null);
      setFileHits([]);
      setLoading(false);
      setSearchError(null);
      setSelectedIndex(0);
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
      errorFallback: t("threadSearch.errorFallback"),
    });
  }, [
    activeWorkspaceId,
    activeWorktreePath,
    debouncedSearch,
    includeArchived,
    open,
    scopedWorkspaceId,
    shouldSearchThreads,
    t,
    trimmedQuery,
  ]);

  const formatShortcutHint = useCallback(
    (id: Parameters<typeof getShortcutSpec>[0]) =>
      formatShortcutKeys(getShortcutSpec(id), hostPlatform).join(
        hostPlatform === "macos" ? "" : "+",
      ),
    [hostPlatform],
  );

  const paletteEntries = useMemo(() => {
    const closeAndRun = (action: () => void) => {
      setSearchDialogOpen(false);
      action();
    };
    return buildCommandPaletteEntries({
      workspaces,
      activeWorkspaceId,
      shortcuts: {
        newTask: formatShortcutHint("new-task"),
        toggleSidebar: formatShortcutHint("toggle-sidebar"),
        toggleSidePane: formatShortcutHint("toggle-side-pane"),
        toggleTerminal: formatShortcutHint("toggle-terminal"),
        openSettings: formatShortcutHint("open-settings"),
        zoomIn: formatShortcutHint("zoom-in"),
        zoomOut: formatShortcutHint("zoom-out"),
        zoomReset: formatShortcutHint("zoom-reset"),
      },
      labels: {
        newTask: t("threadSearch.actionNewTask"),
        toggleSidebar: t("threadSearch.actionToggleSidebar"),
        toggleSidePane: t("threadSearch.actionToggleSidePane"),
        openFilesPane: t("threadSearch.actionOpenFilesPane"),
        openChangesPane: t("threadSearch.actionOpenChangesPane"),
        toggleTerminal: t("threadSearch.actionToggleTerminal"),
        openInExternalEditor: t("threadSearch.actionOpenInExternalEditor"),
        cycleTheme: t("threadSearch.actionCycleTheme"),
        zoomIn: t("threadSearch.actionZoomIn"),
        zoomOut: t("threadSearch.actionZoomOut"),
        zoomReset: t("threadSearch.actionZoomReset"),
        openSettings: t("threadSearch.actionOpenSettings"),
        openAbout: t("threadSearch.actionOpenAbout"),
        settingsSectionLabels: {
          general: t("settings.navGeneral"),
          providers: t("settings.navProviders"),
          appearance: t("settings.navAppearance"),
          shortcuts: t("settings.navShortcuts"),
          "extensions-mcp": t("extensions.navExternalMcp"),
          "extensions-rules-skills": t("extensions.navRulesAndSkills"),
          usage: t("settings.navUsage"),
          archive: t("settings.navArchive"),
          "data-storage": t("settings.navDataStorage"),
          about: t("settings.navAbout"),
        },
      },
      handlers: {
        onNewTask: () =>
          closeAndRun(() => useNavigationStore.getState().startNewTask()),
        onToggleSidebar: () =>
          closeAndRun(() => useLayoutStore.getState().toggleSidebar()),
        onToggleSidePane: () =>
          closeAndRun(() => useLayoutStore.getState().toggleSidePane()),
        onOpenFilesPane: () =>
          closeAndRun(() => {
            useNavigationStore.getState().setActiveView("home");
            useLayoutStore.getState().openSidePaneTab("files");
          }),
        onOpenChangesPane: () =>
          closeAndRun(() => {
            useNavigationStore.getState().setActiveView("home");
            useLayoutStore.getState().openSidePaneTab("changes");
          }),
        onToggleTerminal: () =>
          closeAndRun(() => {
            if (!activeWorkspace) return;
            void useTerminalStore.getState().toggleDrawerForRoot({
              workspaceId: activeWorkspace.id,
              worktreePath: activeWorktreePath,
              rootKey: buildExecutionRootKey(
                activeWorkspace.id,
                activeWorktreePath,
              ),
              workspaceName: activeWorkspace.name,
            });
          }),
        onOpenInExternalEditor: activeWorkspace
          ? () =>
              closeAndRun(() => {
                void openInExternalEditor({
                  workspaceId: activeWorkspace.id,
                  worktreePath: activeWorktreePath,
                }).catch((error) => {
                  appToast.errorFromUnknown(
                    error,
                    "errors.openExternalEditorFailed",
                  );
                });
              })
          : undefined,
        onCycleTheme: () =>
          closeAndRun(() => {
            void useSettingsStore.getState().cycleTheme();
          }),
        onZoomIn: () =>
          closeAndRun(() => {
            void useSettingsStore.getState().adjustUiZoom(10);
          }),
        onZoomOut: () =>
          closeAndRun(() => {
            void useSettingsStore.getState().adjustUiZoom(-10);
          }),
        onZoomReset: () =>
          closeAndRun(() => {
            void useSettingsStore.getState().resetUiZoom();
          }),
        onOpenSettingsSection: (section: SettingsSection) =>
          closeAndRun(() => {
            const nav = useNavigationStore.getState();
            nav.setSettingsSection(section);
            nav.setActiveView("settings");
          }),
        onSelectWorkspace: (workspaceId: string) =>
          closeAndRun(() => {
            selectCommandPaletteWorkspace(workspaceId);
          }),
        onOpenAbout: () =>
          closeAndRun(() => useDialogStore.getState().setAboutOpen(true)),
      },
    });
  }, [
    activeWorkspace,
    activeWorkspaceId,
    activeWorktreePath,
    formatShortcutHint,
    setSearchDialogOpen,
    t,
    workspaces,
  ]);

  const groupedCommands = useMemo(
    () =>
      groupCommandPaletteEntries(
        filterCommandPaletteEntries(paletteEntries, query),
      ),
    [paletteEntries, query],
  );

  const recentHits = useMemo<ThreadSearchHit[]>(() => {
    if (hasQuery || parsedQuery.commandOnly) return [];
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
  }, [
    hasQuery,
    parsedQuery.commandOnly,
    scopedWorkspaceId,
    t,
    threads,
    workspaceNameById,
  ]);

  const grouped = useMemo(
    () =>
      groupSearchHits(
        parsedQuery.commandOnly
          ? []
          : hasQuery
            ? (response?.hits ?? [])
            : recentHits,
      ),
    [hasQuery, parsedQuery.commandOnly, recentHits, response?.hits],
  );
  const flatHits = grouped.flatHits;
  const visibleFileHits = shouldSearchThreads ? fileHits : [];
  const unifiedRows = useMemo(
    () => buildUnifiedPaletteRows(groupedCommands, flatHits, visibleFileHits),
    [flatHits, groupedCommands, visibleFileHits],
  );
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
  }, [activeSelectedIndex]);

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

  // Drives ArrowUp/ArrowDown/Enter/Escape keyboard navigation while yielding to CJK IME composition.
  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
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
      if (searchError) return;
      const target =
        activeSelectedIndex >= 0 ? unifiedRows[activeSelectedIndex] : undefined;
      if (!target) return;
      if (target.kind === "command") {
        target.entry.execute();
      } else if (target.kind === "file") {
        handleSelectFile(target.entry);
      } else {
        handleSelectHit(target.hit);
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setSearchDialogOpen(false);
    }
  };

  const hasAnyQueryText = query.trim().length > 0;

  return (
    <Dialog open={open} onOpenChange={setSearchDialogOpen}>
      <AppDialogContent
        showCloseButton={false}
        data-testid="thread-search-dialog"
        className="top-16 max-w-lg translate-y-0 gap-0 overflow-hidden border-border p-0 shadow-lg sm:top-20 sm:max-w-lg"
      >
        <AppDialogTitle className="sr-only">
          {t("threadSearch.title")}
        </AppDialogTitle>
        <AppDialogDescription className="sr-only">
          {t("threadSearch.description")}
        </AppDialogDescription>

        <div className="border-b border-border px-2 py-1.5">
          <AppInputGroup className="h-8 border-0 bg-transparent px-1.5 shadow-none hover:border-transparent focus-within:border-transparent has-[[data-slot=input-group-control]:focus-visible]:border-transparent has-[[data-slot=input-group-control]:focus-visible]:ring-0">
            <InputGroupAddon align="inline-start" className="pl-0">
              <Search className="size-4 text-subtle-foreground" />
            </InputGroupAddon>
            <AppInputGroupInput
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded={open}
              aria-controls={listboxId}
              aria-autocomplete="list"
              aria-activedescendant={activeOptionId}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={handleInputKeyDown}
              placeholder={t("threadSearch.inputPlaceholder")}
              aria-label={t("threadSearch.inputLabel")}
              data-testid="thread-search-input"
              className="text-base"
            />
            {(loading || hasAnyQueryText) && (
              <InputGroupAddon align="inline-end" className="pr-0">
                {loading && (
                  <Spinner className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                {hasAnyQueryText && (
                  <InputGroupButton
                    size="icon-xs"
                    aria-label={t("threadSearch.clearQuery")}
                    onClick={() => {
                      setQuery("");
                      inputRef.current?.focus();
                    }}
                    className="rounded-full text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </InputGroupButton>
                )}
              </InputGroupAddon>
            )}
          </AppInputGroup>
        </div>

        {!parsedQuery.commandOnly && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-surface px-3 py-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl<ThreadSearchScope>
                value={effectiveScope}
                onValueChange={setScope}
                ariaLabel={t("threadSearch.scopeLabel")}
                size="xs"
                className="bg-popover"
                options={[
                  {
                    value: "current",
                    label: activeWorkspace
                      ? t("threadSearch.scopeCurrentWorkspaceNamed", {
                          name: activeWorkspace.name,
                        })
                      : t("threadSearch.scopeCurrentWorkspace"),
                    disabled: activeWorkspaceId === null,
                    testId: "thread-search-scope-current",
                  },
                  {
                    value: "all",
                    label: t("threadSearch.scopeAllWorkspaces"),
                    testId: "thread-search-scope-all",
                  },
                ]}
              />

              <Button
                type="button"
                variant={includeArchived ? "secondary" : "ghost"}
                size="xs"
                aria-pressed={includeArchived}
                data-testid="thread-search-include-archived"
                onClick={() => setIncludeArchived((prev) => !prev)}
                className={
                  includeArchived
                    ? "border border-border text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }
              >
                {t("threadSearch.includeArchived")}
              </Button>
            </div>

            {shouldSearchThreads && response && !loading && (
              <span className="font-mono text-xs tabular-nums text-subtle-foreground">
                {response.truncated
                  ? t("threadSearch.resultCountTruncated", {
                      count: response.hits.length,
                    })
                  : t("threadSearch.resultCount", {
                      count: response.hits.length,
                    })}
              </span>
            )}
          </div>
        )}

        {shouldSearchThreads && response?.degradedShortQuery && (
          <StatusAlert
            tone="info"
            density="compact"
            data-testid="thread-search-short-notice"
            icon={<Info />}
            description={t("threadSearch.shortQueryNotice")}
            className="rounded-none border-0 border-b border-border-subtle px-4"
          />
        )}

        {shouldSearchThreads && response?.truncated && (
          <StatusAlert
            tone="warning"
            density="compact"
            data-testid="thread-search-truncated-notice"
            icon={<AlertTriangle />}
            description={t("threadSearch.truncatedNotice")}
            className="rounded-none border-0 border-b border-border-subtle px-4"
          />
        )}

        <div
          id={listboxId}
          ref={listRef}
          role="listbox"
          aria-label={t("threadSearch.title")}
          data-testid="thread-search-results"
          className="max-h-[min(440px,calc(100dvh-240px))] min-h-36 overflow-y-auto px-2 py-2"
        >
          {searchError ? (
            <StatusAlert
              tone="destructive"
              description={searchError}
              className="m-2"
            />
          ) : loading && unifiedRows.length === 0 ? (
            <div className="flex items-center justify-center gap-2 px-4 py-10 text-sm text-muted-foreground">
              <Spinner className="size-4" />
              <span>{t("threadSearch.loading")}</span>
            </div>
          ) : unifiedRows.length === 0 ? (
            <EmptyState
              compact
              data-testid="thread-search-empty"
              title={
                hasQuery
                  ? t("threadSearch.emptyMatches", { query: trimmedQuery })
                  : t("threadSearch.emptyRecent")
              }
              description={
                shouldSearchThreads ? t("threadSearch.emptyHint") : undefined
              }
              action={
                shouldSearchThreads && effectiveScope === "current" ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setScope("all")}
                  >
                    {t("threadSearch.switchToAllWorkspaces")}
                  </Button>
                ) : undefined
              }
              className="py-10"
            />
          ) : (
            <CommandPaletteResultsList
              listboxId={listboxId}
              groupedCommands={groupedCommands}
              groupedHits={grouped}
              fileHits={visibleFileHits}
              shouldSearchThreads={shouldSearchThreads}
              trimmedQuery={trimmedQuery}
              activeSelectedIndex={activeSelectedIndex}
              onHover={setSelectedIndex}
              onSelectHit={handleSelectHit}
              onSelectFile={handleSelectFile}
            />
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border-subtle bg-surface px-3 py-2 text-sm text-subtle-foreground">
          <span className="inline-flex items-center gap-1.5">
            <CornerDownLeft className="size-3" />
            <span>{t("threadSearch.keyboardHint")}</span>
          </span>
        </div>
      </AppDialogContent>
    </Dialog>
  );
}
