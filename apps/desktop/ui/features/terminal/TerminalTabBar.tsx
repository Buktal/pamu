/**
 * Header strip for the integrated terminal drawer hosting keyboard-navigable Base UI Tabs
 * (non-nested TabsTrigger and sibling close buttons), active shell/status badges, and actions.
 */

import type { TerminalSessionInfo } from "@pamu/contracts";
import { ChevronDown, Eraser, Plus, RotateCw, Square } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ClosableTabItem, ClosableTabs } from "@/components/ClosableTabs";
import { StatusBadge, type StatusBadgeTone } from "@/components/StatusBadge";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  formatSessionStatusLabel,
  getTerminalStatusTokens,
} from "./terminalStatusStyle";
import { formatShellDisplayName } from "./terminalStore";
import type { TerminalConnectionState } from "./terminalViewportController";

export interface TerminalTabBarProps {
  hasExecutionRoot: boolean;
  tabs: TerminalSessionInfo[];
  activeSession: TerminalSessionInfo | null;
  creating: boolean;
  connectionState: TerminalConnectionState;
  onSelectTab: (terminalId: string) => void;
  onCloseTab: (terminalId: string) => void;
  onCreateTab: () => void;
  onStopActive: () => void;
  onRestartActive: () => void;
  onClearActive: () => void;
  onCollapseDrawer: () => void;
}

// Maps terminal lifecycle and reconnection states to StatusBadge semantic tones.
function resolveTerminalStatusBadgeTone(
  session: TerminalSessionInfo,
  isReconnecting: boolean,
): StatusBadgeTone {
  if (isReconnecting) return "info";
  if (session.status === "starting") return "neutral";
  if (session.status === "running") return "success";
  const hasFailureExit =
    session.status === "error" ||
    Boolean(session.exitSignal) ||
    (session.exitCode !== null && session.exitCode !== 0);
  return hasFailureExit ? "destructive" : "neutral";
}

// Renders one terminal tab item with a keyboard-navigable TabsTrigger and a sibling close Button.
function TerminalTabItem({
  tab,
  selected,
  isReconnecting,
  onClose,
}: {
  tab: TerminalSessionInfo;
  selected: boolean;
  isReconnecting: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { dotClass } = getTerminalStatusTokens(tab, selected && isReconnecting);

  return (
    <ClosableTabItem
      value={tab.terminalId}
      selected={selected}
      tabTestId={`terminal-tab-${tab.terminalId}`}
      closeTestId={`terminal-tab-close-${tab.terminalId}`}
      closeAriaLabel={t("terminal.closeTab", { label: tab.label })}
      onClose={onClose}
      className="max-w-44"
    >
      <span className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
      <span className="truncate">{tab.label}</span>
    </ClosableTabItem>
  );
}

// Renders shell basename, live StatusBadge, and stop/restart/clear controls for the active terminal session.
function ActiveSessionControls({
  session,
  connectionState,
  onStop,
  onRestart,
  onClear,
}: {
  session: TerminalSessionInfo;
  connectionState: TerminalConnectionState;
  onStop: () => void;
  onRestart: () => void;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  const isReconnecting = connectionState === "reconnecting";
  const isRunning =
    session.status === "running" || session.status === "starting";
  const showSpinner =
    isReconnecting ||
    session.status === "starting" ||
    connectionState === "connecting";
  const statusTone = resolveTerminalStatusBadgeTone(session, isReconnecting);

  return (
    <>
      <span
        title={session.shell}
        data-testid="terminal-shell-name"
        className="hidden max-w-28 truncate font-mono text-ui-xs text-muted-foreground sm:inline"
      >
        {formatShellDisplayName(session.shell)}
      </span>

      <StatusBadge
        data-testid="terminal-status-label"
        tone={statusTone}
        className="shrink-0 gap-1"
      >
        {showSpinner && <Spinner className="size-3" />}
        <span>{formatSessionStatusLabel(session, connectionState, t)}</span>
      </StatusBadge>

      {isRunning ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="terminal-stop-button"
                onClick={onStop}
                className="gap-1 text-muted-foreground hover:text-foreground"
              />
            }
          >
            <Square className="size-3" />
            <span>{t("terminal.stop")}</span>
          </TooltipTrigger>
          <TooltipContent side="top">
            <span className="text-ui-sm">{t("terminal.stop")}</span>
          </TooltipContent>
        </Tooltip>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="terminal-restart-button"
          onClick={onRestart}
          className="gap-1 text-muted-foreground hover:text-foreground"
        >
          <RotateCw className="size-3" />
          <span>{t("terminal.restart")}</span>
        </Button>
      )}

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="terminal-clear-button"
              aria-label={t("terminal.clear")}
              onClick={onClear}
              className="text-muted-foreground hover:text-foreground"
            />
          }
        >
          <Eraser className="size-3.5" />
        </TooltipTrigger>
        <TooltipContent side="top">
          <span className="text-ui-sm">{t("terminal.clear")}</span>
        </TooltipContent>
      </Tooltip>
    </>
  );
}

// Top header strip of the bottom terminal drawer combining Base UI Tabs, create button, session actions, and collapse.
export function TerminalTabBar({
  hasExecutionRoot,
  tabs,
  activeSession,
  creating,
  connectionState,
  onSelectTab,
  onCloseTab,
  onCreateTab,
  onStopActive,
  onRestartActive,
  onClearActive,
  onCollapseDrawer,
}: TerminalTabBarProps) {
  const { t } = useTranslation();
  const isReconnecting = connectionState === "reconnecting";

  return (
    <header className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-panel px-2.5 select-none">
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        <ClosableTabs
          value={activeSession?.terminalId ?? null}
          onValueChange={onSelectTab}
          ariaLabel={t("terminal.tabListLabel")}
          listClassName="w-auto"
        >
          {tabs.map((tab) => (
            <TerminalTabItem
              key={tab.terminalId}
              tab={tab}
              selected={activeSession?.terminalId === tab.terminalId}
              isReconnecting={isReconnecting}
              onClose={() => onCloseTab(tab.terminalId)}
            />
          ))}
        </ClosableTabs>

        {hasExecutionRoot && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid="terminal-new-tab"
                  aria-label={t("terminal.newTab")}
                  disabled={creating}
                  onClick={onCreateTab}
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                />
              }
            >
              {creating ? (
                <Spinner className="size-3" />
              ) : (
                <Plus className="size-3.5" />
              )}
            </TooltipTrigger>
            <TooltipContent side="top">
              <span className="text-ui-sm">{t("terminal.newTab")}</span>
            </TooltipContent>
          </Tooltip>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {activeSession && (
          <ActiveSessionControls
            session={activeSession}
            connectionState={connectionState}
            onStop={onStopActive}
            onRestart={onRestartActive}
            onClear={onClearActive}
          />
        )}

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid="terminal-collapse-drawer"
                aria-label={t("terminal.collapseDrawer")}
                onClick={onCollapseDrawer}
                className="text-muted-foreground hover:text-foreground"
              />
            }
          >
            <ChevronDown className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent side="top">
            <span className="text-ui-sm">{t("terminal.collapseDrawer")}</span>
          </TooltipContent>
        </Tooltip>
      </div>
    </header>
  );
}
