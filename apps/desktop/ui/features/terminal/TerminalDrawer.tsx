/**
 * Bottom integrated terminal drawer composing `TerminalTabBar`, `TerminalStatusBanner`,
 * single-pane or horizontal/vertical split-pane `TerminalViewport` instances, and per-pane
 * focus/search/quote/close controls for the active `ExecutionRoot`.
 */

import type { HostPlatform, TerminalSessionInfo } from "@pamu/contracts";
import { cn } from "cn";
import { MessageSquareQuote, Search, X } from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi, UseBoundStore } from "zustand";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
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
  type TerminalSplitLayout,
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

      <div className="flex shrink-0 items-center gap-1">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid={`terminal-split-pane-search-${session.terminalId}`}
                aria-label={t("terminal.searchLabel")}
                onClick={onSearch}
                className="text-muted-foreground hover:text-foreground"
              />
            }
          >
            <Search className="size-3.5" />
          </TooltipTrigger>
          <AppTooltipContent side="top">
            <span className="text-sm">{t("terminal.searchLabel")}</span>
          </AppTooltipContent>
        </Tooltip>
        {hasSelection && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid={`terminal-split-pane-quote-${session.terminalId}`}
                  aria-label={t("terminal.quoteSelectionAction")}
                  onClick={onQuoteSelection}
                  className="text-muted-foreground hover:text-foreground"
                />
              }
            >
              <MessageSquareQuote className="size-3.5" />
            </TooltipTrigger>
            <AppTooltipContent side="top">
              <span className="text-sm">
                {t("terminal.quoteSelectionAction")}
              </span>
            </AppTooltipContent>
          </Tooltip>
        )}
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid={`terminal-split-pane-close-${session.terminalId}`}
                aria-label={t("terminal.closeSplitPane", {
                  label: session.label,
                })}
                onClick={onClose}
                className="text-muted-foreground hover:text-foreground"
              />
            }
          >
            <X className="size-3.5" />
          </TooltipTrigger>
          <AppTooltipContent side="top">
            <span className="text-sm">
              {t("terminal.closeSplitPane", { label: session.label })}
            </span>
          </AppTooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}

interface TerminalDrawerPaneProps {
  pane: TerminalSessionInfo;
  isSplit: boolean;
  isFocused: boolean;
  paneState: PaneTransientState;
  executionRoot: ExecutionRootContext | null;
  rootKey: string | null;
  platform: HostPlatform;
  isVisible: boolean;
  isResizing: boolean;
  onSelectTab: (rootKey: string, terminalId: string) => void;
  onFocusAndSelectTab: (terminalId: string) => void;
  onEscapeFocus: () => void;
  onTriggerSearch: (terminalId: string) => void;
  onTriggerQuote: (terminalId: string) => void;
  onSelectionChange: (terminalId: string, hasSelection: boolean) => void;
  onConnectionChange: (
    terminalId: string,
    nextState: TerminalConnectionState,
    detail?: { droppedBytes?: number; errorMessage?: string },
  ) => void;
  onSessionChange: (session: TerminalSessionInfo) => void;
  onClosed: (terminalId: string) => void;
  onWriteError: (terminalId: string, error: unknown) => void;
  onClearSession: (rootKey: string, terminalId: string) => Promise<void>;
  onStopSession: (
    rootKey: string,
    terminalId: string,
  ) => Promise<TerminalSessionInfo | null>;
  onRestartSession: (
    rootKey: string,
    terminalId: string,
  ) => Promise<TerminalSessionInfo | null>;
  onCloseTab: (rootKey: string, terminalId: string) => Promise<void>;
}

// Renders one terminal pane (with optional split header) bound to its live session controls.
function TerminalDrawerPane({
  pane,
  isSplit,
  isFocused,
  paneState,
  executionRoot,
  rootKey,
  platform,
  isVisible,
  isResizing,
  onSelectTab,
  onFocusAndSelectTab,
  onEscapeFocus,
  onTriggerSearch,
  onTriggerQuote,
  onSelectionChange,
  onConnectionChange,
  onSessionChange,
  onClosed,
  onWriteError,
  onClearSession,
  onStopSession,
  onRestartSession,
  onCloseTab,
}: TerminalDrawerPaneProps) {
  const paneError =
    pane.status === "error" ? (pane.error ?? paneState.error) : paneState.error;

  return (
    <div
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
          onFocus={() => onFocusAndSelectTab(pane.terminalId)}
          onSearch={() => {
            if (rootKey && !isFocused) onSelectTab(rootKey, pane.terminalId);
            onTriggerSearch(pane.terminalId);
          }}
          onQuoteSelection={() => onTriggerQuote(pane.terminalId)}
          onClose={() => {
            if (rootKey) void onCloseTab(rootKey, pane.terminalId);
          }}
        />
      )}
      <TerminalViewport
        terminalId={pane.terminalId}
        session={pane}
        executionRoot={executionRoot}
        platform={platform}
        isVisible={isVisible}
        isResizing={isResizing}
        autoFocus={isFocused}
        focusRequestNonce={paneState.focusNonce}
        searchRequestNonce={paneState.searchNonce}
        quoteRequestNonce={paneState.quoteNonce}
        onFocusPane={() => {
          if (rootKey && !isFocused) onSelectTab(rootKey, pane.terminalId);
        }}
        onEscapeFocus={onEscapeFocus}
        onSelectionStateChange={(hasSelection) =>
          onSelectionChange(pane.terminalId, hasSelection)
        }
        onSessionChange={onSessionChange}
        onConnectionStateChange={(nextState, detail) =>
          onConnectionChange(pane.terminalId, nextState, detail)
        }
        onClosed={onClosed}
        onWriteError={onWriteError}
        onClear={() => {
          if (rootKey) void onClearSession(rootKey, pane.terminalId);
        }}
        onStop={() => {
          if (rootKey) void onStopSession(rootKey, pane.terminalId);
        }}
        onRestart={() => {
          if (rootKey) void onRestartSession(rootKey, pane.terminalId);
        }}
      />
      <TerminalSessionFooter
        session={pane}
        sessionError={paneError}
        onRestart={() => {
          if (rootKey) void onRestartSession(rootKey, pane.terminalId);
        }}
        onClear={() => {
          if (rootKey) void onClearSession(rootKey, pane.terminalId);
        }}
        onClose={() => {
          if (rootKey) void onCloseTab(rootKey, pane.terminalId);
        }}
      />
    </div>
  );
}

interface TerminalDrawerBodyProps {
  executionRoot: ExecutionRootContext | null;
  rootKey: string | null;
  tabsCount: number;
  creating: boolean;
  creationError: string | null;
  splitLayout: TerminalSplitLayout | null;
  visiblePanes: TerminalSessionInfo[];
  activeSession: TerminalSessionInfo | null;
  activeTerminalId: string | null;
  paneStateById: Record<string, PaneTransientState>;
  platform: HostPlatform;
  isVisible: boolean;
  combinedResizing: boolean;
  onCreateTab: () => void;
  onStartSplitResize: () => void;
  paneCallbacks: Omit<
    TerminalDrawerPaneProps,
    | "pane"
    | "isSplit"
    | "isFocused"
    | "paneState"
    | "executionRoot"
    | "rootKey"
    | "platform"
    | "isVisible"
    | "isResizing"
  >;
}

// Renders either the empty onboarding body, a split panel group, or the single active terminal pane.
function TerminalDrawerBody({
  executionRoot,
  rootKey,
  tabsCount,
  creating,
  creationError,
  splitLayout,
  visiblePanes,
  activeSession,
  activeTerminalId,
  paneStateById,
  platform,
  isVisible,
  combinedResizing,
  onCreateTab,
  onStartSplitResize,
  paneCallbacks,
}: TerminalDrawerBodyProps) {
  const { t } = useTranslation();

  if (!executionRoot || tabsCount === 0 || visiblePanes.length === 0) {
    return (
      <TerminalEmptyBody
        hasWorkspace={executionRoot !== null}
        creating={creating}
        creationError={creationError}
        onCreateTab={onCreateTab}
      />
    );
  }

  if (splitLayout && visiblePanes.length >= 2) {
    return (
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
                aria-label={
                  splitLayout.orientation === "horizontal"
                    ? t("terminal.splitResizeHorizontalLabel")
                    : t("terminal.splitResizeVerticalLabel")
                }
                onPointerDown={onStartSplitResize}
                className="bg-border-subtle transition-colors hover:bg-border-hover data-[separator=active]:bg-ring"
              />
            )}
            <ResizablePanel
              id={`terminal-pane-${pane.terminalId}`}
              minSize="15%"
              className="flex min-h-0 min-w-0 flex-col overflow-hidden"
            >
              <TerminalDrawerPane
                key={pane.terminalId}
                pane={pane}
                isSplit
                isFocused={pane.terminalId === activeTerminalId}
                paneState={paneStateById[pane.terminalId] ?? DEFAULT_PANE_STATE}
                executionRoot={executionRoot}
                rootKey={rootKey}
                platform={platform}
                isVisible={isVisible}
                isResizing={combinedResizing}
                {...paneCallbacks}
              />
            </ResizablePanel>
          </Fragment>
        ))}
      </ResizablePanelGroup>
    );
  }

  if (!activeSession) return null;
  return (
    <TerminalDrawerPane
      key={activeSession.terminalId}
      pane={activeSession}
      isSplit={false}
      isFocused={activeSession.terminalId === activeTerminalId}
      paneState={paneStateById[activeSession.terminalId] ?? DEFAULT_PANE_STATE}
      executionRoot={executionRoot}
      rootKey={rootKey}
      platform={platform}
      isVisible={isVisible}
      isResizing={combinedResizing}
      {...paneCallbacks}
    />
  );
}

// Applies a pure transition to one pane entry in the transient state map while preserving reference equality on no-ops.
function patchPaneStateRecord(
  prev: Record<string, PaneTransientState>,
  terminalId: string,
  updater: (current: PaneTransientState) => PaneTransientState,
): Record<string, PaneTransientState> {
  const current = prev[terminalId] ?? DEFAULT_PANE_STATE;
  const next = updater(current);
  return next === current ? prev : { ...prev, [terminalId]: next };
}

// Updates transient connection and error state for one mounted pane.
function patchPaneConnectionState(
  prev: Record<string, PaneTransientState>,
  terminalId: string,
  nextState: TerminalConnectionState,
  detail?: { droppedBytes?: number; errorMessage?: string },
): Record<string, PaneTransientState> {
  const nextError =
    nextState === "error" ? (detail?.errorMessage ?? null) : null;
  return patchPaneStateRecord(prev, terminalId, (current) =>
    current.connectionState === nextState && current.error === nextError
      ? current
      : { ...current, connectionState: nextState, error: nextError },
  );
}

// Increments one transient action nonce (`searchNonce`, `quoteNonce`, or `focusNonce`) on a mounted pane.
function bumpPaneNonce(
  prev: Record<string, PaneTransientState>,
  terminalId: string,
  field: "searchNonce" | "quoteNonce" | "focusNonce",
): Record<string, PaneTransientState> {
  return patchPaneStateRecord(prev, terminalId, (current) => ({
    ...current,
    [field]: current[field] + 1,
  }));
}

// Moves keyboard focus from a terminal viewport to the active tab or drawer collapse button.
export function focusTerminalTabBarControl(
  drawerEl: HTMLElement | null,
): boolean {
  if (!drawerEl) return false;
  const target =
    drawerEl.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ??
    drawerEl.querySelector<HTMLElement>(
      '[data-testid="terminal-collapse-drawer"]',
    );
  if (!target) return false;
  target.focus();
  return true;
}

// Bottom integrated terminal drawer scoped to the active execution root without overlapping the right side pane.
export function TerminalDrawer({
  executionRoot,
  isResizing = false,
  terminalStore = useTerminalStore,
}: TerminalDrawerProps) {
  const { t } = useTranslation();
  const drawerRef = useRef<HTMLElement | null>(null);
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const drawerOpen = terminalStore((state) => state.drawerOpen);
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
  const activeRootKeyRef = useRef<string | null>(rootKey);
  useEffect(() => {
    activeRootKeyRef.current = rootKey;
    return () => {
      activeRootKeyRef.current = null;
    };
  }, [rootKey]);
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

  // Read-only sync when switching execution roots while the drawer is open; never syncs while hidden or auto-spawns a PTY.
  useEffect(() => {
    if (!drawerOpen || !workspaceId || !rootKey) return;
    void syncTerminalsForRoot({ workspaceId, worktreePath, rootKey });
  }, [drawerOpen, rootKey, syncTerminalsForRoot, workspaceId, worktreePath]);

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

  const handlePaneConnectionChange = useCallback(
    (
      terminalId: string,
      nextState: TerminalConnectionState,
      detail?: { droppedBytes?: number; errorMessage?: string },
    ) => {
      setPaneStateById((prev) =>
        patchPaneConnectionState(prev, terminalId, nextState, detail),
      );
    },
    [],
  );

  const handlePaneSelectionChange = useCallback(
    (terminalId: string, hasSelection: boolean) => {
      setPaneStateById((prev) =>
        patchPaneStateRecord(prev, terminalId, (current) =>
          current.hasSelection === hasSelection
            ? current
            : { ...current, hasSelection },
        ),
      );
    },
    [],
  );

  const triggerPaneSearch = useCallback((terminalId: string) => {
    setPaneStateById((prev) => bumpPaneNonce(prev, terminalId, "searchNonce"));
  }, []);

  const triggerPaneQuote = useCallback((terminalId: string) => {
    setPaneStateById((prev) => bumpPaneNonce(prev, terminalId, "quoteNonce"));
  }, []);

  const focusAndSelectTab = useCallback(
    (terminalId: string) => {
      if (rootKey) selectTab(rootKey, terminalId);
      setPaneStateById((prev) => bumpPaneNonce(prev, terminalId, "focusNonce"));
    },
    [rootKey, selectTab],
  );

  const handleClosed = useCallback(
    (closedTerminalId: string) => {
      handleSessionClosed(closedTerminalId, activeRootKeyRef.current);
    },
    [handleSessionClosed],
  );

  const handleCreateTab = useCallback(() => {
    if (executionRoot) void createTab(executionRoot);
  }, [createTab, executionRoot]);

  const handleSplit = useCallback(
    (orientation: TerminalSplitOrientation) => {
      if (executionRoot) void splitPane(executionRoot, orientation);
    },
    [executionRoot, splitPane],
  );

  const handleClearActive = useCallback(() => {
    if (rootKey && activeSession) {
      void clearSession(rootKey, activeSession.terminalId);
    }
  }, [activeSession, clearSession, rootKey]);

  const handleStopActive = useCallback(() => {
    if (rootKey && activeSession) {
      void stopSession(rootKey, activeSession.terminalId);
    }
  }, [activeSession, rootKey, stopSession]);

  const handleRestartActive = useCallback(() => {
    if (rootKey && activeSession) {
      void restartSession(rootKey, activeSession.terminalId);
    }
  }, [activeSession, restartSession, rootKey]);

  const handleEscapeFocus = useCallback(() => {
    focusTerminalTabBarControl(drawerRef.current);
  }, []);

  const activePaneState = activeTerminalId
    ? (paneStateById[activeTerminalId] ?? DEFAULT_PANE_STATE)
    : DEFAULT_PANE_STATE;
  const anyReconnecting = visiblePanes.some(
    (pane) =>
      paneStateById[pane.terminalId]?.connectionState === "reconnecting",
  );
  const combinedResizing = isResizing || isSplitResizing;

  return (
    <section
      ref={drawerRef}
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
        focusedHasSelection={activePaneState.hasSelection}
        splitOrientation={splitLayout?.orientation ?? null}
        splitTabIds={
          splitLayout && visiblePanes.length >= 2
            ? new Set(visiblePanes.map((pane) => pane.terminalId))
            : undefined
        }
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
        <TerminalDrawerBody
          executionRoot={executionRoot}
          rootKey={rootKey}
          tabsCount={slice.tabs.length}
          creating={slice.creating}
          creationError={slice.creationError}
          splitLayout={splitLayout}
          visiblePanes={visiblePanes}
          activeSession={activeSession}
          activeTerminalId={activeTerminalId}
          paneStateById={paneStateById}
          platform={platform}
          isVisible={drawerOpen}
          combinedResizing={combinedResizing}
          onCreateTab={handleCreateTab}
          onStartSplitResize={() => setIsSplitResizing(true)}
          paneCallbacks={{
            onSelectTab: selectTab,
            onFocusAndSelectTab: focusAndSelectTab,
            onEscapeFocus: handleEscapeFocus,
            onTriggerSearch: triggerPaneSearch,
            onTriggerQuote: triggerPaneQuote,
            onSelectionChange: handlePaneSelectionChange,
            onConnectionChange: handlePaneConnectionChange,
            onSessionChange: applySessionUpdate,
            onClosed: handleClosed,
            onWriteError: reportWriteError,
            onClearSession: clearSession,
            onStopSession: stopSession,
            onRestartSession: restartSession,
            onCloseTab: closeTab,
          }}
        />
      </div>
    </section>
  );
}
