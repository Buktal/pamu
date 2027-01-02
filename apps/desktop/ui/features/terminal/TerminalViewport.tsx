/**
 * Pure `@xterm/xterm` viewport wrapping FitAddon, Unicode11Addon, SearchAddon, WebLinksAddon,
 * workspace file-path link provider, right-click context menu (including selection quoting),
 * semantic theme observation, and `TerminalViewportController`.
 * Owns zero PTY lifecycle state; detaches cleanly on unmount so sessions stay alive in Rust.
 */

import {
  type HostPlatform,
  TERMINAL_SCROLLBACK_MAX_LINES,
  type TerminalSessionInfo,
} from "@pamu/contracts";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import {
  prefersReducedMotion,
  subscribeReducedMotion,
} from "@/components/motion";
import {
  AppContextMenuContent,
  AppContextMenuItem,
} from "@/components/Overlays";
import {
  ContextMenu,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { writeClipboardText as writeSystemClipboardText } from "@/lib/clipboard";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import { subscribeTerminalTypography } from "@/lib/theme";
import {
  appToast,
  isBlockingModalOpen,
  selectIsBlockingModalOpen,
  useDialogStore,
  useSettingsStore,
} from "@/state";
import {
  createTerminalPathValidator,
  createTerminalWorkspaceLinkProvider,
  quoteTerminalSelectionToComposer,
  TerminalSearchBar,
  useTerminalSearch,
} from "./collaboration";
import {
  observeTerminalTheme,
  readTerminalTheme,
  readTerminalTypography,
} from "./terminalTheme";
import {
  evaluateTerminalKeyEvent,
  openTerminalWebLink,
  type TerminalConnectionState,
  type TerminalDimensions,
  TerminalViewportController,
} from "./terminalViewportController";

export interface TerminalViewportProps {
  terminalId: string;
  session: TerminalSessionInfo;
  executionRoot?: ExecutionRootContext | null;
  platform: HostPlatform;
  isResizing?: boolean;
  autoFocus?: boolean;
  focusRequestNonce?: number;
  searchRequestNonce?: number;
  quoteRequestNonce?: number;
  onFocusPane?: () => void;
  onEscapeFocus?: () => void;
  allowEscapeFocusInModal?: boolean;
  onSelectionStateChange?: (hasSelection: boolean) => void;
  onSessionChange: (session: TerminalSessionInfo) => void;
  onConnectionStateChange: (
    state: TerminalConnectionState,
    detail?: { droppedBytes?: number; errorMessage?: string },
  ) => void;
  onClosed: (terminalId: string) => void;
  onWriteError?: (error: unknown) => void;
  onClear?: () => void;
  showClear?: boolean;
  showQuoteSelection?: boolean;
  onStop: () => void;
  onRestart: () => void;
}

const SEARCH_HIGHLIGHT_LIMIT = 1_000;

// Writes non-empty plain text to the system clipboard while tolerating unavailable browser permissions cleanly.
async function writeClipboardText(text: string): Promise<void> {
  if (!text) return;
  await writeSystemClipboardText(text);
}

// Reads plain text from the system clipboard without throwing when permissions are unavailable.
async function readClipboardText(): Promise<string> {
  if (typeof navigator === "undefined" || !navigator.clipboard) {
    return "";
  }
  try {
    return await navigator.clipboard.readText();
  } catch {
    return "";
  }
}

// Fits an xterm instance to its live host element and returns the resulting grid dimensions.
function fitTerminalToHost(
  host: HTMLDivElement,
  term: Terminal,
  fitAddon: FitAddon,
): TerminalDimensions | null {
  if (host.clientWidth <= 0 || host.clientHeight <= 0) return null;
  try {
    fitAddon.fit();
  } catch {
    return null;
  }
  return { cols: term.cols, rows: term.rows };
}

// Activates Unicode 11 width calculation, FitAddon, SearchAddon, WebLinksAddon, and workspace path links.
function createXtermInstance(
  host: HTMLDivElement,
  options: {
    getExecutionRoot: () => ExecutionRootContext | null;
    onSearchResultsChange: (resultIndex: number, resultCount: number) => void;
    onHoverPathLinkChange: (hovering: boolean) => void;
  },
): {
  term: Terminal;
  fitAddon: FitAddon;
  searchAddon: SearchAddon;
  disposeAddons: () => void;
} {
  const typography = readTerminalTypography();
  const term = new Terminal({
    cursorBlink: !prefersReducedMotion(),
    cursorStyle: "bar",
    fontFamily: typography.fontFamily,
    fontSize: typography.fontSize,
    lineHeight: typography.lineHeight,
    scrollback: TERMINAL_SCROLLBACK_MAX_LINES,
    theme: readTerminalTheme(),
    // Disable xterm Alt+Click cursor moves so Alt+Click cleanly opens workspace file links in external editor.
    altClickMovesCursor: false,
    // Proposed API is required by official `@xterm/addon-unicode11` (`term.unicode.activeVersion = "11"`).
    allowProposedApi: true,
  });
  const fitAddon = new FitAddon();
  const unicode11Addon = new Unicode11Addon();
  const searchAddon = new SearchAddon({
    highlightLimit: SEARCH_HIGHLIGHT_LIMIT,
  });
  const webLinksAddon = new WebLinksAddon((_event, uri) => {
    void openTerminalWebLink(uri, openExternalUrl).catch((error) => {
      appToast.errorFromUnknown(error, "errors.openExternalUrlFailed");
    });
  });

  term.loadAddon(fitAddon);
  term.loadAddon(unicode11Addon);
  term.unicode.activeVersion = "11";
  term.loadAddon(searchAddon);
  term.loadAddon(webLinksAddon);

  const searchResultsDisposable = searchAddon.onDidChangeResults((event) => {
    options.onSearchResultsChange(event.resultIndex, event.resultCount);
  });

  const validator = createTerminalPathValidator();
  const linkProviderDisposable = term.registerLinkProvider(
    createTerminalWorkspaceLinkProvider({
      term,
      getExecutionRoot: options.getExecutionRoot,
      validator,
      onHoverLinkChange: options.onHoverPathLinkChange,
      onExternalError: (error) => {
        appToast.errorFromUnknown(error, "errors.openExternalEditorFailed");
      },
    }),
  );

  term.open(host);
  return {
    term,
    fitAddon,
    searchAddon,
    disposeAddons: () => {
      linkProviderDisposable.dispose();
      searchResultsDisposable.dispose();
      validator.clear();
    },
  };
}

// Installs IME-safe shortcut bubbling, Shift+Escape focus release, Mod+F search, and single-paste clipboard handlers on xterm.
export function attachTerminalKeyboardPolicy(
  term: Pick<
    Terminal,
    "attachCustomKeyEventHandler" | "hasSelection" | "getSelection" | "blur"
  >,
  controller: Pick<TerminalViewportController, "writeInput">,
  platformRef: { current: HostPlatform },
  handlers: {
    onOpenFind: () => void;
    onEscapeFocus: () => void;
    allowEscapeFocusInModalRef?: { current: boolean };
  },
): void {
  term.attachCustomKeyEventHandler((event) => {
    const decision = evaluateTerminalKeyEvent({
      event,
      platform: platformRef.current,
      hasSelection: term.hasSelection(),
      modalOpen: isBlockingModalOpen(),
      allowEscapeFocusInModal: Boolean(
        handlers.allowEscapeFocusInModalRef?.current,
      ),
      shortcutOverrides: useSettingsStore.getState().settings.shortcutOverrides,
    });
    if (decision.preventDefault) {
      event.preventDefault();
    }
    if (decision.stopPropagation) {
      event.stopPropagation();
    }
    if (decision.action === "copy") {
      void writeClipboardText(term.getSelection());
    } else if (decision.action === "paste") {
      void readClipboardText().then((text) => {
        if (text) void controller.writeInput(text);
      });
    } else if (decision.action === "find") {
      handlers.onOpenFind();
    } else if (decision.action === "escape-focus") {
      term.blur();
      handlers.onEscapeFocus();
    }
    return decision.allowXterm;
  });
}

// Renders bottom-right contextual terminal hints for hovered workspace paths and keyboard focus escape.
export function TerminalViewportHints({
  platform,
  hoveringPathLink,
  terminalFocused,
  escapeHintId,
  showEscapeHint = true,
}: {
  platform: HostPlatform;
  hoveringPathLink: boolean;
  terminalFocused: boolean;
  escapeHintId: string;
  showEscapeHint?: boolean;
}) {
  const { t } = useTranslation();
  const showFocusedEscapeBadge = showEscapeHint && terminalFocused;
  return (
    <>
      {showEscapeHint && (
        <span id={escapeHintId} className="sr-only">
          {t("terminal.escapeFocusHint")}
        </span>
      )}
      {(hoveringPathLink || showFocusedEscapeBadge) && (
        <div className="pointer-events-none absolute right-3 bottom-2 z-20 flex items-center gap-1.5">
          {hoveringPathLink && (
            <div
              data-testid="terminal-path-link-hint"
              aria-live="polite"
              className="rounded-md border border-border bg-popover px-2 py-0.5 text-xs text-popover-foreground shadow-sm"
            >
              {platform === "macos"
                ? t("terminal.pathLinkHoverHintMac")
                : t("terminal.pathLinkHoverHint")}
            </div>
          )}
          {showFocusedEscapeBadge && (
            <div
              data-testid="terminal-focus-escape-hint"
              aria-hidden="true"
              className="rounded-md border border-border bg-popover px-2 py-0.5 text-xs text-popover-foreground shadow-sm"
            >
              {t("terminal.escapeFocusHint")}
            </div>
          )}
        </div>
      )}
    </>
  );
}

// Renders the terminal right-click context menu items for copy, quote, paste, search, clear, stop, and restart.
function TerminalContextMenuItems({
  menuHasSelection,
  isRunning,
  showClear,
  showQuoteSelection,
  onCopy,
  onQuoteSelection,
  onPaste,
  onOpenSearch,
  onClear,
  onStop,
  onRestart,
}: {
  menuHasSelection: boolean;
  isRunning: boolean;
  showClear: boolean;
  showQuoteSelection: boolean;
  onCopy: () => void;
  onQuoteSelection: () => void;
  onPaste: () => void;
  onOpenSearch: () => void;
  onClear: () => void;
  onStop: () => void;
  onRestart: () => void;
}) {
  const { t } = useTranslation();
  return (
    <AppContextMenuContent>
      <AppContextMenuItem disabled={!menuHasSelection} onClick={onCopy}>
        {t("terminal.contextCopy")}
      </AppContextMenuItem>
      {showQuoteSelection && (
        <AppContextMenuItem
          data-testid="terminal-context-quote"
          disabled={!menuHasSelection}
          onClick={onQuoteSelection}
        >
          {t("terminal.contextQuoteSelection")}
        </AppContextMenuItem>
      )}
      <AppContextMenuItem disabled={!isRunning} onClick={onPaste}>
        {t("terminal.contextPaste")}
      </AppContextMenuItem>
      <ContextMenuSeparator />
      <AppContextMenuItem
        data-testid="terminal-context-find"
        onClick={onOpenSearch}
      >
        {t("terminal.contextFind")}
      </AppContextMenuItem>
      {showClear && (
        <AppContextMenuItem onClick={onClear}>
          {t("terminal.contextClear")}
        </AppContextMenuItem>
      )}
      <ContextMenuSeparator />
      {isRunning ? (
        <AppContextMenuItem variant="destructive" onClick={onStop}>
          {t("terminal.contextStop")}
        </AppContextMenuItem>
      ) : (
        <AppContextMenuItem onClick={onRestart}>
          {t("terminal.contextRestart")}
        </AppContextMenuItem>
      )}
    </AppContextMenuContent>
  );
}

// Mounts xterm, addons, controller, keyboard policy, theme observer, and ResizeObserver on a host element.
function mountTerminalViewport(
  host: HTMLDivElement,
  params: {
    executionRootRef: { current: ExecutionRootContext | null };
    platformRef: { current: HostPlatform };
    isResizingRef: { current: boolean };
    allowEscapeFocusInModalRef: { current: boolean };
    callbacksRef: {
      current: {
        onSessionChange: (session: TerminalSessionInfo) => void;
        onConnectionStateChange: (
          state: TerminalConnectionState,
          detail?: { droppedBytes?: number; errorMessage?: string },
        ) => void;
        onClosed: (terminalId: string) => void;
        onWriteError?: (error: unknown) => void;
        onSelectionStateChange?: (hasSelection: boolean) => void;
        onEscapeFocus?: () => void;
      };
    };
    searchCallbacksRef: {
      current: {
        openSearchBar: () => void;
        refreshThemeDecorations: () => void;
        handleResultsChange: (resultIndex: number, resultCount: number) => void;
      };
    };
    onHoverPathLinkChange: (hovering: boolean) => void;
    onTerminalFocusChange: (focused: boolean) => void;
  },
): {
  term: Terminal;
  searchAddon: SearchAddon;
  controller: TerminalViewportController;
  dispose: () => void;
} {
  const {
    executionRootRef,
    platformRef,
    isResizingRef,
    allowEscapeFocusInModalRef,
    callbacksRef,
    searchCallbacksRef,
    onHoverPathLinkChange,
    onTerminalFocusChange,
  } = params;
  const { term, fitAddon, searchAddon, disposeAddons } = createXtermInstance(
    host,
    {
      getExecutionRoot: () => executionRootRef.current,
      onSearchResultsChange: (index, count) =>
        searchCallbacksRef.current.handleResultsChange(index, count),
      onHoverPathLinkChange,
    },
  );
  const controller = new TerminalViewportController({
    term,
    fit: () => fitTerminalToHost(host, term, fitAddon),
    onSessionChange: (updated) => callbacksRef.current.onSessionChange(updated),
    onConnectionStateChange: (state, detail) =>
      callbacksRef.current.onConnectionStateChange(state, detail),
    onClosed: (closedId) => callbacksRef.current.onClosed(closedId),
    onWriteError: (error) => callbacksRef.current.onWriteError?.(error),
  });

  attachTerminalKeyboardPolicy(term, controller, platformRef, {
    onOpenFind: () => searchCallbacksRef.current.openSearchBar(),
    onEscapeFocus: () => callbacksRef.current.onEscapeFocus?.(),
    allowEscapeFocusInModalRef,
  });
  const selectionDisposable = term.onSelectionChange(() => {
    callbacksRef.current.onSelectionStateChange?.(term.hasSelection());
  });
  const disposeThemeObserver = observeTerminalTheme((nextTheme) => {
    term.options.theme = nextTheme;
    searchCallbacksRef.current.refreshThemeDecorations();
  });
  const disposeTypography = subscribeTerminalTypography((nextTypography) => {
    const nextLineHeight = Number(
      (nextTypography.lineHeight / nextTypography.fontSize).toFixed(3),
    );
    if (
      term.options.fontFamily === nextTypography.fontFamily &&
      term.options.fontSize === nextTypography.fontSize &&
      term.options.lineHeight === nextLineHeight
    ) {
      return;
    }
    term.options.fontFamily = nextTypography.fontFamily;
    term.options.fontSize = nextTypography.fontSize;
    term.options.lineHeight = nextLineHeight;
    controller.flushFit();
  });
  const disposeReducedMotion = subscribeReducedMotion((reduced) => {
    term.options.cursorBlink = !reduced;
  });

  const handleHostFocusIn = () => onTerminalFocusChange(true);
  const handleHostFocusOut = (event: FocusEvent) => {
    if (!host.contains(event.relatedTarget as Node | null)) {
      onTerminalFocusChange(false);
    }
  };
  host.addEventListener("focusin", handleHostFocusIn);
  host.addEventListener("focusout", handleHostFocusOut);

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      controller.requestFit({ dragging: isResizingRef.current });
    });
    resizeObserver.observe(host);
  }

  return {
    term,
    searchAddon,
    controller,
    dispose: () => {
      host.removeEventListener("focusin", handleHostFocusIn);
      host.removeEventListener("focusout", handleHostFocusOut);
      resizeObserver?.disconnect();
      disposeReducedMotion();
      disposeTypography();
      disposeThemeObserver();
      selectionDisposable.dispose();
      disposeAddons();
      controller.dispose();
      term.dispose();
    },
  };
}

// Single xterm.js canvas mounted for one terminal pane with search, Unicode 11, path links, and quoting.
export function TerminalViewport({
  terminalId,
  session,
  executionRoot = null,
  platform,
  isResizing = false,
  autoFocus = true,
  focusRequestNonce = 0,
  searchRequestNonce = 0,
  quoteRequestNonce = 0,
  onFocusPane,
  onEscapeFocus,
  allowEscapeFocusInModal = false,
  onSelectionStateChange,
  onSessionChange,
  onConnectionStateChange,
  onClosed,
  onWriteError,
  onClear,
  showClear = true,
  showQuoteSelection = true,
  onStop,
  onRestart,
}: TerminalViewportProps) {
  const { t } = useTranslation();
  const escapeHintId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const controllerRef = useRef<TerminalViewportController | null>(null);
  const isResizingRef = useRef(isResizing);
  const platformRef = useRef(platform);
  const allowEscapeFocusInModalRef = useRef(allowEscapeFocusInModal);
  const executionRootRef = useRef(executionRoot);
  const sessionLabelRef = useRef(session.label);
  const autoFocusRef = useRef(autoFocus);
  const prevAutoFocusRef = useRef(autoFocus);
  const lastHandledFocusNonceRef = useRef(focusRequestNonce);
  const lastHandledQuoteNonceRef = useRef(quoteRequestNonce);
  const callbacksRef = useRef({
    onSessionChange,
    onConnectionStateChange,
    onClosed,
    onWriteError,
    onSelectionStateChange,
    onEscapeFocus,
  });

  const [menuHasSelection, setMenuHasSelection] = useState(false);
  const [hoveringPathLink, setHoveringPathLink] = useState(false);
  const [terminalFocused, setTerminalFocused] = useState(false);
  const blockingModalOpen = useDialogStore(selectIsBlockingModalOpen);
  const escapeFocusEnabled =
    Boolean(onEscapeFocus) && (!blockingModalOpen || allowEscapeFocusInModal);

  callbacksRef.current = {
    onSessionChange,
    onConnectionStateChange,
    onClosed,
    onWriteError,
    onSelectionStateChange,
    onEscapeFocus,
  };
  platformRef.current = platform;
  allowEscapeFocusInModalRef.current = allowEscapeFocusInModal;
  executionRootRef.current = executionRoot;
  sessionLabelRef.current = session.label;
  autoFocusRef.current = autoFocus;

  const search = useTerminalSearch({
    searchRequestNonce,
    containerRef,
    termRef,
    searchAddonRef,
  });
  const searchCallbacksRef = useRef({
    openSearchBar: search.openSearchBar,
    refreshThemeDecorations: search.refreshThemeDecorations,
    resetSearchResults: search.resetSearchResults,
    handleResultsChange: search.handleResultsChange,
  });
  searchCallbacksRef.current = {
    openSearchBar: search.openSearchBar,
    refreshThemeDecorations: search.refreshThemeDecorations,
    resetSearchResults: search.resetSearchResults,
    handleResultsChange: search.handleResultsChange,
  };

  // Quotes the active xterm selection into the mounted thread composer via unified workbench sync.
  const quoteCurrentSelection = useCallback(() => {
    const term = termRef.current;
    if (!term?.hasSelection()) return;
    const outcome = quoteTerminalSelectionToComposer(
      term.getSelection(),
      sessionLabelRef.current,
    );
    if (outcome.status === "no_composer") {
      appToast.info(t("terminal.quoteNoActiveComposer"));
    } else if (outcome.status === "inserted") {
      appToast.success(
        outcome.truncated
          ? t("terminal.quoteTruncatedNotice")
          : t("terminal.quotedToComposerNotice"),
      );
    }
    term.focus();
  }, [t]);

  // Initializes one xterm instance, addons, selection listener, theme observer, and ResizeObserver.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const mounted = mountTerminalViewport(host, {
      executionRootRef,
      platformRef,
      isResizingRef,
      allowEscapeFocusInModalRef,
      callbacksRef,
      searchCallbacksRef,
      onHoverPathLinkChange: setHoveringPathLink,
      onTerminalFocusChange: setTerminalFocused,
    });
    termRef.current = mounted.term;
    searchAddonRef.current = mounted.searchAddon;
    controllerRef.current = mounted.controller;

    return () => {
      mounted.dispose();
      termRef.current = null;
      searchAddonRef.current = null;
      controllerRef.current = null;
    };
  }, []);

  // Advertises the Shift+Escape aria-describedby hint only while focus escape is actually active.
  useEffect(() => {
    const textarea = termRef.current?.textarea;
    if (!textarea) return;
    if (escapeFocusEnabled) {
      textarea.setAttribute("aria-describedby", escapeHintId);
    } else {
      textarea.removeAttribute("aria-describedby");
    }
  }, [escapeFocusEnabled, escapeHintId]);

  // Attaches to the backend terminal session whenever `terminalId` changes.
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    let active = true;
    setHoveringPathLink(false);
    searchCallbacksRef.current.resetSearchResults();
    callbacksRef.current.onSelectionStateChange?.(false);
    void controller.attach(terminalId).then(() => {
      if (!active) return;
      controller.flushFit();
      if (autoFocusRef.current) {
        termRef.current?.focus();
      }
    });
    return () => {
      active = false;
    };
  }, [terminalId]);

  // Transfers keyboard focus directly into xterm when this pane becomes active or receives an explicit focus request.
  useEffect(() => {
    const becameFocused = !prevAutoFocusRef.current && autoFocus;
    prevAutoFocusRef.current = autoFocus;
    const explicitFocus = focusRequestNonce > lastHandledFocusNonceRef.current;
    if (explicitFocus) {
      lastHandledFocusNonceRef.current = focusRequestNonce;
    }
    if (becameFocused || explicitFocus) {
      termRef.current?.focus();
    }
  }, [autoFocus, focusRequestNonce]);

  // Responds to external quote-selection triggers only when `quoteRequestNonce` strictly advances.
  useEffect(() => {
    if (quoteRequestNonce > lastHandledQuoteNonceRef.current) {
      lastHandledQuoteNonceRef.current = quoteRequestNonce;
      quoteCurrentSelection();
    }
  }, [quoteCurrentSelection, quoteRequestNonce]);

  // Flushes both `fitAddon.fit()` and final PTY dimensions immediately once a drag resize ends.
  useEffect(() => {
    const wasResizing = isResizingRef.current;
    isResizingRef.current = isResizing;
    if (wasResizing && !isResizing) {
      controllerRef.current?.flushFit();
    }
  }, [isResizing]);

  // Copies the active terminal selection via the right-click context menu.
  const handleContextCopy = useCallback(() => {
    const term = termRef.current;
    if (!term?.hasSelection()) return;
    void writeClipboardText(term.getSelection());
    term.focus();
  }, []);

  // Pastes clipboard text once into the active terminal via the right-click context menu.
  const handleContextPaste = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    void readClipboardText().then((text) => {
      if (text) void controller.writeInput(text);
      termRef.current?.focus();
    });
  }, []);

  // Clears both xterm viewport and host in-memory scrollback.
  const handleContextClear = useCallback(() => {
    if (!showClear || !onClear) return;
    termRef.current?.clear();
    onClear();
    termRef.current?.focus();
  }, [onClear, showClear]);

  const isRunning =
    session.status === "running" || session.status === "starting";

  return (
    <div
      ref={containerRef}
      data-testid={`terminal-pane-container-${terminalId}`}
      onFocusCapture={onFocusPane}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-terminal-background"
    >
      {search.open && (
        <div className="pointer-events-none absolute inset-x-2 top-2 z-20 flex justify-end sm:inset-x-auto sm:right-3 sm:max-w-[calc(100%-1.5rem)]">
          <div className="pointer-events-auto max-w-full">
            <TerminalSearchBar
              query={search.query}
              caseSensitive={search.caseSensitive}
              regex={search.regex}
              resultIndex={search.result.index}
              resultCount={search.result.count}
              focusNonce={search.focusNonce}
              onQueryChange={search.setQuery}
              onCompositionChange={search.setComposing}
              onToggleCaseSensitive={search.toggleCaseSensitive}
              onToggleRegex={search.toggleRegex}
              onClear={search.clearQuery}
              onNext={search.findNext}
              onPrev={search.findPrev}
              onClose={search.closeSearchBar}
            />
          </div>
        </div>
      )}

      <ContextMenu
        onOpenChange={(open) => {
          if (open) {
            setMenuHasSelection(termRef.current?.hasSelection() ?? false);
          }
        }}
      >
        <ContextMenuTrigger
          data-testid="terminal-viewport-trigger"
          className="flex min-h-0 min-w-0 flex-1 overflow-hidden bg-terminal-background"
        >
          <div
            ref={hostRef}
            data-testid="terminal-xterm-host"
            className="pamu-xterm-host pamu-terminal-body min-h-0 min-w-0 flex-1 overflow-hidden bg-terminal-background text-terminal-foreground"
          />
        </ContextMenuTrigger>

        <TerminalContextMenuItems
          menuHasSelection={menuHasSelection}
          isRunning={isRunning}
          showClear={showClear}
          showQuoteSelection={showQuoteSelection}
          onCopy={handleContextCopy}
          onQuoteSelection={quoteCurrentSelection}
          onPaste={handleContextPaste}
          onOpenSearch={search.openSearchBar}
          onClear={handleContextClear}
          onStop={onStop}
          onRestart={onRestart}
        />
      </ContextMenu>

      <TerminalViewportHints
        platform={platform}
        hoveringPathLink={hoveringPathLink}
        terminalFocused={terminalFocused}
        escapeHintId={escapeHintId}
        showEscapeHint={escapeFocusEnabled}
      />
    </div>
  );
}
