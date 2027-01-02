/**
 * Pure `@xterm/xterm` viewport delegating DOM host and controller keepalive to the bounded
 * module-level `terminalHostRegistry`. Preserves scrollback and xterm state across tab switches,
 * drawer collapses, and split/unsplit transitions while providing in-pane search, right-click
 * context menu (native paste, copy-with-clear, quote selection), and contextual keyboard hints.
 */

import type { HostPlatform, TerminalSessionInfo } from "@pamu/contracts";
import type { SearchAddon } from "@xterm/addon-search";
import type { Terminal } from "@xterm/xterm";
import type { TFunction } from "i18next";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AppContextMenuContent,
  AppContextMenuItem,
} from "@/components/Overlays";
import {
  ContextMenu,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import {
  appToast,
  selectIsBlockingModalOpen,
  useDialogStore,
  useSettingsStore,
} from "@/state";
import {
  quoteTerminalSelectionToComposer,
  TerminalSearchBar,
  useTerminalSearch,
} from "./collaboration";
import {
  attachTerminalKeyboardPolicy,
  readTerminalClipboardText,
  type TerminalHostBindings,
  terminalHostRegistry,
  writeTerminalClipboardText,
} from "./terminalHostRegistry";
import type {
  TerminalConnectionState,
  TerminalViewportController,
} from "./terminalViewportController";

export { attachTerminalKeyboardPolicy };

export interface TerminalViewportProps {
  terminalId: string;
  session: TerminalSessionInfo;
  executionRoot?: ExecutionRootContext | null;
  platform: HostPlatform;
  windowsBuildNumber?: number | null;
  isVisible?: boolean;
  keepAlive?: boolean;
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
  onWriteError?: (terminalId: string, error: unknown) => void;
  onClear?: () => void;
  showClear?: boolean;
  showQuoteSelection?: boolean;
  onStop: () => void;
  onRestart: () => void;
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

// Applies or clears the `aria-describedby` escape-focus hint on xterm's hidden textarea.
function syncTerminalEscapeHint(
  term: Terminal | null,
  enabled: boolean,
  escapeHintId: string,
): void {
  const textarea = term?.textarea;
  if (!textarea) return;
  if (enabled) {
    textarea.setAttribute("aria-describedby", escapeHintId);
  } else {
    textarea.removeAttribute("aria-describedby");
  }
}

// Renders the floating in-pane terminal search bar overlay when search is active.
function TerminalSearchOverlay({
  search,
}: {
  search: ReturnType<typeof useTerminalSearch>;
}) {
  if (!search.open) return null;
  return (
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
  );
}

// Quotes the active xterm selection into the mounted thread composer via unified workbench sync.
function quoteTerminalSelectionWithToast(
  term: Terminal | null,
  sessionLabel: string,
  t: TFunction,
): void {
  if (!term?.hasSelection()) return;
  const outcome = quoteTerminalSelectionToComposer(
    term.getSelection(),
    sessionLabel,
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
}

// Single xterm.js viewport slot acquiring a persistent DOM host from `terminalHostRegistry` by `terminalId`.
export function TerminalViewport({
  terminalId,
  session,
  executionRoot = null,
  platform,
  windowsBuildNumber,
  isVisible = true,
  keepAlive = true,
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
  const slotRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const controllerRef = useRef<TerminalViewportController | null>(null);
  const hostWindowsBuildNumber = useSettingsStore(
    (state) => state.hostInfo.windowsBuildNumber,
  );
  const resolvedWindowsBuildNumber =
    windowsBuildNumber !== undefined
      ? windowsBuildNumber
      : hostWindowsBuildNumber;
  const isResizingRef = useRef(isResizing);
  const platformRef = useRef(platform);
  const windowsBuildNumberRef = useRef(resolvedWindowsBuildNumber);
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
  const escapeHintRef = useRef({ escapeFocusEnabled, escapeHintId });
  escapeHintRef.current = { escapeFocusEnabled, escapeHintId };

  callbacksRef.current = {
    onSessionChange,
    onConnectionStateChange,
    onClosed,
    onWriteError,
    onSelectionStateChange,
    onEscapeFocus,
  };
  platformRef.current = platform;
  windowsBuildNumberRef.current = resolvedWindowsBuildNumber;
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

  const bindingsRef = useRef<TerminalHostBindings>({
    executionRootRef,
    platformRef,
    windowsBuildNumberRef,
    isResizingRef,
    allowEscapeFocusInModalRef,
    callbacksRef,
    searchCallbacksRef,
    onHoverPathLinkChange: setHoveringPathLink,
    onTerminalFocusChange: setTerminalFocused,
  });

  // Quotes the active xterm selection into the mounted thread composer via unified workbench sync.
  const quoteCurrentSelection = useCallback(() => {
    quoteTerminalSelectionWithToast(
      termRef.current,
      sessionLabelRef.current,
      t,
    );
  }, [t]);

  // Acquires or re-attaches the persistent DOM host for `terminalId`, stashing offscreen when hidden or unmounted.
  useEffect(() => {
    const slot = slotRef.current;
    if (!slot || !isVisible) {
      if (slot && !isVisible) {
        terminalHostRegistry.stash(terminalId, slot);
      }
      termRef.current = null;
      searchAddonRef.current = null;
      controllerRef.current = null;
      return;
    }

    setHoveringPathLink(false);
    searchCallbacksRef.current.resetSearchResults();
    const acquired = terminalHostRegistry.acquire(
      terminalId,
      slot,
      bindingsRef.current,
      { autoFocus: autoFocusRef.current },
    );
    termRef.current = acquired.term;
    searchAddonRef.current = acquired.searchAddon;
    controllerRef.current = acquired.controller;
    syncTerminalEscapeHint(
      acquired.term,
      escapeHintRef.current.escapeFocusEnabled,
      escapeHintRef.current.escapeHintId,
    );

    return () => {
      if (keepAlive) {
        terminalHostRegistry.stash(terminalId, slot);
      } else {
        terminalHostRegistry.dispose(terminalId);
      }
      termRef.current = null;
      searchAddonRef.current = null;
      controllerRef.current = null;
    };
  }, [isVisible, keepAlive, terminalId]);

  // Synchronizes late-hydrating platform/Windows build metadata onto an already-mounted host entry.
  useEffect(() => {
    platformRef.current = platform;
    windowsBuildNumberRef.current = resolvedWindowsBuildNumber;
    terminalHostRegistry.updateBindings(terminalId, bindingsRef.current);
  }, [platform, resolvedWindowsBuildNumber, terminalId]);

  // Advertises the Shift+Escape aria-describedby hint only while focus escape is actually active.
  useEffect(() => {
    syncTerminalEscapeHint(termRef.current, escapeFocusEnabled, escapeHintId);
  }, [escapeFocusEnabled, escapeHintId]);

  // Transfers keyboard focus directly into xterm when this pane becomes active or receives an explicit focus request.
  useEffect(() => {
    const becameFocused = !prevAutoFocusRef.current && autoFocus;
    prevAutoFocusRef.current = autoFocus;
    const explicitFocus = focusRequestNonce > lastHandledFocusNonceRef.current;
    if (explicitFocus) {
      lastHandledFocusNonceRef.current = focusRequestNonce;
    }
    if (isVisible && (becameFocused || explicitFocus)) {
      termRef.current?.focus();
    }
  }, [autoFocus, focusRequestNonce, isVisible]);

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
    if (isVisible && wasResizing && !isResizing) {
      controllerRef.current?.flushFit();
    }
  }, [isResizing, isVisible]);

  // Copies the active terminal selection via the right-click context menu and clears the selection.
  const handleContextCopy = useCallback(() => {
    const term = termRef.current;
    if (!term?.hasSelection()) return;
    const selected = term.getSelection();
    term.clearSelection();
    void writeTerminalClipboardText(selected);
    term.focus();
  }, []);

  // Pastes clipboard text natively via `term.paste(text)` to preserve Bracketed Paste and chunked delivery.
  const handleContextPaste = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    void readTerminalClipboardText().then((text) => {
      if (text) term.paste(text);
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
      <TerminalSearchOverlay search={search} />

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
            ref={slotRef}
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
