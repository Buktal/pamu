/**
 * Floating Mod+K command palette dialog.
 * Pairs a clean two-zone spotlight input with instant command, workspace, settings,
 * active-chat FTS5, and active-workspace file results.
 */

import {
  SEARCH_MAX_RESULTS,
  type ThreadSearchHit,
  type WorkspaceFileEntry,
} from "@pamu/contracts";
import { Search, X } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ShortcutKbd } from "@/components/FormField";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog } from "@/components/ui/dialog";
import { CommandPaletteResultsList } from "./CommandPaletteRows";
import type { GroupedCommandPaletteEntries } from "./commandPaletteModel";
import type { GroupedThreadSearchHits } from "./threadSearchModel";
import { useThreadSearchDialogState } from "./useThreadSearchDialogState";

// Renders error, loading, empty, or grouped command/chat/file results inside the listbox.
export function ThreadSearchResultsBody({
  listboxId,
  searchError,
  loading,
  unifiedRowCount,
  trimmedQuery,
  shouldSearchThreads,
  groupedCommands,
  groupedHits,
  fileHits,
  activeSelectedIndex,
  isMac = false,
  onHover,
  onSelectHit,
  onSelectFile,
}: {
  listboxId: string;
  searchError: string | null;
  loading: boolean;
  unifiedRowCount: number;
  trimmedQuery: string;
  shouldSearchThreads: boolean;
  groupedCommands: GroupedCommandPaletteEntries;
  groupedHits: GroupedThreadSearchHits;
  fileHits: readonly WorkspaceFileEntry[];
  activeSelectedIndex: number;
  isMac?: boolean;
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
      <div
        data-testid="thread-search-empty"
        className="px-4 py-10 text-center text-sm text-subtle-foreground"
      >
        {t("threadSearch.emptyResults")}
      </div>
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
      isMac={isMac}
      onHover={onHover}
      onSelectHit={onSelectHit}
      onSelectFile={onSelectFile}
    />
  );
}

// Single-purpose floating command palette bound to Mod+K and the sidebar search trigger.
export function CommandPaletteDialog() {
  const listboxId = useId();
  const {
    t,
    open,
    isMac,
    setCommandPaletteOpen,
    query,
    setQuery,
    response,
    loading,
    searchError,
    handleCompositionStart,
    handleCompositionEnd,
    handleHoverRow,
    handleListMouseMove,
    inputRef,
    listRef,
    trimmedQuery,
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
        className="top-14 flex max-h-[calc(100dvh-6rem)] max-w-xl translate-y-0 flex-col gap-0 overflow-hidden border-border-hover p-0 shadow-md sm:top-20"
      >
        <AppDialogTitle className="sr-only">
          {t("threadSearch.title")}
        </AppDialogTitle>
        <AppDialogDescription className="sr-only">
          {t("threadSearch.description")}
        </AppDialogDescription>

        <div className="flex h-13 shrink-0 items-center gap-2.5 rounded-t-xl px-4.5 focus-within:ring-2 focus-within:ring-ring/50 focus-within:ring-inset forced-colors:focus-within:outline-2 forced-colors:focus-within:-outline-offset-2 forced-colors:focus-within:outline-solid">
          <Search
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground"
          />
          <input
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
            className="h-full min-w-0 flex-1 bg-transparent text-lg font-normal text-foreground placeholder:text-placeholder-foreground outline-none"
          />
          {(loading || hasAnyQueryText) && (
            <div className="flex shrink-0 items-center gap-1.5">
              {loading && (
                <AppSpinner className="size-4 shrink-0 text-muted-foreground" />
              )}
              {hasAnyQueryText && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("threadSearch.clearQuery")}
                  onClick={() => {
                    setQuery("");
                    inputRef.current?.focus();
                  }}
                  className="shrink-0 rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
                >
                  <X className="size-3.5" />
                </Button>
              )}
            </div>
          )}
          {!loading && !hasAnyQueryText && (
            <ShortcutKbd className="hidden h-5 shrink-0 border-0 bg-tag px-1.5 font-mono text-xs font-medium text-muted-foreground sm:inline-flex">
              Esc
            </ShortcutKbd>
          )}
        </div>

        <div
          aria-hidden="true"
          className="mx-4.5 border-t border-border-subtle"
        />

        {shouldSearchThreads && response?.truncated && (
          <p
            role="status"
            data-testid="thread-search-truncated-notice"
            className="m-0 border-b border-border-subtle px-4.5 py-1.5 text-xs text-subtle-foreground"
          >
            {t("threadSearch.truncatedNotice", { max: SEARCH_MAX_RESULTS })}
          </p>
        )}

        <div
          id={listboxId}
          ref={listRef}
          role="listbox"
          aria-label={t("threadSearch.title")}
          data-testid="thread-search-results"
          onMouseMove={handleListMouseMove}
          className="min-h-0 flex-1 overflow-y-auto p-2 [scrollbar-gutter:stable]"
        >
          <ThreadSearchResultsBody
            listboxId={listboxId}
            searchError={searchError}
            loading={loading}
            unifiedRowCount={unifiedRows.length}
            trimmedQuery={trimmedQuery}
            shouldSearchThreads={shouldSearchThreads}
            groupedCommands={groupedCommands}
            groupedHits={grouped}
            fileHits={visibleFileHits}
            activeSelectedIndex={activeSelectedIndex}
            isMac={isMac}
            onHover={handleHoverRow}
            onSelectHit={handleSelectHit}
            onSelectFile={handleSelectFile}
          />
        </div>
      </AppDialogContent>
    </Dialog>
  );
}
