/**
 * Bottom integrated terminal drawer composing `TerminalTabBar`, `TerminalStatusBanner`,
 * single-pane or horizontal/vertical split-pane `TerminalViewport` instances, and per-pane
 * focus/search/quote/close controls for the active `ExecutionRoot`.
 */

import type { TerminalSessionInfo } from "@pamu/contracts";
import { cn } from "cn";
import { MessageSquareQuote, Search, X } from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi, UseBoundStore } from "zustand";
import { Button } from "@/components/Button";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import { useSettingsStore } from "@/state";
import {
  TerminalEmptyBody,
  TerminalInlineNoticeBanner,
  TerminalReconnectingBanner,
  TerminalSessionFooter,
} from "./TerminalStatusBanner";
import { TerminalTabBar } from "./TerminalTabBar";
import { TerminalViewport } from "./TerminalViewport";
import { getTerminalStatusTokens } from "./terminalStatusStyle";
import {
  getExecutionRootTerminalState,
  getVisibleTerminalPanes,
  reconcileSplitLayout,
  type TerminalSplitOrientation,
  type TerminalStoreState,
  useTerminalStore,
} from "./terminalStore";
import type { TerminalConnectionState } from "./terminalViewportController";

export interface TerminalDrawerProps {
  executionRoot: ExecutionRootContext | null;
  isResizing?: boolean;
  terminalStore?: UseBoundStore<StoreApi<TerminalStoreState>>;
}

interface PaneTransientState {
  connectionState: TerminalConnectionState;
  error: string | null;
  hasSelection: boolean;
  searchNonce: number;
  quoteNonce: number;
  focusNonce: number;
}

const DEFAULT_PANE_STATE: PaneTransientState = {
  connectionState: "idle",
  error: null,
  hasSelection: false,
  searchNonce: 0,
  quoteNonce: 0,
  focusNonce: 0,
};

// Prunes a per-terminal-ID state record down to currently live tab IDs so maps stay strictly bounded.
function pruneRecordToLiveIds<T>(
  prev: Record<string, T>,
  liveIds: ReadonlySet<string>,
): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [id, value] of Object.entries(prev)) {
    if (liveIds.has(id)) {
      next[id] = value;
    } else {
      changed = true;
    }
  }
  return changed ? next : prev;
}

// Compact header strip rendered above each visible pane while split-pane mode is active.
function TerminalSplitPaneHeader({
  session,
  focused,
  isReconnecting,
  hasSelection,
  onFocus,
  onSearch,
  onQuoteSelection,
  onClose,
}: {
  session: TerminalSessionInfo;
  focused: boolean;
  isReconnecting: boolean;
  hasSelection: boolean;
  onFocus: () => void;
  onSearch: () => void;
  onQuoteSelection: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { dotClass } = getTerminalStatusTokens(session, isReconnecting);

  return (
    <div
      data-testid={`terminal-split-pane-header-${session.terminalId}`}
      data-focused={focused ? "true" : "false"}
      className={cn(
        "flex h-8 shrink-0 items-center justify-between gap-2 border-b px-2 text-xs select-none",
        focused
          ? "border-border bg-surface text-foreground"
          : "border-border-subtle bg-panel text-muted-foreground",
      )}
    >
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label={t("terminal.focusPaneAria", { label: session.label })}
        onClick={onFocus}
        className="min-w-0 flex-1 justify-start gap-1.5 px-1.5 font-mono text-xs"
      >
        <span className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
        <span className="truncate">{session.label}</span>
      </Button>

      <div className="flex shrink-0 items-center gap-0.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid={`terminal-split-pane-search-${session.terminalId}`}
          aria-label={t("terminal.searchLabel")}
          onClick={onSearch}
          className="text-muted-foreground hover:text-foreground"
        >
          <Search className="size-3" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid={`terminal-split-pane-quote-${session.terminalId}`}
          aria-label={t("terminal.quoteSelectionAction")}
          disabled={!hasSelection}
          onClick={onQuoteSelection}
          className="text-muted-foreground hover:text-foreground"
        >
          <MessageSquareQuote className="size-3" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid={`terminal-split-pane-close-${session.terminalId}`}
          aria-label={t("terminal.closeSplitPane", { label: session.label })}
          onClick={onClose}
          className="text-muted-foreground hover:text-foreground"
        >
          <X className="size-3" />
        </Button>
      </div>
    </div>
  );
}

// Bottom integrated terminal drawer scoped to the active execution root without overlapping the right side pane.
export function TerminalDrawer({
  executionRoot,
  isResizing = false,
  terminalStore = useTerminalStore,
}: TerminalDrawerProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const byRoot = terminalStore((state) => state.byRoot);
  const setDrawerOpen = terminalStore((state) => state.setDrawerOpen);
  const syncTerminalsForRoot = terminalStore(
    (state) => state.syncTerminalsForRoot,
  );
  const createTab = terminalStore((state) => state.createTab);
  const splitPane = terminalStore((state) => state.splitPane);
  const unsplitPanes = terminalStore((state) => state.unsplitPanes);
  const selectTab = terminalStore((state) => state.selectTab);
  const closeTab = terminalStore((state) => state.closeTab);
  const stopSession = terminalStore((state) => state.stopSession);
  const restartSession = terminalStore((state) => state.restartSession);
  const clearSession = terminalStore((state) => state.clearSession);
  const reportWriteError = terminalStore((state) => state.reportWriteError);
  const applySessionUpdate = terminalStore((state) => state.applySessionUpdate);
  const handleSessionClosed = terminalStore(
    (state) => state.handleSessionClosed,
  );
  const dismissNotice = terminalStore((state) => state.dismissNotice);

  const [paneStateById, setPaneStateById] = useState<
    Record<string, PaneTransientState>
  >({});
  const [isSplitResizing, setIsSplitResizing] = useState(false);

  const workspaceId = executionRoot?.workspaceId ?? null;
  const worktreePath = executionRoot?.worktreePath ?? null;
  const rootKey = executionRoot?.rootKey ?? null;
  const slice = getExecutionRootTerminalState(byRoot, rootKey);
  const splitLayout = reconcileSplitLayout(slice.tabs, slice.splitLayout);
  const visiblePanes = getVisibleTerminalPanes(slice);
  const activeSession =
    slice.tabs.find((tab) => tab.terminalId === slice.activeTerminalId) ??
    visiblePanes[0] ??
    null;
  const activeTerminalId = activeSession?.terminalId ?? null;

  const liveTabIdKey = useMemo(
    () => slice.tabs.map((tab) => tab.terminalId).join("\0"),
    [slice.tabs],
  );

  // Prunes transient per-pane UI state whenever tabs close or the execution root changes.
  useEffect(() => {
    const liveIds = new Set(liveTabIdKey ? liveTabIdKey.split("\0") : []);
    setPaneStateById((prev) => pruneRecordToLiveIds(prev, liveIds));
  }, [liveTabIdKey]);

  // Read-only sync when switching execution roots while the drawer is open; never auto-spawns a PTY.
  useEffect(() => {
    if (!workspaceId || !rootKey) return;
    void syncTerminalsForRoot({ workspaceId, worktreePath, rootKey });
  }, [rootKey, syncTerminalsForRoot, workspaceId, worktreePath]);

  // Releases split-drag resize throttling cleanly on global pointer-up so every pane flushes `fit()`.
  useEffect(() => {
    if (!isSplitResizing || typeof window === "undefined") return;
    const onPointerEnd = () => setIsSplitResizing(false);
    window.addEventListener("pointerup", onPointerEnd);
    window.addEventListener("pointercancel", onPointerEnd);
    return () => {
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
    };
  }, [isSplitResizing]);

  // Updates one mounted pane's consolidated transient UI state record.
  const updatePaneState = useCallback(
    (
      terminalId: string,
      updater: (current: PaneTransientState) => PaneTransientState,
    ) => {
      setPaneStateById((prev) => {
        const current = prev[terminalId] ?? DEFAULT_PANE_STATE;
        const next = updater(current);
        return next === current ? prev : { ...prev, [terminalId]: next };
      });
    },
    [],
  );

  // Updates transient connection and error state for one mounted pane.
  const handlePaneConnectionChange = useCallback(
    (
      terminalId: string,
      nextState: TerminalConnectionState,
      detail?: { droppedBytes?: number; errorMessage?: string },
    ) => {
      const nextError =
        nextState === "error" ? (detail?.errorMessage ?? null) : null;
      updatePaneState(terminalId, (current) =>
        current.connectionState === nextState && current.error === nextError
          ? current
          : { ...current, connectionState: nextState, error: nextError },
      );
    },
    [updatePaneState],
  );

  // Records whether one mounted terminal pane currently holds a text selection.
  const handlePaneSelectionChange = useCallback(
    (terminalId: string, hasSelection: boolean) => {
      updatePaneState(terminalId, (current) =>
        current.hasSelection === hasSelection
          ? current
          : { ...current, hasSelection },
      );
    },
    [updatePaneState],
  );

  // Signals one mounted terminal pane to open and focus its search bar.
  const triggerPaneSearch = useCallback(
    (terminalId: string) => {
      updatePaneState(terminalId, (current) => ({
        ...current,
        searchNonce: current.searchNonce + 1,
      }));
    },
    [updatePaneState],
  );

  // Signals one mounted terminal pane to quote its current selection into the composer.
  const triggerPaneQuote = useCallback(
    (terminalId: string) => {
      updatePaneState(terminalId, (current) => ({
        ...current,
        quoteNonce: current.quoteNonce + 1,
      }));
    },
    [updatePaneState],
  );

  // Selects a tab and transfers keyboard focus directly into that pane's xterm instance.
  const focusAndSelectTab = useCallback(
    (terminalId: string) => {
      if (rootKey) selectTab(rootKey, terminalId);
      updatePaneState(terminalId, (current) => ({
        ...current,
        focusNonce: current.focusNonce + 1,
      }));
    },
    [rootKey, selectTab, updatePaneState],
  );

  // Removes a backend-closed terminal session from the store.
  const handleClosed = useCallback(
    (closedTerminalId: string) => {
      if (rootKey) handleSessionClosed(rootKey, closedTerminalId);
    },
    [handleSessionClosed, rootKey],
  );

  // Surfaces viewport write rejections (such as > 64 KiB paste) in the inline notice bar.
  const handleWriteError = useCallback(
    (error: unknown) => {
      if (rootKey) reportWriteError(rootKey, error);
    },
    [reportWriteError, rootKey],
  );

  // Spawns a new terminal tab for the active execution root.
  const handleCreateTab = useCallback(() => {
    if (executionRoot) void createTab(executionRoot);
  }, [createTab, executionRoot]);

  // Spawns a new split pane in the requested orientation under existing concurrency quotas.
  const handleSplit = useCallback(
    (orientation: TerminalSplitOrientation) => {
      if (executionRoot) void splitPane(executionRoot, orientation);
    },
    [executionRoot, splitPane],
  );

  // Clears scrollback for the currently focused terminal session.
  const handleClearActive = useCallback(() => {
    if (rootKey && activeSession) {
      void clearSession(rootKey, activeSession.terminalId);
    }
  }, [activeSession, clearSession, rootKey]);

  // Stops the running process in the currently focused terminal session.
  const handleStopActive = useCallback(() => {
    if (rootKey && activeSession) {
      void stopSession(rootKey, activeSession.terminalId);
    }
  }, [activeSession, rootKey, stopSession]);

  // Restarts the process in the currently focused terminal session.
  const handleRestartActive = useCallback(() => {
    if (rootKey && activeSession) {
      void restartSession(rootKey, activeSession.terminalId);
    }
  }, [activeSession, restartSession, rootKey]);

  const activePaneState = activeTerminalId
    ? (paneStateById[activeTerminalId] ?? DEFAULT_PANE_STATE)
    : DEFAULT_PANE_STATE;
  const anyReconnecting = visiblePanes.some(
    (pane) =>
      paneStateById[pane.terminalId]?.connectionState === "reconnecting",
  );
  const focusedHasSelection = activePaneState.hasSelection;
  const combinedResizing = isResizing || isSplitResizing;

  // Renders one terminal pane (with optional split header) bound to its live session controls.
  const renderPane = (pane: TerminalSessionInfo, isSplit: boolean) => {
    const paneState = paneStateById[pane.terminalId] ?? DEFAULT_PANE_STATE;
    const paneError =
      pane.status === "error"
        ? (pane.error ?? paneState.error)
        : paneState.error;
    const isFocused = pane.terminalId === activeTerminalId;

    return (
      <div
        key={pane.terminalId}
        data-testid={
          isSplit ? `terminal-split-pane-${pane.terminalId}` : undefined
        }
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        {isSplit && (
          <TerminalSplitPaneHeader
            session={pane}
            focused={isFocused}
            isReconnecting={paneState.connectionState === "reconnecting"}
            hasSelection={paneState.hasSelection}
            onFocus={() => focusAndSelectTab(pane.terminalId)}
            onSearch={() => {
              if (rootKey && !isFocused) selectTab(rootKey, pane.terminalId);
              triggerPaneSearch(pane.terminalId);
            }}
            onQuoteSelection={() => triggerPaneQuote(pane.terminalId)}
            onClose={() => {
              if (rootKey) void closeTab(rootKey, pane.terminalId);
            }}
          />
        )}
        <TerminalViewport
          terminalId={pane.terminalId}
          session={pane}
          executionRoot={executionRoot}
          platform={platform}
          isResizing={combinedResizing}
          autoFocus={isFocused}
          focusRequestNonce={paneState.focusNonce}
          searchRequestNonce={paneState.searchNonce}
          quoteRequestNonce={paneState.quoteNonce}
          onFocusPane={() => {
            if (rootKey && !isFocused) selectTab(rootKey, pane.terminalId);
          }}
          onSelectionStateChange={(hasSelection) =>
            handlePaneSelectionChange(pane.terminalId, hasSelection)
          }
          onSessionChange={applySessionUpdate}
          onConnectionStateChange={(nextState, detail) =>
            handlePaneConnectionChange(pane.terminalId, nextState, detail)
          }
          onClosed={handleClosed}
          onWriteError={handleWriteError}
          onClear={() => {
            if (rootKey) void clearSession(rootKey, pane.terminalId);
          }}
          onStop={() => {
            if (rootKey) void stopSession(rootKey, pane.terminalId);
          }}
          onRestart={() => {
            if (rootKey) void restartSession(rootKey, pane.terminalId);
          }}
        />
        <TerminalSessionFooter
          session={pane}
          sessionError={paneError}
          onRestart={() => {
            if (rootKey) void restartSession(rootKey, pane.terminalId);
          }}
          onClear={() => {
            if (rootKey) void clearSession(rootKey, pane.terminalId);
          }}
          onClose={() => {
            if (rootKey) void closeTab(rootKey, pane.terminalId);
          }}
        />
      </div>
    );
  };

  return (
    <section
      data-testid="terminal-drawer"
      aria-label={t("terminal.drawerLabel")}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-border-subtle bg-terminal-background text-foreground"
    >
      <TerminalTabBar
        hasExecutionRoot={executionRoot !== null}
        tabs={slice.tabs}
        activeSession={activeSession}
        creating={slice.creating}
        connectionState={activePaneState.connectionState}
        focusedHasSelection={focusedHasSelection}
        splitOrientation={splitLayout?.orientation ?? null}
        onSelectTab={focusAndSelectTab}
        onCloseTab={(id) => {
          if (rootKey) void closeTab(rootKey, id);
        }}
        onCreateTab={handleCreateTab}
        onSearchActive={() => {
          if (activeTerminalId) triggerPaneSearch(activeTerminalId);
        }}
        onQuoteActiveSelection={() => {
          if (activeTerminalId) triggerPaneQuote(activeTerminalId);
        }}
        onSplitHorizontal={() => handleSplit("horizontal")}
        onSplitVertical={() => handleSplit("vertical")}
        onUnsplit={() => {
          if (rootKey) unsplitPanes(rootKey);
        }}
        onStopActive={handleStopActive}
        onRestartActive={handleRestartActive}
        onClearActive={handleClearActive}
        onCollapseDrawer={() => setDrawerOpen(false)}
      />

      {slice.notice && rootKey && (
        <TerminalInlineNoticeBanner
          notice={slice.notice}
          onRetryCreate={executionRoot ? handleCreateTab : undefined}
          onDismiss={() => dismissNotice(rootKey)}
        />
      )}

      {anyReconnecting && <TerminalReconnectingBanner />}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {!executionRoot ||
        slice.tabs.length === 0 ||
        visiblePanes.length === 0 ? (
          <TerminalEmptyBody
            hasWorkspace={executionRoot !== null}
            creating={slice.creating}
            creationError={slice.creationError}
            onCreateTab={handleCreateTab}
          />
        ) : splitLayout && visiblePanes.length >= 2 ? (
          <ResizablePanelGroup
            key={`${rootKey ?? ""}:${splitLayout.orientation}`}
            orientation={splitLayout.orientation}
            data-testid={`terminal-split-group-${splitLayout.orientation}`}
            className="min-h-0 min-w-0 flex-1"
          >
            {visiblePanes.map((pane, idx) => (
              <Fragment key={pane.terminalId}>
                {idx > 0 && (
                  <ResizableHandle
                    onPointerDown={() => setIsSplitResizing(true)}
                    className="bg-border-subtle transition-colors hover:bg-border-hover data-[separator=active]:bg-ring"
                  />
                )}
                <ResizablePanel
                  id={`terminal-pane-${pane.terminalId}`}
                  minSize="15%"
                  className="flex min-h-0 min-w-0 flex-col overflow-hidden"
                >
                  {renderPane(pane, true)}
                </ResizablePanel>
              </Fragment>
            ))}
          </ResizablePanelGroup>
        ) : activeSession ? (
          renderPane(activeSession, false)
        ) : null}
      </div>
    </section>
  );
}
