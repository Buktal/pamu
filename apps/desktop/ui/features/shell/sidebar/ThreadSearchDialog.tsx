/**
 * Workspace and global full-text search dialog (Mod+K or sidebar trigger).
 * Queries active threads via Rust FTS5 / bounded short-scan IPC with debouncing, stale-response guards,
 * highlighted snippets, keyboard navigation, and cross-page turn jumping.
 */

import type {
  Thread,
  ThreadSearchHit,
  ThreadSearchMatchKind,
  ThreadSearchResponse,
} from "@pamu/contracts";
import { debounce } from "es-toolkit";
import {
  AlertTriangle,
  CornerDownLeft,
  Info,
  MessageSquareText,
  Search,
  Sparkles,
  User,
  X,
} from "lucide-react";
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
import { StatusBadge } from "@/components/StatusBadge";
import { Dialog } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { useUnsavedGuardStore } from "@/features/workspace-pane/unsaved-guard";
import {
  formatRelativeTime,
  providerDisplayLabel,
  useActiveWorkspace,
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/features/workspaces";
import { extractErrorMessage } from "@/i18n";
import { isImeComposing } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import {
  useDialogStore,
  useNavigationStore,
  useThreadNavigationStore,
} from "@/state";
import {
  buildSearchHighlightSegments,
  groupSearchHits,
  resolveDefaultSearchScope,
  searchHitKey,
  stepSearchSelectionIndex,
  type ThreadSearchScope,
} from "./threadSearchModel";

const SEARCH_DEBOUNCE_MS = 140;
const RECENT_THREAD_LIMIT = 8;

// Renders text with safe semantic <mark> spans highlighting matched query terms.
function HighlightedSnippet({ text, query }: { text: string; query: string }) {
  const segments = useMemo(
    () => buildSearchHighlightSegments(text, query),
    [query, text],
  );
  return (
    <>
      {segments.map((segment) =>
        segment.matched ? (
          <mark
            key={`m-${segment.start}`}
            className="rounded-sm bg-find-highlight px-0.5 text-foreground"
          >
            {segment.text}
          </mark>
        ) : (
          <span key={`t-${segment.start}`}>{segment.text}</span>
        ),
      )}
    </>
  );
}

// Maps a search match kind to its localized StatusBadge label and icon.
function MatchKindBadge({ kind }: { kind: ThreadSearchMatchKind }) {
  const { t } = useTranslation();
  if (kind === "title") {
    return (
      <StatusBadge tone="neutral" className="shrink-0 gap-1 font-normal">
        <MessageSquareText className="size-3" />
        <span>{t("threadSearch.kindTitle")}</span>
      </StatusBadge>
    );
  }
  if (kind === "user") {
    return (
      <StatusBadge tone="neutral" className="shrink-0 gap-1 font-normal">
        <User className="size-3" />
        <span>{t("threadSearch.kindUser")}</span>
      </StatusBadge>
    );
  }
  return (
    <StatusBadge tone="neutral" className="shrink-0 gap-1 font-normal">
      <Sparkles className="size-3" />
      <span>{t("threadSearch.kindAssistant")}</span>
    </StatusBadge>
  );
}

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

// Global command-style dialog for searching active thread titles and conversation history.
export function ThreadSearchDialog() {
  const { t, i18n } = useTranslation();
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
  const requestWorkspaceSwitch = useUnsavedGuardStore(
    (state) => state.requestWorkspaceSwitch,
  );
  const { workspaces } = useWorkspacesQuery();
  const { threads } = useThreadsQuery();
  const activeWorkspace = useActiveWorkspace(workspaces);

  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<ThreadSearchScope>(() =>
    resolveDefaultSearchScope(activeWorkspaceId),
  );
  const [response, setResponse] = useState<ThreadSearchResponse | null>(null);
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
  const trimmedQuery = query.trim();
  const hasQuery = trimmedQuery.length > 0;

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
    setResponse(null);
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
          requestId: number;
          errorFallback: string;
        }) => {
          void searchThreads({
            query: params.query,
            workspaceId: params.workspaceId,
            limit: null,
          })
            .then((result) => {
              if (requestIdRef.current !== params.requestId) return;
              setResponse(result);
              setSelectedIndex(result.hits.length > 0 ? 0 : -1);
              setLoading(false);
            })
            .catch((error) => {
              if (requestIdRef.current !== params.requestId) return;
              setResponse(null);
              setSearchError(
                extractErrorMessage(error) || params.errorFallback,
              );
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
    if (!open) {
      debouncedSearch.cancel();
      return;
    }
    if (!hasQuery) {
      debouncedSearch.cancel();
      requestIdRef.current += 1;
      setResponse(null);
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
      requestId,
      errorFallback: t("threadSearch.errorFallback"),
    });
  }, [debouncedSearch, hasQuery, open, scopedWorkspaceId, t, trimmedQuery]);

  const recentHits = useMemo<ThreadSearchHit[]>(() => {
    if (hasQuery) return [];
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
  }, [hasQuery, scopedWorkspaceId, t, threads, workspaceNameById]);

  const grouped = useMemo(
    () => groupSearchHits(hasQuery ? (response?.hits ?? []) : recentHits),
    [hasQuery, recentHits, response?.hits],
  );
  const flatHits = grouped.flatHits;
  const activeSelectedIndex =
    flatHits.length === 0
      ? -1
      : selectedIndex >= 0 && selectedIndex < flatHits.length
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

  // Opens the chosen search hit, guarding cross-workspace jumps with unsaved buffers while leaving same-workspace jumps immediate.
  const handleSelectHit = useCallback(
    (hit: ThreadSearchHit) => {
      const proceed = () => {
        openSearchHit({
          threadId: hit.threadId,
          workspaceId: hit.workspaceId,
          turnId: hit.turnId,
          query: hasQuery ? trimmedQuery : "",
          matchKind:
            hit.kind === "assistant"
              ? "assistant"
              : hit.kind === "user"
                ? "user"
                : undefined,
        });
      };
      const immediate = requestWorkspaceSwitch({
        fromWorkspaceId: activeWorkspaceId,
        toWorkspaceId: hit.workspaceId,
        onProceed: proceed,
      });
      if (!immediate) {
        setSearchDialogOpen(false);
      }
    },
    [
      activeWorkspaceId,
      hasQuery,
      openSearchHit,
      requestWorkspaceSwitch,
      setSearchDialogOpen,
      trimmedQuery,
    ],
  );

  // Drives ArrowUp/ArrowDown/Enter/Escape keyboard navigation while yielding to CJK IME composition.
  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSelectedIndex((prev) =>
        stepSearchSelectionIndex(prev, flatHits.length, 1),
      );
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setSelectedIndex((prev) =>
        stepSearchSelectionIndex(prev, flatHits.length, -1),
      );
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const target =
        activeSelectedIndex >= 0 ? flatHits[activeSelectedIndex] : undefined;
      if (target) {
        handleSelectHit(target);
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setSearchDialogOpen(false);
    }
  };

  // Renders one selectable search hit row with thread title, workspace metadata, match kind, and highlighted snippet.
  const renderHitRow = (hit: ThreadSearchHit, linearIndex: number) => {
    const isSelected = linearIndex === activeSelectedIndex;
    const titleText = hit.threadTitle ?? t("thread.untitled");
    const workspaceLabel = hit.workspaceName ?? hit.workspacePath;
    const timestamp = formatRelativeTime(hit.matchedAt, i18n.language);
    const isMessageHit = hit.kind !== "title";

    return (
      <button
        key={searchHitKey(hit)}
        id={`${listboxId}-option-${linearIndex}`}
        type="button"
        role="option"
        aria-selected={isSelected}
        data-testid="thread-search-hit"
        data-search-index={linearIndex}
        data-hit-kind={hit.kind}
        data-thread-id={hit.threadId}
        data-turn-id={hit.turnId ?? ""}
        onMouseEnter={() => setSelectedIndex(linearIndex)}
        onClick={() => handleSelectHit(hit)}
        className={cn(
          "flex w-full flex-col gap-1 rounded-lg px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          isSelected
            ? "bg-selected text-foreground"
            : "text-foreground hover:bg-surface-hover",
        )}
      >
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {hasQuery && <MatchKindBadge kind={hit.kind} />}
            <span className="min-w-0 truncate text-ui-control font-medium text-foreground">
              {hasQuery && hit.kind === "title" ? (
                <HighlightedSnippet text={titleText} query={trimmedQuery} />
              ) : (
                titleText
              )}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2 text-ui-xs text-subtle-foreground">
            <span className="max-w-28 truncate">{workspaceLabel}</span>
            <span className="font-mono tabular-nums">{timestamp}</span>
          </div>
        </div>

        {isMessageHit && (
          <p className="line-clamp-2 pl-0.5 text-ui-sm text-muted-foreground">
            <HighlightedSnippet text={hit.snippet} query={trimmedQuery} />
          </p>
        )}
      </button>
    );
  };

  return (
    <Dialog open={open} onOpenChange={setSearchDialogOpen}>
      <AppDialogContent
        showCloseButton={false}
        data-testid="thread-search-dialog"
        className="gap-0 overflow-hidden p-0 sm:max-w-2xl"
      >
        <AppDialogTitle className="sr-only">
          {t("threadSearch.title")}
        </AppDialogTitle>
        <AppDialogDescription className="sr-only">
          {t("threadSearch.description")}
        </AppDialogDescription>

        <AppInputGroup className="h-auto rounded-none border-0 border-b border-border-subtle bg-transparent px-4 py-2 has-[[data-slot=input-group-control]:focus-visible]:border-border-subtle has-[[data-slot=input-group-control]:focus-visible]:ring-0">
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
            className="text-ui-base"
          />
          {(loading || hasQuery) && (
            <InputGroupAddon align="inline-end" className="pr-0">
              {loading && (
                <Spinner className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              {hasQuery && (
                <InputGroupButton
                  size="icon-xs"
                  aria-label={t("threadSearch.clearQuery")}
                  onClick={() => {
                    setQuery("");
                    inputRef.current?.focus();
                  }}
                  className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                >
                  <X className="size-3.5" />
                </InputGroupButton>
              )}
            </InputGroupAddon>
          )}
        </AppInputGroup>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-surface px-4 py-2">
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

          {hasQuery && response && !loading && (
            <span className="font-mono text-ui-xs tabular-nums text-subtle-foreground">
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

        {hasQuery && response?.degradedShortQuery && (
          <StatusAlert
            tone="info"
            density="compact"
            data-testid="thread-search-short-notice"
            icon={<Info />}
            description={t("threadSearch.shortQueryNotice")}
            className="rounded-none border-0 border-b border-border-subtle px-4"
          />
        )}

        {hasQuery && response?.truncated && (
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
          className="max-h-96 min-h-40 overflow-y-auto px-2 py-2"
        >
          {searchError ? (
            <StatusAlert
              tone="destructive"
              description={searchError}
              className="m-2"
            />
          ) : loading && flatHits.length === 0 ? (
            <div className="flex items-center justify-center gap-2 px-4 py-10 text-ui-control text-muted-foreground">
              <Spinner className="size-4" />
              <span>{t("threadSearch.loading")}</span>
            </div>
          ) : flatHits.length === 0 ? (
            <EmptyState
              compact
              data-testid="thread-search-empty"
              title={
                hasQuery
                  ? t("threadSearch.emptyMatches", { query: trimmedQuery })
                  : t("threadSearch.emptyRecent")
              }
              description={hasQuery ? t("threadSearch.emptyHint") : undefined}
              action={
                hasQuery && effectiveScope === "current" ? (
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
          ) : !hasQuery ? (
            <div className="flex flex-col gap-0.5">
              <div className="px-2.5 py-1 text-ui-xs font-medium text-subtle-foreground">
                {t("threadSearch.recentHeading")}
              </div>
              {flatHits.map((hit, index) => renderHitRow(hit, index))}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {grouped.titleHits.length > 0 && (
                <div
                  data-testid="thread-search-group-title"
                  className="flex flex-col gap-0.5"
                >
                  <div className="px-2.5 py-1 text-ui-xs font-medium text-subtle-foreground">
                    {t("threadSearch.titleMatchesHeading")}
                  </div>
                  {grouped.titleHits.map((hit, index) =>
                    renderHitRow(hit, index),
                  )}
                </div>
              )}

              {grouped.messageHits.length > 0 && (
                <div
                  data-testid="thread-search-group-messages"
                  className="flex flex-col gap-0.5"
                >
                  <div className="px-2.5 py-1 text-ui-xs font-medium text-subtle-foreground">
                    {t("threadSearch.messageMatchesHeading")}
                  </div>
                  {grouped.messageHits.map((hit, index) =>
                    renderHitRow(hit, grouped.titleHits.length + index),
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border-subtle bg-surface px-4 py-2 text-ui-xs text-subtle-foreground">
          <span className="inline-flex items-center gap-1.5">
            <CornerDownLeft className="size-3" />
            <span>{t("threadSearch.keyboardHint")}</span>
          </span>
        </div>
      </AppDialogContent>
    </Dialog>
  );
}
