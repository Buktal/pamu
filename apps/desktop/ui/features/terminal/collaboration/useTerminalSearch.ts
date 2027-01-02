/**
 * Scoped React hook managing `@xterm/addon-search` query/option state, live result tracking,
 * theme-synchronized decorations, and pane-scoped `Mod+F` / `Escape` shortcuts.
 */
import type { ISearchOptions, SearchAddon } from "@xterm/addon-search";
import type { Terminal } from "@xterm/xterm";
import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { readTerminalSearchDecorations } from "@/features/terminal/terminalTheme";
import { useShortcut } from "@/lib/shortcuts";
import { isValidTerminalSearchRegex } from "./TerminalSearchBar";

// Returns whether a keyboard event target or active element is contained inside `container`.
export function isEventInsideTerminalPane(
  event: KeyboardEvent,
  container: HTMLElement | null,
): boolean {
  if (!container) return false;
  const target = event.target as Node | null;
  const activeEl =
    typeof document !== "undefined" ? document.activeElement : null;
  return (
    (target !== null && container.contains(target)) ||
    (activeEl !== null && container.contains(activeEl))
  );
}

// Builds `@xterm/addon-search` options pairing active flags with current semantic theme decorations.
function buildSearchOptions(
  caseSensitive: boolean,
  regex: boolean,
  incremental = false,
): ISearchOptions {
  return {
    caseSensitive,
    regex,
    incremental,
    decorations: readTerminalSearchDecorations(),
  };
}

// Executes a forward or backward search on `SearchAddon` with semantic theme decorations.
function executeTerminalSearch(params: {
  addon: SearchAddon | null;
  direction: "next" | "prev";
  query: string;
  caseSensitive: boolean;
  regex: boolean;
  incremental: boolean;
  onResetResult: () => void;
}): void {
  const {
    addon,
    direction,
    query,
    caseSensitive,
    regex,
    incremental,
    onResetResult,
  } = params;
  if (!addon) return;
  if (!query || !isValidTerminalSearchRegex(query, regex)) {
    addon.clearDecorations();
    onResetResult();
    return;
  }
  const opts = buildSearchOptions(caseSensitive, regex, incremental);
  if (direction === "prev") {
    addon.findPrevious(query, opts);
  } else {
    addon.findNext(query, opts);
  }
}

// Extracts a short single-line selection from xterm to seed the search input on open.
function extractSeedSearchQuery(term: Terminal | null): string | null {
  if (!term?.hasSelection()) return null;
  const selected = term.getSelection().trim();
  if (
    selected.length === 0 ||
    selected.includes("\n") ||
    selected.length > 120
  ) {
    return null;
  }
  return selected;
}

// Coordinates in-pane search bar visibility, options, xterm SearchAddon calls, and scoped Mod+F / Escape shortcuts.
export function useTerminalSearch(params: {
  searchRequestNonce: number;
  containerRef: RefObject<HTMLDivElement | null>;
  termRef: RefObject<Terminal | null>;
  searchAddonRef: RefObject<SearchAddon | null>;
}) {
  const { searchRequestNonce, containerRef, termRef, searchAddonRef } = params;

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [focusNonce, setFocusNonce] = useState(0);
  const [result, setResult] = useState({ index: -1, count: 0 });

  // Track initial nonce so remounting a pane never replays a stale toolbar click.
  const lastHandledSearchNonceRef = useRef(searchRequestNonce);
  const stateRef = useRef({ open, query, caseSensitive, regex });
  stateRef.current = { open, query, caseSensitive, regex };

  // Executes a forward or backward search on `SearchAddon` with semantic theme decorations.
  const runSearch = useCallback(
    (
      direction: "next" | "prev",
      nextQuery: string,
      nextCaseSensitive: boolean,
      nextRegex: boolean,
      incremental = false,
    ) => {
      executeTerminalSearch({
        addon: searchAddonRef.current,
        direction,
        query: nextQuery,
        caseSensitive: nextCaseSensitive,
        regex: nextRegex,
        incremental,
        onResetResult: () => setResult({ index: -1, count: 0 }),
      });
    },
    [searchAddonRef],
  );

  // Refreshes search decorations live when the app theme toggles between light and dark.
  const refreshThemeDecorations = useCallback(() => {
    const current = stateRef.current;
    if (!current.open || !current.query) return;
    runSearch(
      "next",
      current.query,
      current.caseSensitive,
      current.regex,
      true,
    );
  }, [runSearch]);

  // Opens and focuses the pane's search bar, seeding a single-line terminal selection when closed.
  const openSearchBar = useCallback(() => {
    if (!stateRef.current.open) {
      const seed = extractSeedSearchQuery(termRef.current);
      if (seed !== null) setQuery(seed);
    }
    setOpen(true);
    setFocusNonce((n) => n + 1);
  }, [termRef]);

  // Closes the search bar, clears xterm highlight decorations, and restores terminal focus.
  const closeSearchBar = useCallback(() => {
    setOpen(false);
    setResult({ index: -1, count: 0 });
    searchAddonRef.current?.clearDecorations();
    termRef.current?.focus();
  }, [searchAddonRef, termRef]);

  // Clears the current search query and removes all match decorations while keeping the bar open.
  const clearQuery = useCallback(() => {
    setQuery("");
    searchAddonRef.current?.clearDecorations();
    setResult({ index: -1, count: 0 });
  }, [searchAddonRef]);

  // Updates result match counters from `SearchAddon.onDidChangeResults`.
  const handleResultsChange = useCallback((index: number, count: number) => {
    setResult({ index, count });
  }, []);

  // Scopes Mod+F to this terminal pane whenever focus resides inside this pane container.
  useShortcut(
    "find-in-thread",
    (event) => {
      if (!isEventInsideTerminalPane(event, containerRef.current)) return false;
      openSearchBar();
      return true;
    },
    { priority: 40, allowWhenModalOpen: false, containerRef },
  );

  // Scopes Escape strictly to this terminal pane so sibling panes and thread search are never hijacked.
  useShortcut(
    "close-view",
    (event) => {
      if (!open || !isEventInsideTerminalPane(event, containerRef.current)) {
        return false;
      }
      closeSearchBar();
      return true;
    },
    { priority: 40, allowWhenModalOpen: false, containerRef },
  );

  // Clears match highlights cleanly when switching which session is attached in this pane.
  const resetSearchResults = useCallback(() => {
    searchAddonRef.current?.clearDecorations();
    setResult({ index: -1, count: 0 });
  }, [searchAddonRef]);

  // Re-runs incremental search when the query or search toggles change outside active IME composition.
  useEffect(() => {
    if (!open || composing) return;
    runSearch("next", query, caseSensitive, regex, true);
  }, [caseSensitive, composing, open, query, regex, runSearch]);

  // Opens search only when `searchRequestNonce` advances strictly past the last handled value.
  useEffect(() => {
    if (searchRequestNonce > lastHandledSearchNonceRef.current) {
      lastHandledSearchNonceRef.current = searchRequestNonce;
      openSearchBar();
    }
  }, [openSearchBar, searchRequestNonce]);

  return {
    open,
    query,
    caseSensitive,
    regex,
    focusNonce,
    result,
    setQuery,
    setComposing,
    toggleCaseSensitive: () => setCaseSensitive((prev) => !prev),
    toggleRegex: () => setRegex((prev) => !prev),
    clearQuery,
    openSearchBar,
    closeSearchBar,
    refreshThemeDecorations,
    resetSearchResults,
    handleResultsChange,
    findNext: () => runSearch("next", query, caseSensitive, regex),
    findPrev: () => runSearch("prev", query, caseSensitive, regex),
  };
}
