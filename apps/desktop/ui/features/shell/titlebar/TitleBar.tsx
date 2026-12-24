/**
 * Renders the single unified top window strip integrated into the floating main canvas.
 * Hosts thread title and workspace context when viewing a thread, drag region, utility triggers,
 * side-pane toggle, and Win/Linux window buttons (when the main sheet is the rightmost sheet).
 */

import { cn } from "cn";
import {
  FolderGit2,
  FolderOpen,
  PlusCircle,
  Search,
  SquareTerminal,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { isDesktopHost } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  PanelLeftCollapsedIcon,
  PanelLeftExpandedIcon,
  PanelRightCollapsedIcon,
  PanelRightExpandedIcon,
} from "@/components/icons";
import { AppTooltipContent } from "@/components/Overlays";
import { BrandBadge, WindowControls } from "@/components/shell-chrome";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipTrigger } from "@/components/ui/tooltip";
import { UpdateStatusButton } from "@/features/settings/updater";
import { TitleBarHelpMenu } from "@/features/shell/titlebar/TitleBarHelpMenu";
import { TitleBarWorkspaceBadge } from "@/features/workspace/worktree-creation";
import { normalizeWorktreePath } from "@/lib/executionRoot";
import { formatShortcutKeys, getShortcutSpec } from "@/lib/shortcuts";
import { useLayoutStore, useNavigationStore, useSettingsStore } from "@/state";

const TOGGLE_SIDEBAR_SPEC = getShortcutSpec("toggle-sidebar");
const TOGGLE_SIDE_PANE_SPEC = getShortcutSpec("toggle-side-pane");
const TOGGLE_TERMINAL_SPEC = getShortcutSpec("toggle-terminal");

export interface TitleBarThreadChrome {
  title: string;
  workspaceId?: string | null;
  workspaceName: string;
  workspacePath: string;
  worktreePath?: string | null;
  executionRootAvailable?: boolean;
  isGitRepo?: boolean;
  gitBranch: string | null;
  gitBranchSlot?: ReactNode;
  isArchived?: boolean;
  isRecovering: boolean;
  searchOpen: boolean;
  onToggleSearch: () => void;
  onOpenManageWorktrees?: (workspaceId: string) => void;
  extraActions?: ReactNode;
}

interface TitleBarProps {
  threadChrome?: TitleBarThreadChrome | null;
  showSidePaneToggle?: boolean;
  showTerminalToggle?: boolean;
  terminalOpen?: boolean;
  onToggleTerminal?: () => void;
  hideWindowControls?: boolean;
}

// Unified top-left brand emblem / sidebar toggle button that cross-fades on hover/focus on Win/Linux.
export function BrandSidebarToggleButton({
  sidebarOpen,
  shortcutLabel,
  isMac,
  onToggle,
}: {
  sidebarOpen: boolean;
  shortcutLabel: string;
  isMac: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const ToggleIcon = sidebarOpen
    ? PanelLeftExpandedIcon
    : PanelLeftCollapsedIcon;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            data-testid="brand-sidebar-toggle"
            aria-label={t("titlebar.toggleSidebar")}
            aria-pressed={sidebarOpen}
            onClick={onToggle}
            className="group relative overflow-hidden rounded-lg text-foreground hover:bg-hover hover:text-foreground"
          />
        }
      >
        {isMac ? (
          <ToggleIcon className="size-4" />
        ) : (
          <>
            <span
              aria-hidden="true"
              className="flex size-5 items-center justify-center transition-opacity duration-150 motion-reduce:transition-none group-hover:opacity-0 group-focus-visible:opacity-0"
            >
              <BrandBadge />
            </span>
            <ToggleIcon
              aria-hidden="true"
              className="absolute inset-0 m-auto size-4 opacity-0 transition-opacity duration-150 motion-reduce:transition-none group-hover:opacity-100 group-focus-visible:opacity-100"
            />
          </>
        )}
      </TooltipTrigger>
      <AppTooltipContent side="bottom">
        <span className="text-sm">
          {t("titlebar.toggleSidebar")} ({shortcutLabel})
        </span>
      </AppTooltipContent>
    </Tooltip>
  );
}

// Single canvas-integrated h-12 (48px) top bar unifying window dragging, thread header, utilities, and native-feel controls.
export function TitleBar({
  threadChrome = null,
  showSidePaneToggle = false,
  showTerminalToggle = false,
  terminalOpen = false,
  onToggleTerminal,
  hideWindowControls = false,
}: TitleBarProps) {
  const { t } = useTranslation();
  const sidebarOpen = useLayoutStore((state) => state.sidebarOpen);
  const toggleSidebar = useLayoutStore((state) => state.toggleSidebar);
  const sidePaneOpen = useLayoutStore((state) => state.sidePaneOpen);
  const toggleSidePane = useLayoutStore((state) => state.toggleSidePane);
  const activeView = useNavigationStore((state) => state.activeView);
  const startNewThread = useNavigationStore((state) => state.startNewThread);
  const platform = useSettingsStore((state) => state.hostInfo.platform);

  const isMac = platform === "macos";
  const isWindows = platform === "windows";
  const showCollapsedBrandControls = !sidebarOpen && activeView !== "settings";
  const hostActionsAvailable = isDesktopHost();
  const threadHasWorktree =
    normalizeWorktreePath(threadChrome?.worktreePath) !== null;
  const sidebarShortcutLabel = formatShortcutKeys(
    TOGGLE_SIDEBAR_SPEC,
    platform,
  ).join("+");
  const sidePaneShortcutLabel = formatShortcutKeys(
    TOGGLE_SIDE_PANE_SPEC,
    platform,
  ).join("+");
  const terminalShortcutLabel = formatShortcutKeys(
    TOGGLE_TERMINAL_SPEC,
    platform,
  ).join("+");

  return (
    <header
      className={cn(
        "flex h-12 shrink-0 items-center justify-between gap-2 border-b px-2 select-none",
        // Aligns collapsed brand button horizontally with ShellSidebarHeader (`px-3` = 12px):
        // Windows outer inset is 6px (`p-1.5`) + 6px (`pl-1.5`) = 12px; Linux is 4px (`p-1`) + 8px (`px-2`) = 12px.
        showCollapsedBrandControls && isWindows && "pl-1.5",
        threadChrome ? "border-border/50" : "border-transparent",
      )}
    >
      <div
        className={cn(
          "flex min-w-0 items-center gap-2",
          // Aligns collapsed macOS toggle button with ShellSidebarHeader (`pl-20` = 80px): 4px (`p-1`) + 8px (`px-2`) + 68px (`pl-17`).
          showCollapsedBrandControls && isMac && "pl-17",
        )}
      >
        <AnimatePresence initial={false} mode="popLayout">
          {showCollapsedBrandControls && (
            <motion.div
              key="collapsed-brand-controls"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15, ease: "easeOut" }}
              className="flex shrink-0 items-center gap-0.5"
            >
              <BrandSidebarToggleButton
                sidebarOpen={sidebarOpen}
                shortcutLabel={sidebarShortcutLabel}
                isMac={isMac}
                onToggle={toggleSidebar}
              />

              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-md"
                      aria-label={t("sidebar.newThread")}
                      onClick={() => startNewThread()}
                      className="text-foreground hover:bg-hover hover:text-foreground"
                    />
                  }
                >
                  <PlusCircle />
                </TooltipTrigger>
                <AppTooltipContent side="bottom">
                  <span className="text-sm">{t("sidebar.newThread")}</span>
                </AppTooltipContent>
              </Tooltip>
            </motion.div>
          )}
        </AnimatePresence>

        {threadChrome && (
          <div className="flex min-w-0 items-center gap-2 pl-1">
            {threadHasWorktree ? (
              <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
            ) : (
              <FolderOpen className="size-4 shrink-0 text-muted-foreground" />
            )}
            <h1 className="truncate text-base font-semibold text-foreground">
              {threadChrome.title}
            </h1>
            {threadChrome.isArchived && (
              <Badge
                variant="secondary"
                className="h-5 shrink-0 rounded-md px-1.5 text-xs font-normal text-muted-foreground"
              >
                {t("archive.archivedBadge")}
              </Badge>
            )}
            {threadChrome.isRecovering && (
              <span className="inline-flex shrink-0 items-center gap-1 text-xs text-info-surface-foreground">
                <Spinner className="size-3" />
                <span>{t("thread.recoveringStream")}</span>
              </span>
            )}
          </div>
        )}
      </div>

      {/* Native Tauri drag region covers the top empty strip of the floating canvas. */}
      <div data-tauri-drag-region className="h-full min-w-6 flex-1" />

      <div className="flex shrink-0 items-center gap-0.5">
        {threadChrome && (
          <div className="mr-1.5 flex items-center gap-1.5">
            <TitleBarWorkspaceBadge
              workspaceId={threadChrome.workspaceId ?? null}
              workspaceName={threadChrome.workspaceName}
              executionPath={threadChrome.workspacePath}
              worktreePath={threadChrome.worktreePath ?? null}
              gitBranch={threadChrome.gitBranch}
              showFallbackBranch={!threadChrome.gitBranchSlot}
              available={threadChrome.executionRootAvailable ?? true}
              isGitRepo={threadChrome.isGitRepo ?? false}
              hostActionsAvailable={hostActionsAvailable}
              onOpenManageWorktrees={threadChrome.onOpenManageWorktrees}
            />

            {threadChrome.gitBranchSlot}

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-md"
                    aria-label={t("thread.searchToggle")}
                    aria-expanded={threadChrome.searchOpen}
                    onClick={threadChrome.onToggleSearch}
                    className={cn(
                      "text-foreground hover:bg-hover hover:text-foreground",
                      threadChrome.searchOpen && "bg-selected text-foreground",
                    )}
                  />
                }
              >
                <Search />
              </TooltipTrigger>
              <AppTooltipContent side="bottom">
                <span className="text-sm">{t("thread.searchToggle")}</span>
              </AppTooltipContent>
            </Tooltip>

            {threadChrome.extraActions}
          </div>
        )}

        <UpdateStatusButton />

        <TitleBarHelpMenu />

        {showTerminalToggle && onToggleTerminal && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-md"
                  data-testid="titlebar-toggle-terminal"
                  aria-label={t("titlebar.toggleTerminal")}
                  aria-pressed={terminalOpen}
                  onClick={onToggleTerminal}
                  className={cn(
                    "text-foreground hover:bg-hover hover:text-foreground",
                    terminalOpen && "bg-selected text-foreground",
                  )}
                />
              }
            >
              <SquareTerminal />
            </TooltipTrigger>
            <AppTooltipContent side="bottom">
              <span className="text-sm">
                {t("titlebar.toggleTerminal")} ({terminalShortcutLabel})
              </span>
            </AppTooltipContent>
          </Tooltip>
        )}

        {showSidePaneToggle && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-md"
                  data-testid="titlebar-toggle-side-pane"
                  aria-label={t("titlebar.toggleSidePane")}
                  aria-pressed={sidePaneOpen}
                  onClick={toggleSidePane}
                  className={cn(
                    "text-foreground hover:bg-hover hover:text-foreground",
                    sidePaneOpen && "bg-selected text-foreground",
                  )}
                />
              }
            >
              {sidePaneOpen ? (
                <PanelRightExpandedIcon />
              ) : (
                <PanelRightCollapsedIcon />
              )}
            </TooltipTrigger>
            <AppTooltipContent side="bottom">
              <span className="text-sm">
                {t("titlebar.toggleSidePane")} ({sidePaneShortcutLabel})
              </span>
            </AppTooltipContent>
          </Tooltip>
        )}

        {!hideWindowControls && <WindowControls />}
      </div>
    </header>
  );
}
