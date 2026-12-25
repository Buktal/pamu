/**
 * Workspace path search bar with debounced `searchWorkspaceFiles` lookup, CJK IME safety,
 * keyboard Up/Down/Enter/Escape navigation, and instant tree reveal + preview opening.
 */

import { Popover } from "@base-ui/react/popover";
import type { WorkspaceFileEntry } from "@pamu/contracts";
import { cn } from "cn";
import { debounce } from "es-toolkit";
import { Search, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { searchWorkspaceFiles } from "@/agent/client";
import { Pressable } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { AppSpinner } from "@/components/Spinner";
import { extractErrorMessage } from "@/i18n";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import { createImeCompositionGuard } from "@/lib/ime";
import { isImeComposing } from "@/lib/shortcuts";

const SEARCH_DEBOUNCE_MS = 140;
const SEARCH_RESULT_LIMIT = 50;

export interface WorkspaceFileSearchBarProps {
  executionRoot: Pick<
    ExecutionRootContext,
    "workspaceId" | "worktreePath" | "executionPath" | "rootKey"
  >;
  onRevealMatch: (entry: WorkspaceFileEntry) => Promise<void> | void;
}

// Extracts the parent directory portion of a relative path for compact secondary metadata display.
function parentDirectoryLabel(relativePath: string): string | null {
  const slashIndex = relativePath.lastIndexOf("/");
  return slashIndex === -1 ? null : relativePath.slice(0, slashIndex);
}

// Renders the body of the file-search combobox listbox popover.
function WorkspaceFileSearchResults({
  listboxId,
  loading,
  searchError,
  results,
  activeIndex,
  onHoverIndex,
  onSelectEntry,
}: {
  listboxId: string;
  loading: boolean;
  searchError: string | null;
  results: WorkspaceFileEntry[];
  activeIndex: number;
  onHoverIndex: (index: number) => void;
  onSelectEntry: (entry: WorkspaceFileEntry) => void;
}) {
  const { t } = useTranslation();
  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 px-2.5 py-4 text-sm text-muted-foreground">
        <AppSpinner className="size-3.5" />
        <span>{t("files.searching")}</span>
      </div>
    );
  }
  if (searchError) {
    return (
      <div
        data-testid="workspace-files-search-error"
        className="px-2.5 py-3 text-center text-sm text-destructive-surface-foreground"
      >
        {searchError}
      </div>
    );
  }
  if (results.length === 0) {
    return (
      <div className="px-2.5 py-3 text-center text-sm text-muted-foreground">
        {t("files.searchNoMatches")}
      </div>
    );
  }
  return results.map((entry, index) => {
    const parentDir = parentDirectoryLabel(entry.relativePath);
    const isActive = index === activeIndex;
    return (
      <Pressable
        key={entry.relativePath}
        id={`${listboxId}-option-${index}`}
        type="button"
        role="option"
        aria-selected={isActive}
        data-testid="workspace-files-search-hit"
        onMouseEnter={() => onHoverIndex(index)}
        onMouseDown={(event) => {
          event.preventDefault();
          onSelectEntry(entry);
        }}
        className={cn(
          "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
          isActive
            ? "bg-selected text-foreground"
            : "text-foreground hover:bg-surface-hover",
        )}
      >
        <WorkspaceFileIcon
          name={entry.label}
          kind={entry.kind}
          className="size-3.5"
        />
        <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
          <span className="truncate text-sm font-medium">{entry.label}</span>
          {parentDir && (
            <span className="min-w-0 truncate font-mono text-xs text-subtle-foreground">
              {parentDir}
            </span>
          )}
        </div>
      </Pressable>
    );
  });
}

// Renders a compact path-search input with keyboard-navigable results popover anchored above the file tree.
export function WorkspaceFileSearchBar({
  executionRoot,
  onRevealMatch,
}: WorkspaceFileSearchBarProps) {
  const { t } = useTranslation();
  const listboxId = useId();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<WorkspaceFileEntry[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [composing, setComposing] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const requestIdRef = useRef(0);
  const imeGuardRef = useRef(createImeCompositionGuard());

  const debouncedSearch = useMemo(
    () =>
      debounce(
        (params: {
          workspaceId: string;
          worktreePath: string | null;
          query: string;
          reqId: number;
        }) => {
          void searchWorkspaceFiles({
            workspaceId: params.workspaceId,
            worktreePath: params.worktreePath,
            query: params.query,
            limit: SEARCH_RESULT_LIMIT,
          })
            .then((response) => {
              if (requestIdRef.current !== params.reqId) return;
              setResults(response.entries);
              setSearchError(null);
              setActiveIndex(0);
              setLoading(false);
            })
            .catch((error) => {
              if (requestIdRef.current !== params.reqId) return;
              setResults([]);
              setSearchError(extractErrorMessage(error));
              setLoading(false);
            });
        },
        SEARCH_DEBOUNCE_MS,
      ),
    [],
  );

  // Cancels any pending debounced workspace file search on unmount.
  useEffect(() => () => debouncedSearch.cancel(), [debouncedSearch]);

  // Runs debounced execution-root file search whenever the query changes outside active IME composition.
  useEffect(() => {
    if (composing) {
      debouncedSearch.cancel();
      return;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      debouncedSearch.cancel();
      requestIdRef.current += 1;
      setResults([]);
      setSearchError(null);
      setLoading(false);
      setOpen(false);
      setActiveIndex(0);
      return;
    }

    setOpen(true);
    setLoading(true);
    setSearchError(null);
    const reqId = ++requestIdRef.current;
    debouncedSearch({
      workspaceId: executionRoot.workspaceId,
      worktreePath: executionRoot.worktreePath,
      query: trimmed,
      reqId,
    });
  }, [
    composing,
    debouncedSearch,
    executionRoot.workspaceId,
    executionRoot.worktreePath,
    query,
  ]);

  // Commits a selected search match, revealing its full ancestor path in the tree.
  const handleSelectEntry = useCallback(
    (entry: WorkspaceFileEntry) => {
      setOpen(false);
      setQuery("");
      setResults([]);
      void onRevealMatch(entry);
    },
    [onRevealMatch],
  );

  // Handles Up/Down/Enter/Escape keyboard navigation while yielding to active CJK IME composition.
  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (
      isImeComposing(event.nativeEvent) ||
      imeGuardRef.current.isComposingOrRecentlyEnded()
    ) {
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      if (open) {
        setOpen(false);
      } else if (query) {
        setQuery("");
      }
      return;
    }

    if (!open || results.length === 0) return;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % results.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + results.length) % results.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const target = results[activeIndex] ?? results[0];
      if (target) handleSelectEntry(target);
    }
  };

  return (
    <Popover.Root
      open={open}
      onOpenChange={(nextOpen, eventDetails) => {
        if (
          !nextOpen &&
          eventDetails.reason === "outside-press" &&
          containerRef.current?.contains(eventDetails.event.target as Node)
        ) {
          eventDetails.cancel();
          return;
        }
        setOpen(nextOpen);
      }}
    >
      <div ref={containerRef} className="relative min-w-0 flex-1">
        <AppInputGroup className="h-7 rounded-md">
          <InputGroupAddon align="inline-start">
            <Search className="size-3.5 text-subtle-foreground" />
          </InputGroupAddon>
          <AppInputGroupInput
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={open}
            aria-controls={open ? listboxId : undefined}
            aria-activedescendant={
              open && results[activeIndex]
                ? `${listboxId}-option-${activeIndex}`
                : undefined
            }
            aria-autocomplete="list"
            value={query}
            data-testid="workspace-files-search-input"
            aria-label={t("files.searchLabel")}
            placeholder={t("files.searchPlaceholder")}
            onFocus={() => {
              if (query.trim().length > 0) setOpen(true);
            }}
            onCompositionStart={() => {
              imeGuardRef.current.onCompositionStart();
              setComposing(true);
            }}
            onCompositionEnd={(event) => {
              imeGuardRef.current.onCompositionEnd();
              setQuery(event.currentTarget.value);
              setComposing(false);
            }}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          {query.length > 0 && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("files.clearSearch")}
                onClick={() => {
                  setQuery("");
                  setOpen(false);
                  inputRef.current?.focus();
                }}
                className="size-6 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              >
                <X className="size-3.5" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </AppInputGroup>

        <Popover.Portal>
          <Popover.Positioner
            anchor={containerRef}
            side="bottom"
            align="start"
            sideOffset={4}
            className="isolate z-50"
          >
            <Popover.Popup
              initialFocus={false}
              finalFocus={false}
              id={listboxId}
              role="listbox"
              data-testid="workspace-files-search-results"
              aria-label={t("files.searchResultsLabel")}
              className="max-h-72 w-[var(--anchor-width)] overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md outline-none [scrollbar-gutter:stable]"
            >
              <WorkspaceFileSearchResults
                listboxId={listboxId}
                loading={loading}
                searchError={searchError}
                results={results}
                activeIndex={activeIndex}
                onHoverIndex={setActiveIndex}
                onSelectEntry={handleSelectEntry}
              />
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </div>
    </Popover.Root>
  );
}
