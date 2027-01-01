/**
 * Header strip for the integrated terminal drawer hosting keyboard-navigable Base UI Tabs
 * (non-nested TabsTrigger and sibling close buttons), active shell/status badges, collaboration
 * actions (search, quote selection, horizontal/vertical split, unsplit), and session controls.
 */

import type { TerminalSessionInfo } from "@pamu/contracts";
import { cn } from "cn";
import {
  ChevronDown,
  Columns2,
  Eraser,
  Maximize2,
  MessageSquareQuote,
  Plus,
  RotateCw,
  Rows2,
  Search,
  Square,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ClosableTabItem, ClosableTabs } from "@/components/ClosableTabs";
import { useHorizontalScrollFade } from "@/components/motion";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusBadge, type StatusBadgeTone } from "@/components/StatusBadge";
import {
  formatSessionStatusLabel,
  getTerminalStatusTokens,
} from "./terminalStatusStyle";
import {
  formatShellDisplayName,
  type TerminalSplitOrientation,
} from "./terminalStore";
import type { TerminalConnectionState } from "./terminalViewportController";

export interface TerminalTabBarProps {
  hasExecutionRoot: boolean;
  tabs: TerminalSessionInfo[];
  activeSession: TerminalSessionInfo | null;
  creating: boolean;
  connectionState: TerminalConnectionState;
  focusedHasSelection?: boolean;
  splitOrientation?: TerminalSplitOrientation | null;
  splitTabIds?: ReadonlySet<string>;
  onSelectTab: (terminalId: string) => void;
  onCloseTab: (terminalId: string) => void;
  onCreateTab: () => void;
  onSearchActive?: () => void;
  onQuoteActiveSelection?: () => void;
  onSplitHorizontal?: () => void;
  onSplitVertical?: () => void;
  onUnsplit?: () => void;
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

// Compact tooltip-wrapped icon action button shared across terminal tab-bar controls.
function TerminalHeaderIconButton({
  testId,
  label,
  disabled = false,
  active = false,
  onClick,
  icon,
}: {
  testId: string;
  label: string;
  disabled?: boolean;
  active?: boolean;
  onClick: () => void;
  icon: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid={testId}
            aria-label={label}
            disabled={disabled}
            onClick={onClick}
            className={cn(
              active
                ? "bg-selected text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          />
        }
      >
        {icon}
      </TooltipTrigger>
      <AppTooltipContent side="top">
        <span className="text-sm">{label}</span>
      </AppTooltipContent>
    </Tooltip>
  );
}

// Renders one terminal tab item with a keyboard-navigable TabsTrigger and a sibling close Button.
function TerminalTabItem({
  tab,
  selected,
  inSplitView,
  isReconnecting,
  onClose,
}: {
  tab: TerminalSessionInfo;
  selected: boolean;
  inSplitView: boolean;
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
      leading={
        <span className="inline-flex shrink-0 items-center gap-1">
          <span className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
          {inSplitView && (
            <Columns2
              aria-hidden="true"
              data-testid={`terminal-tab-split-indicator-${tab.terminalId}`}
              className="size-3 shrink-0 text-subtle-foreground"
            />
          )}
        </span>
      }
      className="max-w-44"
    >
      {tab.label}
    </ClosableTabItem>
  );
}

// Renders shell basename, live StatusBadge, search/quote/split actions, and stop/restart/clear controls.
function ActiveSessionControls({
  session,
  creating,
  connectionState,
  focusedHasSelection,
  splitOrientation,
  onSearch,
  onQuoteSelection,
  onSplitHorizontal,
  onSplitVertical,
  onUnsplit,
  onStop,
  onRestart,
  onClear,
}: {
  session: TerminalSessionInfo;
  creating: boolean;
  connectionState: TerminalConnectionState;
  focusedHasSelection: boolean;
  splitOrientation: TerminalSplitOrientation | null;
  onSearch?: () => void;
  onQuoteSelection?: () => void;
  onSplitHorizontal?: () => void;
  onSplitVertical?: () => void;
  onUnsplit?: () => void;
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
  const showStatusBadge =
    isReconnecting ||
    connectionState === "connecting" ||
    session.status !== "running";
  const statusTone = resolveTerminalStatusBadgeTone(session, isReconnecting);

  return (
    <>
      <span
        title={session.shell}
        data-testid="terminal-shell-name"
        className="hidden max-w-28 truncate font-mono text-xs text-muted-foreground sm:inline"
      >
        {formatShellDisplayName(session.shell)}
      </span>

      {showStatusBadge && (
        <StatusBadge
          data-testid="terminal-status-label"
          tone={statusTone}
          className="shrink-0 gap-1"
        >
          {showSpinner && <AppSpinner className="size-3" />}
          <span>{formatSessionStatusLabel(session, connectionState, t)}</span>
        </StatusBadge>
      )}

      {onSearch && (
        <TerminalHeaderIconButton
          testId="terminal-search-button"
          label={t("terminal.searchLabel")}
          onClick={onSearch}
          icon={<Search className="size-3.5" />}
        />
      )}

      {onQuoteSelection && (
        <TerminalHeaderIconButton
          testId="terminal-quote-selection-button"
          label={t(
            focusedHasSelection
              ? "terminal.quoteSelectionAction"
              : "terminal.quoteRecentOutputAction",
          )}
          onClick={onQuoteSelection}
          icon={<MessageSquareQuote className="size-3.5" />}
        />
      )}

      {onSplitHorizontal && (
        <TerminalHeaderIconButton
          testId="terminal-split-horizontal-button"
          label={t("terminal.splitHorizontal")}
          disabled={creating}
          active={splitOrientation === "horizontal"}
          onClick={onSplitHorizontal}
          icon={<Columns2 className="size-3.5" />}
        />
      )}

      {onSplitVertical && (
        <TerminalHeaderIconButton
          testId="terminal-split-vertical-button"
          label={t("terminal.splitVertical")}
          disabled={creating}
          active={splitOrientation === "vertical"}
          onClick={onSplitVertical}
          icon={<Rows2 className="size-3.5" />}
        />
      )}

      {splitOrientation !== null && onUnsplit && (
        <TerminalHeaderIconButton
          testId="terminal-unsplit-button"
          label={t("terminal.unsplit")}
          onClick={onUnsplit}
          icon={<Maximize2 className="size-3.5" />}
        />
      )}

      {isRunning ? (
        <TerminalHeaderIconButton
          testId="terminal-stop-button"
          label={t("terminal.stop")}
          onClick={onStop}
          icon={<Square className="size-3.5" />}
        />
      ) : (
        <TerminalHeaderIconButton
          testId="terminal-restart-button"
          label={t("terminal.restart")}
          onClick={onRestart}
          icon={<RotateCw className="size-3.5" />}
        />
      )}

      <TerminalHeaderIconButton
        testId="terminal-clear-button"
        label={t("terminal.clear")}
        onClick={onClear}
        icon={<Eraser className="size-3.5" />}
      />
    </>
  );
}

// Top header strip of the bottom terminal drawer combining Base UI Tabs, create button, collaboration & session actions, and collapse.
export function TerminalTabBar({
  hasExecutionRoot,
  tabs,
  activeSession,
  creating,
  connectionState,
  focusedHasSelection = false,
  splitOrientation = null,
  splitTabIds,
  onSelectTab,
  onCloseTab,
  onCreateTab,
  onSearchActive,
  onQuoteActiveSelection,
  onSplitHorizontal,
  onSplitVertical,
  onUnsplit,
  onStopActive,
  onRestartActive,
  onClearActive,
  onCollapseDrawer,
}: TerminalTabBarProps) {
  const { t } = useTranslation();
  const isReconnecting = connectionState === "reconnecting";
  const { scrollRef, fadeLeft, fadeRight } = useHorizontalScrollFade();

  return (
    <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-terminal-background px-2.5 select-none">
      <div
        ref={scrollRef}
        data-fade-left={String(fadeLeft)}
        data-fade-right={String(fadeRight)}
        className="pamu-scrollbar-hidden pamu-scroll-fade-x flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
      >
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
              inSplitView={Boolean(splitTabIds?.has(tab.terminalId))}
              isReconnecting={isReconnecting}
              onClose={() => onCloseTab(tab.terminalId)}
            />
          ))}
        </ClosableTabs>

        {hasExecutionRoot && (
          <TerminalHeaderIconButton
            testId="terminal-new-tab"
            label={t("terminal.newTab")}
            disabled={creating}
            onClick={onCreateTab}
            icon={
              creating ? (
                <AppSpinner className="size-3" />
              ) : (
                <Plus className="size-3.5" />
              )
            }
          />
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {activeSession && (
          <ActiveSessionControls
            session={activeSession}
            creating={creating}
            connectionState={connectionState}
            focusedHasSelection={focusedHasSelection}
            splitOrientation={splitOrientation}
            onSearch={onSearchActive}
            onQuoteSelection={onQuoteActiveSelection}
            onSplitHorizontal={onSplitHorizontal}
            onSplitVertical={onSplitVertical}
            onUnsplit={onUnsplit}
            onStop={onStopActive}
            onRestart={onRestartActive}
            onClear={onClearActive}
          />
        )}

        <TerminalHeaderIconButton
          testId="terminal-collapse-drawer"
          label={t("terminal.collapseDrawer")}
          onClick={onCollapseDrawer}
          icon={<ChevronDown className="size-3.5" />}
        />
      </div>
    </header>
  );
}
