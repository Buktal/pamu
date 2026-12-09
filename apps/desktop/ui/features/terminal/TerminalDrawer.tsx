/**
 * Bottom integrated terminal drawer composing `TerminalTabBar`,
 * `TerminalStatusBanner`, and `TerminalViewport` for the active `ExecutionRoot`.
 */

import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi, UseBoundStore } from "zustand";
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
import {
  getExecutionRootTerminalState,
  type TerminalStoreState,
  useTerminalStore,
} from "./terminalStore";
import type { TerminalConnectionState } from "./terminalViewportController";

export interface TerminalDrawerProps {
  executionRoot: ExecutionRootContext | null;
  isResizing?: boolean;
  terminalStore?: UseBoundStore<StoreApi<TerminalStoreState>>;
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

  const [connectionState, setConnectionState] =
    useState<TerminalConnectionState>("idle");
  const [attachError, setAttachError] = useState<string | null>(null);

  const workspaceId = executionRoot?.workspaceId ?? null;
  const worktreePath = executionRoot?.worktreePath ?? null;
  const rootKey = executionRoot?.rootKey ?? null;
  const slice = getExecutionRootTerminalState(byRoot, rootKey);
  const activeSession =
    slice.tabs.find((tab) => tab.terminalId === slice.activeTerminalId) ??
    slice.tabs[0] ??
    null;
  const activeTerminalId = activeSession?.terminalId ?? null;

  // Read-only sync when switching execution roots while the drawer is open; never auto-spawns a PTY.
  useEffect(() => {
    if (!workspaceId || !rootKey) return;
    void syncTerminalsForRoot({ workspaceId, worktreePath, rootKey });
  }, [rootKey, syncTerminalsForRoot, workspaceId, worktreePath]);

  // Reset per-viewport transient connection state only when switching to a different terminal tab.
  useEffect(() => {
    setConnectionState(activeTerminalId ? "connecting" : "idle");
    setAttachError(null);
  }, [activeTerminalId]);

  const handleConnectionStateChange = useCallback(
    (
      nextState: TerminalConnectionState,
      detail?: { droppedBytes?: number; errorMessage?: string },
    ) => {
      setConnectionState(nextState);
      setAttachError(
        nextState === "error" ? (detail?.errorMessage ?? null) : null,
      );
    },
    [],
  );

  const handleClosed = useCallback(
    (closedTerminalId: string) => {
      if (rootKey) handleSessionClosed(rootKey, closedTerminalId);
    },
    [handleSessionClosed, rootKey],
  );

  const handleWriteError = useCallback(
    (error: unknown) => {
      if (rootKey) reportWriteError(rootKey, error);
    },
    [reportWriteError, rootKey],
  );

  const handleCreateTab = useCallback(() => {
    if (executionRoot) void createTab(executionRoot);
  }, [createTab, executionRoot]);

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

  const handleCloseActive = useCallback(() => {
    if (rootKey && activeSession) {
      void closeTab(rootKey, activeSession.terminalId);
    }
  }, [activeSession, closeTab, rootKey]);

  const sessionError =
    activeSession?.status === "error"
      ? (activeSession.error ?? attachError)
      : attachError;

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
        connectionState={connectionState}
        onSelectTab={(id) => {
          if (rootKey) selectTab(rootKey, id);
        }}
        onCloseTab={(id) => {
          if (rootKey) void closeTab(rootKey, id);
        }}
        onCreateTab={handleCreateTab}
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

      {connectionState === "reconnecting" && <TerminalReconnectingBanner />}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {!executionRoot || slice.tabs.length === 0 || !activeSession ? (
          <TerminalEmptyBody
            hasWorkspace={executionRoot !== null}
            creating={slice.creating}
            creationError={slice.creationError}
            onCreateTab={handleCreateTab}
          />
        ) : (
          <>
            <TerminalViewport
              terminalId={activeSession.terminalId}
              session={activeSession}
              platform={platform}
              isResizing={isResizing}
              onSessionChange={applySessionUpdate}
              onConnectionStateChange={handleConnectionStateChange}
              onClosed={handleClosed}
              onWriteError={handleWriteError}
              onClear={handleClearActive}
              onStop={handleStopActive}
              onRestart={handleRestartActive}
            />
            <TerminalSessionFooter
              session={activeSession}
              sessionError={sessionError}
              onRestart={handleRestartActive}
              onClear={handleClearActive}
              onClose={handleCloseActive}
            />
          </>
        )}
      </div>
    </section>
  );
}
