/**
 * Renders the single unified top window strip integrated into the floating main canvas.
 * Hosts thread title and workspace context when viewing a thread, drag region, utility triggers,
 * side-pane toggle, and Win/Linux window buttons (when the main sheet is the rightmost sheet).
 */

import type { HostPlatform, ShortcutBindingOverride } from "@pamu/contracts";
import { cn } from "cn";
import {
  ChevronRight,
  MessageCirclePlus,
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
import {
  AppTooltipContent,
  ShortcutTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import {
  BrandBadge,
  type HeaderReservedLeftSlot,
  type HeaderReservedRightSlot,
  resolveLeftHeaderReserveClass,
  resolveRightHeaderReserveClass,
  WindowControls,
} from "@/components/shell-chrome";
import { UpdateStatusButton } from "@/features/settings/updater/UpdateStatusButton";
import { TitleBarContextPill } from "@/features/shell/titlebar/TitleBarContextPill";
import { TitleBarHelpMenu } from "@/features/shell/titlebar/TitleBarHelpMenu";
import {
  TitleBarThreadTitle,
  type TitleBarThreadTitleMenuConfig,
} from "@/features/shell/titlebar/TitleBarThreadTitle";
import {
  TitleBarTraceControls,
  type TitleBarTraceControlsConfig,
} from "@/features/shell/titlebar/TitleBarTraceControls";
import { formatShortcutLabel, getShortcutSpec } from "@/lib/shortcuts";
import {
  type ThreadStageMode,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";

const NEW_THREAD_SPEC = getShortcutSpec("new-thread");
const FIND_IN_THREAD_SPEC = getShortcutSpec("find-in-thread");
const TOGGLE_SIDEBAR_SPEC = getShortcutSpec("toggle-sidebar");
const TOGGLE_SIDE_PANE_SPEC = getShortcutSpec("toggle-side-pane");
const TOGGLE_TERMINAL_SPEC = getShortcutSpec("toggle-terminal");

export type { HeaderReservedLeftSlot, HeaderReservedRightSlot };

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
  stageMode?: ThreadStageMode;
  onStageModeChange?: (mode: ThreadStageMode) => void;
  searchOpen: boolean;
  onToggleSearch: () => void;
  onOpenManageWorktrees?: (workspaceId: string) => void;
  threadMenu?: TitleBarThreadTitleMenuConfig | null;
  traceControls?: TitleBarTraceControlsConfig | null;
}

export interface TitleBarBreadcrumbItem {
  label: string;
  onSelect?: () => void;
  testId?: string;
}

interface TitleBarProps {
  threadChrome?: TitleBarThreadChrome | null;
  breadcrumb?: readonly TitleBarBreadcrumbItem[] | null;
  showSidePaneToggle?: boolean;
  showTerminalToggle?: boolean;
  terminalOpen?: boolean;
  onToggleTerminal?: () => void;
  hideWindowControls?: boolean;
  hideCollapsedBrandControls?: boolean;
  reservedLeftSlot?: HeaderReservedLeftSlot;
  reservedRightSlot?: HeaderReservedRightSlot;
}

// Renders a compact top-strip `Parent › Current` breadcrumb trail for push-detail sub-views.
function TitleBarBreadcrumb({
  items,
}: {
  items: readonly TitleBarBreadcrumbItem[];
}) {
  const { t } = useTranslation();
  if (items.length < 2) return null;

  return (
    <nav
      aria-label={t("titlebar.breadcrumbAria")}
      data-testid="titlebar-breadcrumb"
      className="flex min-w-0 items-center overflow-hidden"
    >
      <ol className="flex min-w-0 items-center gap-0.5 overflow-hidden text-base">
        {items.map((item, index) => {
          const current = index === items.length - 1;
          return (
            <li
              key={
                item.testId ?? `${current ? "current" : "parent"}:${item.label}`
              }
              className="flex min-w-0 items-center gap-0.5"
            >
              {index > 0 && (
                <ChevronRight
                  aria-hidden="true"
                  data-testid="titlebar-breadcrumb-separator"
                  className="size-3.5 shrink-0 text-subtle-foreground"
                />
              )}
              {current || !item.onSelect ? (
                <span
                  aria-current={current ? "page" : undefined}
                  data-testid={item.testId}
                  className={cn(
                    "max-w-[min(24rem,42cqw)] truncate px-1.5",
                    current ? "text-foreground" : "text-muted-foreground",
                  )}
                >
                  {item.label}
                </span>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="default"
                  data-testid={item.testId}
                  onClick={item.onSelect}
                  className="min-w-0 shrink px-2 font-normal text-muted-foreground hover:bg-hover hover:text-foreground"
                >
                  <span className="truncate">{item.label}</span>
                </Button>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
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
              <BrandBadge variant="monochrome" />
            </span>
            <ToggleIcon
              aria-hidden="true"
              className="absolute inset-0 m-auto size-4 opacity-0 transition-opacity duration-150 motion-reduce:transition-none group-hover:opacity-100 group-focus-visible:opacity-100"
            />
          </>
        )}
      </TooltipTrigger>
      <AppTooltipContent side="bottom">
        <ShortcutTooltipContent
          label={t("titlebar.toggleSidebar")}
          shortcut={shortcutLabel}
          isMac={isMac}
        />
      </AppTooltipContent>
    </Tooltip>
  );
}

// Renders the compact return chip inside TitleBar when Full View is focused on the conversation surface.
function ReturnToSidePaneButton() {
  const { t } = useTranslation();
  const showReturnToSidePane = useLayoutStore(
    (state) =>
      state.sidePaneOpen &&
      state.sidePaneFullView &&
      state.fullViewSurface === "conversation",
  );
  if (!showReturnToSidePane) return null;
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      data-testid="shell-return-to-side-pane"
      onClick={() => useLayoutStore.getState().setFullViewSurface("side-pane")}
      className="h-7 shrink-0 rounded-lg px-2 text-sm"
    >
      {t("sidePane.returnToSidePane")}
    </Button>
  );
}

// Formats the platform-aware shortcut tooltip labels displayed across TitleBar controls.
function formatTitleBarShortcuts(
  platform: HostPlatform,
  overrides: Readonly<Record<string, ShortcutBindingOverride | undefined>>,
) {
  return {
    newThreadShortcutLabel: formatShortcutLabel(
      NEW_THREAD_SPEC,
      platform,
      overrides,
    ),
    findShortcutLabel: formatShortcutLabel(
      FIND_IN_THREAD_SPEC,
      platform,
      overrides,
    ),
    sidebarShortcutLabel: formatShortcutLabel(
      TOGGLE_SIDEBAR_SPEC,
      platform,
      overrides,
    ),
    sidePaneShortcutLabel: formatShortcutLabel(
      TOGGLE_SIDE_PANE_SPEC,
      platform,
      overrides,
    ),
    terminalShortcutLabel: formatShortcutLabel(
      TOGGLE_TERMINAL_SPEC,
      platform,
      overrides,
    ),
  };
}

// Single canvas-integrated h-12 (48px) top bar unifying window dragging, thread header, utilities, and native-feel controls.
export function TitleBar({
  threadChrome = null,
  breadcrumb = null,
  showSidePaneToggle = false,
  showTerminalToggle = false,
  terminalOpen = false,
  onToggleTerminal,
  hideWindowControls = false,
  hideCollapsedBrandControls = false,
  reservedLeftSlot = "none",
  reservedRightSlot = "none",
}: TitleBarProps) {
  const { t } = useTranslation();
  const sidebarOpen = useLayoutStore((state) => state.sidebarOpen);
  const toggleSidebar = useLayoutStore((state) => state.toggleSidebar);
  const sidePaneOpen = useLayoutStore((state) => state.sidePaneOpen);
  const toggleSidePane = useLayoutStore((state) => state.toggleSidePane);
  const activeView = useNavigationStore((state) => state.activeView);
  const startNewThread = useNavigationStore((state) => state.startNewThread);
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const shortcutOverrides = useSettingsStore(
    (state) => state.settings.shortcutOverrides,
  );

  const isMac = platform === "macos";
  const isWindows = platform === "windows";
  const showCollapsedBrandControls =
    !hideCollapsedBrandControls && !sidebarOpen && activeView !== "settings";
  const hostActionsAvailable = isDesktopHost();
  const {
    newThreadShortcutLabel,
    findShortcutLabel,
    sidebarShortcutLabel,
    sidePaneShortcutLabel,
    terminalShortcutLabel,
  } = formatTitleBarShortcuts(platform, shortcutOverrides);
  const reservedLeftClass = resolveLeftHeaderReserveClass(
    reservedLeftSlot,
    isMac,
  );
  const reservedRightClass = resolveRightHeaderReserveClass(reservedRightSlot);

  return (
    <header
      className={cn(
        "@container/titlebar flex h-12 shrink-0 items-center justify-between gap-2 border-b px-2 select-none",
        // Aligns standalone collapsed brand button horizontally with ShellSidebarHeader (`px-3` = 12px).
        showCollapsedBrandControls && isWindows && "pl-1.5",
        reservedLeftClass,
        reservedRightClass,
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
                  <MessageCirclePlus />
                </TooltipTrigger>
                <AppTooltipContent side="bottom">
                  <ShortcutTooltipContent
                    label={t("sidebar.newThread")}
                    shortcut={newThreadShortcutLabel}
                    isMac={isMac}
                  />
                </AppTooltipContent>
              </Tooltip>
            </motion.div>
          )}
        </AnimatePresence>

        {!threadChrome && breadcrumb && (
          <TitleBarBreadcrumb items={breadcrumb} />
        )}

        {threadChrome && (
          <>
            <TitleBarThreadTitle
              key={threadChrome.threadMenu?.thread.id ?? threadChrome.title}
              title={threadChrome.title}
              isArchived={threadChrome.isArchived}
              isRecovering={threadChrome.isRecovering}
              threadMenu={threadChrome.threadMenu}
            />
            {threadChrome.onStageModeChange && (
              <>
                <span
                  aria-hidden="true"
                  className="mx-1 h-3.5 w-px shrink-0 bg-border/70"
                />
                <SegmentedControl<ThreadStageMode>
                  value={threadChrome.stageMode ?? "chat"}
                  onValueChange={threadChrome.onStageModeChange}
                  ariaLabel={t("trace.modeSwitchAria")}
                  size="xs"
                  variant="recessed"
                  testId="titlebar-thread-mode-switch"
                  className="shrink-0"
                  options={[
                    {
                      value: "chat",
                      label: t("trace.modeChat"),
                      testId: "titlebar-mode-chat",
                    },
                    {
                      value: "trace",
                      label: t("trace.modeTrace"),
                      testId: "titlebar-mode-trace",
                    },
                  ]}
                />
              </>
            )}
          </>
        )}
      </div>

      {/* Native Tauri drag region covers the top empty strip of the floating canvas. */}
      <div data-tauri-drag-region className="h-full min-w-8 flex-1" />

      <div className="flex shrink-0 items-center gap-0.5">
        {threadChrome && (
          <div className="mr-1.5 flex items-center gap-1.5">
            {threadChrome.stageMode === "trace" &&
              threadChrome.traceControls && (
                <TitleBarTraceControls {...threadChrome.traceControls} />
              )}

            <TitleBarContextPill
              workspaceId={threadChrome.workspaceId ?? null}
              workspaceName={threadChrome.workspaceName}
              executionPath={threadChrome.workspacePath}
              worktreePath={threadChrome.worktreePath ?? null}
              gitBranch={threadChrome.gitBranch}
              gitBranchSlot={threadChrome.gitBranchSlot}
              available={threadChrome.executionRootAvailable ?? true}
              isGitRepo={threadChrome.isGitRepo ?? false}
              hostActionsAvailable={hostActionsAvailable}
              onOpenManageWorktrees={threadChrome.onOpenManageWorktrees}
            />

            {threadChrome.stageMode !== "trace" && (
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
                        threadChrome.searchOpen &&
                          "bg-selected text-foreground",
                      )}
                    />
                  }
                >
                  <Search />
                </TooltipTrigger>
                <AppTooltipContent side="bottom">
                  <ShortcutTooltipContent
                    label={t("thread.searchToggle")}
                    shortcut={findShortcutLabel}
                    isMac={isMac}
                  />
                </AppTooltipContent>
              </Tooltip>
            )}
          </div>
        )}

        <UpdateStatusButton />

        {!threadChrome && <TitleBarHelpMenu />}

        <ReturnToSidePaneButton />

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
              <ShortcutTooltipContent
                label={t("titlebar.toggleTerminal")}
                shortcut={terminalShortcutLabel}
                isMac={isMac}
              />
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
              <ShortcutTooltipContent
                label={t("titlebar.toggleSidePane")}
                shortcut={sidePaneShortcutLabel}
                isMac={isMac}
              />
            </AppTooltipContent>
          </Tooltip>
        )}

        {!hideWindowControls && <WindowControls />}
      </div>
    </header>
  );
}
