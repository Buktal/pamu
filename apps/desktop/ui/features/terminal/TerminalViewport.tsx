/**
 * Pure `@xterm/xterm` viewport wrapping FitAddon, WebLinksAddon, semantic theme observation,
 * right-click context menu, clipboard ergonomics, and `TerminalViewportController`.
 * Owns zero PTY lifecycle state; detaches cleanly on unmount so sessions stay alive in Rust.
 */

import {
  type HostPlatform,
  TERMINAL_SCROLLBACK_MAX_LINES,
  type TerminalSessionInfo,
} from "@pamu/contracts";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { attachTerminal, resizeTerminal, writeTerminal } from "@/agent/client";
import { openExternalUrl } from "@/agent/shell";
import { AppContextMenuContent } from "@/components/Overlays";
import {
  ContextMenu,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { appToast } from "@/state";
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
  platform: HostPlatform;
  isResizing?: boolean;
  onSessionChange: (session: TerminalSessionInfo) => void;
  onConnectionStateChange: (
    state: TerminalConnectionState,
    detail?: { droppedBytes?: number; errorMessage?: string },
  ) => void;
  onClosed: (terminalId: string) => void;
  onWriteError?: (error: unknown) => void;
  onClear: () => void;
  onStop: () => void;
  onRestart: () => void;
}

// Writes plain text to the system clipboard while tolerating unavailable browser permissions cleanly.
async function writeClipboardText(text: string): Promise<void> {
  if (!text || typeof navigator === "undefined" || !navigator.clipboard) {
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Ignore clipboard write rejection outside secure desktop focus.
  }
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

// Instantiates an xterm.js Terminal with semantic theme tokens, FitAddon, and safe WebLinksAddon.
function createXtermInstance(host: HTMLDivElement): {
  term: Terminal;
  fitAddon: FitAddon;
} {
  const typography = readTerminalTypography();
  const term = new Terminal({
    cursorBlink: true,
    cursorStyle: "bar",
    fontFamily: typography.fontFamily,
    fontSize: typography.fontSize,
    lineHeight: typography.lineHeight,
    scrollback: TERMINAL_SCROLLBACK_MAX_LINES,
    theme: readTerminalTheme(),
    allowProposedApi: false,
  });
  const fitAddon = new FitAddon();
  const webLinksAddon = new WebLinksAddon((_event, uri) => {
    void openTerminalWebLink(uri, openExternalUrl).catch((error) => {
      appToast.errorFromUnknown(error, "errors.openDocsFailed");
    });
  });
  term.loadAddon(fitAddon);
  term.loadAddon(webLinksAddon);
  term.open(host);
  return { term, fitAddon };
}

// Installs IME-safe shortcut bubbling and single-paste clipboard handlers on an xterm instance.
function attachKeyboardPolicy(
  term: Terminal,
  controller: TerminalViewportController,
  platformRef: { current: HostPlatform },
): void {
  term.attachCustomKeyEventHandler((event) => {
    const decision = evaluateTerminalKeyEvent({
      event,
      platform: platformRef.current,
      hasSelection: term.hasSelection(),
    });
    if (decision.preventDefault) {
      event.preventDefault();
    }
    if (decision.action === "copy") {
      void writeClipboardText(term.getSelection());
    } else if (decision.action === "paste") {
      void readClipboardText().then((text) => {
        if (text) void controller.writeInput(text);
      });
    }
    return decision.allowXterm;
  });
}

// Renders the terminal right-click context menu items for copy, paste, clear, stop, and restart.
function TerminalContextMenuItems({
  menuHasSelection,
  isRunning,
  onCopy,
  onPaste,
  onClear,
  onStop,
  onRestart,
}: {
  menuHasSelection: boolean;
  isRunning: boolean;
  onCopy: () => void;
  onPaste: () => void;
  onClear: () => void;
  onStop: () => void;
  onRestart: () => void;
}) {
  const { t } = useTranslation();
  return (
    <AppContextMenuContent>
      <ContextMenuItem
        disabled={!menuHasSelection}
        onClick={onCopy}
        className="text-sm"
      >
        {t("terminal.contextCopy")}
      </ContextMenuItem>
      <ContextMenuItem
        disabled={!isRunning}
        onClick={onPaste}
        className="text-sm"
      >
        {t("terminal.contextPaste")}
      </ContextMenuItem>
      <ContextMenuItem onClick={onClear} className="text-sm">
        {t("terminal.contextClear")}
      </ContextMenuItem>
      <ContextMenuSeparator />
      {isRunning ? (
        <ContextMenuItem
          variant="destructive"
          onClick={onStop}
          className="text-sm"
        >
          {t("terminal.contextStop")}
        </ContextMenuItem>
      ) : (
        <ContextMenuItem onClick={onRestart} className="text-sm">
          {t("terminal.contextRestart")}
        </ContextMenuItem>
      )}
    </AppContextMenuContent>
  );
}

// Single xterm.js canvas mounted for the active workspace terminal tab, with context menu and live theming.
export function TerminalViewport({
  terminalId,
  session,
  platform,
  isResizing = false,
  onSessionChange,
  onConnectionStateChange,
  onClosed,
  onWriteError,
  onClear,
  onStop,
  onRestart,
}: TerminalViewportProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const controllerRef = useRef<TerminalViewportController | null>(null);
  const isResizingRef = useRef(isResizing);
  const platformRef = useRef(platform);
  const callbacksRef = useRef({
    onSessionChange,
    onConnectionStateChange,
    onClosed,
    onWriteError,
  });

  const [menuHasSelection, setMenuHasSelection] = useState(false);

  callbacksRef.current = {
    onSessionChange,
    onConnectionStateChange,
    onClosed,
    onWriteError,
  };
  platformRef.current = platform;

  // Initializes one xterm instance, addons, semantic theme observer, and drag-throttled ResizeObserver.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const { term, fitAddon } = createXtermInstance(host);
    const controller = new TerminalViewportController({
      term,
      transport: { attachTerminal, writeTerminal, resizeTerminal },
      fit: () => fitTerminalToHost(host, term, fitAddon),
      onSessionChange: (updated) =>
        callbacksRef.current.onSessionChange(updated),
      onConnectionStateChange: (state, detail) =>
        callbacksRef.current.onConnectionStateChange(state, detail),
      onClosed: (closedId) => callbacksRef.current.onClosed(closedId),
      onWriteError: (error) => callbacksRef.current.onWriteError?.(error),
    });

    attachKeyboardPolicy(term, controller, platformRef);
    termRef.current = term;
    controllerRef.current = controller;

    const disposeThemeObserver = observeTerminalTheme((nextTheme) => {
      term.options.theme = nextTheme;
    });

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        controller.requestFit({ dragging: isResizingRef.current });
      });
      resizeObserver.observe(host);
    }

    return () => {
      resizeObserver?.disconnect();
      disposeThemeObserver();
      controller.dispose();
      term.dispose();
      termRef.current = null;
      controllerRef.current = null;
    };
  }, []);

  // Attaches to the active backend terminal session whenever `terminalId` changes.
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    let active = true;
    void controller.attach(terminalId).then(() => {
      if (!active) return;
      controller.flushFit();
      termRef.current?.focus();
    });
    return () => {
      active = false;
    };
  }, [terminalId]);

  // Flushes both `fitAddon.fit()` and final PTY dimensions immediately once a vertical drawer drag ends.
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
    termRef.current?.clear();
    onClear();
    termRef.current?.focus();
  }, [onClear]);

  const isRunning =
    session.status === "running" || session.status === "starting";

  return (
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
        onCopy={handleContextCopy}
        onPaste={handleContextPaste}
        onClear={handleContextClear}
        onStop={onStop}
        onRestart={onRestart}
      />
    </ContextMenu>
  );
}
