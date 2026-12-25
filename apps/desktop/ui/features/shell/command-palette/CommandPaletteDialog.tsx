/**
 * Unified Mod+K command palette and workspace/global full-text thread search dialog.
 * Combines instant command/workspace/settings matching with debounced Rust FTS5 thread search,
 * highlighted snippets, unified keyboard navigation, and cross-page turn jumping.
 */

import type {
  ThreadSearchHit,
  ThreadSearchResponse,
  Workspace,
  WorkspaceFileEntry,
} from "@pamu/contracts";
import { AlertTriangle, Check, Info, Search, X } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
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
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog } from "@/components/ui/dialog";
import { CommandPaletteResultsList } from "./CommandPaletteRows";
import type { GroupedCommandPaletteEntries } from "./commandPaletteModel";
import type {
  GroupedThreadSearchHits,
  ThreadSearchScope,
} from "./threadSearchModel";
import { useThreadSearchDialogState } from "./useThreadSearchDialogState";

// Renders the workspace scope switcher, archive toggle, and match counter bar.
function ThreadSearchScopeBar({
  effectiveScope,
  activeWorkspace,
  activeWorkspaceId,
  includeArchived,
  shouldSearchThreads,
  response,
  loading,
  onScopeChange,
  onToggleIncludeArchived,
}: {
  effectiveScope: ThreadSearchScope;
  activeWorkspace: Workspace | null;
  activeWorkspaceId: string | null;
  includeArchived: boolean;
  shouldSearchThreads: boolean;
  response: ThreadSearchResponse | null;
  loading: boolean;
  onScopeChange: (scope: ThreadSearchScope) => void;
  onToggleIncludeArchived: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-surface px-3 py-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <SegmentedControl<ThreadSearchScope>
          value={effectiveScope}
          onValueChange={onScopeChange}
          ariaLabel={t("threadSearch.scopeLabel")}
          size="xs"
          className="max-w-full bg-popover"
          options={[
            {
              value: "current",
              label: activeWorkspace ? (
                <span className="inline-block max-w-36 truncate align-bottom">
                  {t("threadSearch.scopeCurrentWorkspaceNamed", {
                    name: activeWorkspace.name,
                  })}
                </span>
              ) : (
                t("threadSearch.scopeCurrentWorkspace")
              ),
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

        <div
          aria-hidden="true"
          className="h-4 w-px shrink-0 bg-border-subtle"
        />

        <Button
          type="button"
          variant={includeArchived ? "secondary" : "ghost"}
          size="xs"
          aria-pressed={includeArchived}
          data-testid="thread-search-include-archived"
          onClick={onToggleIncludeArchived}
          className={
            includeArchived
              ? "gap-1 border border-border text-foreground"
              : "gap-1 text-muted-foreground hover:text-foreground"
          }
        >
          {includeArchived && <Check className="size-3 shrink-0" />}
          <span>{t("threadSearch.includeArchived")}</span>
        </Button>
      </div>

      <span
        aria-live="polite"
        className="font-mono text-xs tabular-nums text-subtle-foreground"
      >
        {shouldSearchThreads && response && !loading
          ? response.truncated
            ? t("threadSearch.resultCountTruncated", {
                count: response.hits.length,
              })
            : t("threadSearch.resultCount", {
                count: response.hits.length,
              })
          : ""}
      </span>
    </div>
  );
}

// Renders error, loading, empty, or grouped command/file/thread search results inside the listbox.
export function ThreadSearchResultsBody({
  listboxId,
  searchError,
  loading,
  unifiedRowCount,
  hasQuery,
  trimmedQuery,
  shouldSearchThreads,
  effectiveScope,
  groupedCommands,
  groupedHits,
  fileHits,
  activeSelectedIndex,
  onSwitchToAllWorkspaces,
  onHover,
  onSelectHit,
  onSelectFile,
}: {
  listboxId: string;
  searchError: string | null;
  loading: boolean;
  unifiedRowCount: number;
  hasQuery: boolean;
  trimmedQuery: string;
  shouldSearchThreads: boolean;
  effectiveScope: ThreadSearchScope;
  groupedCommands: GroupedCommandPaletteEntries;
  groupedHits: GroupedThreadSearchHits;
  fileHits: readonly WorkspaceFileEntry[];
  activeSelectedIndex: number;
  onSwitchToAllWorkspaces: () => void;
  onHover: (index: number) => void;
  onSelectHit: (hit: ThreadSearchHit) => void;
  onSelectFile: (entry: WorkspaceFileEntry) => void;
}) {
  const { t } = useTranslation();
  if (loading && unifiedRowCount === 0) {
    return (
      <div className="flex items-center justify-center gap-2 px-4 py-10 text-sm text-muted-foreground">
        <AppSpinner className="size-4" />
        <span>{t("threadSearch.loading")}</span>
      </div>
    );
  }
  if (unifiedRowCount === 0) {
    if (searchError) {
      return (
        <StatusAlert
          data-testid="thread-search-inline-error"
          tone="destructive"
          description={searchError}
          className="m-2"
        />
      );
    }
    return (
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
              onClick={onSwitchToAllWorkspaces}
            >
              {t("threadSearch.switchToAllWorkspaces")}
            </Button>
          ) : undefined
        }
        className="py-10"
      />
    );
  }
  return (
    <CommandPaletteResultsList
      listboxId={listboxId}
      groupedCommands={groupedCommands}
      groupedHits={groupedHits}
      fileHits={fileHits}
      shouldSearchThreads={shouldSearchThreads}
      threadSearchError={searchError}
      trimmedQuery={trimmedQuery}
      activeSelectedIndex={activeSelectedIndex}
      onHover={onHover}
      onSelectHit={onSelectHit}
      onSelectFile={onSelectFile}
    />
  );
}

// Unified command palette & full-text search dialog bound to Mod+K and sidebar trigger.
export function CommandPaletteDialog() {
  const listboxId = useId();
  const {
    t,
    open,
    setCommandPaletteOpen,
    activeWorkspace,
    activeWorkspaceId,
    query,
    setQuery,
    setScope,
    includeArchived,
    setIncludeArchived,
    response,
    loading,
    searchError,
    handleCompositionStart,
    handleCompositionEnd,
    handleHoverRow,
    handleListMouseMove,
    inputRef,
    listRef,
    effectiveScope,
    parsedQuery,
    trimmedQuery,
    hasQuery,
    shouldSearchThreads,
    groupedCommands,
    grouped,
    visibleFileHits,
    unifiedRows,
    activeSelectedIndex,
    activeOptionId,
    handleSelectHit,
    handleSelectFile,
    handleInputKeyDown,
  } = useThreadSearchDialogState(listboxId);

  const hasAnyQueryText = query.trim().length > 0;

  return (
    <Dialog open={open} onOpenChange={setCommandPaletteOpen}>
      <AppDialogContent
        showCloseButton={false}
        data-testid="thread-search-dialog"
        className="top-10 flex max-h-[calc(100dvh-5rem)] max-w-lg translate-y-0 flex-col gap-0 overflow-hidden border-border p-0 shadow-lg sm:top-16 sm:max-w-lg"
      >
        <AppDialogTitle className="sr-only">
          {t("threadSearch.title")}
        </AppDialogTitle>
        <AppDialogDescription className="sr-only">
          {t("threadSearch.description")}
        </AppDialogDescription>

        <div className="shrink-0 border-b border-border px-2 py-1.5">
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
              onCompositionStart={handleCompositionStart}
              onCompositionEnd={handleCompositionEnd}
              onKeyDown={handleInputKeyDown}
              placeholder={t("threadSearch.inputPlaceholder")}
              aria-label={t("threadSearch.inputLabel")}
              data-testid="thread-search-input"
              className="text-base"
            />
            {(loading || hasAnyQueryText) && (
              <InputGroupAddon align="inline-end" className="pr-0">
                {loading && (
                  <AppSpinner className="size-3.5 shrink-0 text-muted-foreground" />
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
          <ThreadSearchScopeBar
            effectiveScope={effectiveScope}
            activeWorkspace={activeWorkspace}
            activeWorkspaceId={activeWorkspaceId}
            includeArchived={includeArchived}
            shouldSearchThreads={shouldSearchThreads}
            response={response}
            loading={loading}
            onScopeChange={setScope}
            onToggleIncludeArchived={() => setIncludeArchived((prev) => !prev)}
          />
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
          onMouseMove={handleListMouseMove}
          className="min-h-0 flex-1 overflow-y-auto px-2 py-2 [scrollbar-gutter:stable]"
        >
          <ThreadSearchResultsBody
            listboxId={listboxId}
            searchError={searchError}
            loading={loading}
            unifiedRowCount={unifiedRows.length}
            hasQuery={hasQuery}
            trimmedQuery={trimmedQuery}
            shouldSearchThreads={shouldSearchThreads}
            effectiveScope={effectiveScope}
            groupedCommands={groupedCommands}
            groupedHits={grouped}
            fileHits={visibleFileHits}
            activeSelectedIndex={activeSelectedIndex}
            onSwitchToAllWorkspaces={() => setScope("all")}
            onHover={handleHoverRow}
            onSelectHit={handleSelectHit}
            onSelectFile={handleSelectFile}
          />
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border-subtle bg-surface px-3 py-2 text-sm text-subtle-foreground">
          <span>{t("threadSearch.keyboardHint")}</span>
        </div>
      </AppDialogContent>
    </Dialog>
  );
}
