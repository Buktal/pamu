/**
 * Renders the top workspace selector, branch/folder status indicator, and setup/notice CTA
 * inside the outer composer tray of `HomeView`.
 */

import type { Workspace } from "@pamu/contracts";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  RefreshCw,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
  AppDropdownMenuLabel,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ProviderInstanceState } from "@/features/providers/status";
import {
  GitBranchSwitcher,
  isGitWorkflowAvailable,
  useWorkspaceGitStore,
} from "@/features/workspace/git";
import { truncatePathMiddle } from "@/features/workspace/workspaceUtils";
import {
  HomeWorktreePicker,
  type HomeWorktreeSelection,
  HomeWorktreeToggle,
  isWorktreeToggleEligible,
} from "@/features/workspace/worktree-creation";

export interface HomeHeaderControlsProps {
  workspaces: readonly Workspace[];
  activeWorkspace: Workspace | null;
  workspaceMissing: boolean;
  hostActionsAvailable: boolean;
  activeInstance: ProviderInstanceState;
  activeShortName: string;
  needsSetup: boolean;
  noticeVisible: boolean;
  noticeText: string;
  worktreeSelection: HomeWorktreeSelection;
  worktreeDisabled?: boolean;
  onChangeWorktreeSelection: (next: HomeWorktreeSelection) => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onOpenWorkspacePicker: () => void;
  onRelocateWorkspace: (workspaceId: string) => void;
  onOpenProviderSettings: (instanceId: string) => void;
}

// Renders the workspace dropdown, branch/worktree picker, right-aligned Worktree toggle, and setup CTA for HomeView.
export function HomeHeaderControls({
  workspaces,
  activeWorkspace,
  workspaceMissing,
  hostActionsAvailable,
  activeInstance,
  activeShortName,
  needsSetup,
  noticeVisible,
  noticeText,
  worktreeSelection,
  worktreeDisabled = false,
  onChangeWorktreeSelection,
  onSelectWorkspace,
  onOpenWorkspacePicker,
  onRelocateWorkspace,
  onOpenProviderSettings,
}: HomeHeaderControlsProps) {
  const { t } = useTranslation();
  const gitWorkspaceId = useWorkspaceGitStore((state) => state.workspaceId);
  const gitStatus = useWorkspaceGitStore((state) => state.status);
  const showInteractiveBranchSwitcher =
    activeWorkspace !== null &&
    gitWorkspaceId === activeWorkspace.id &&
    isGitWorkflowAvailable(gitStatus);
  const worktreeEligible = isWorktreeToggleEligible(activeWorkspace);
  const currentBranchLabel =
    (gitWorkspaceId === activeWorkspace?.id
      ? gitStatus?.summary.currentBranch
      : null) ??
    activeWorkspace?.gitBranch ??
    t("home.branchPlaceholder");

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-1 p-1.5">
      <div className="flex min-w-0 items-center gap-0.5">
        {(workspaces.length > 0 || activeWorkspace !== null) && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="default"
                  className="h-7 max-w-60 gap-1.5 rounded-full pr-2 pl-3 text-base font-normal text-foreground hover:bg-hover"
                />
              }
            >
              {workspaceMissing ? (
                <AlertTriangle className="size-4 shrink-0 text-warning-surface-foreground" />
              ) : (
                <FolderOpen className="size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate">
                {activeWorkspace
                  ? activeWorkspace.name
                  : t("home.workspacePlaceholder")}
              </span>
              <ChevronDown className="size-3.5 shrink-0 text-subtle-foreground" />
            </DropdownMenuTrigger>

            <AppDropdownMenuContent
              align="start"
              side="bottom"
              sideOffset={6}
              className="w-72 rounded-lg p-1"
            >
              {workspaces.length > 0 && (
                <DropdownMenuGroup>
                  <AppDropdownMenuLabel className="px-2.5 py-1 text-subtle-foreground">
                    {t("home.recentWorkspacesLabel")}
                  </AppDropdownMenuLabel>

                  {workspaces.map((ws) => {
                    const isSelected = activeWorkspace?.id === ws.id;
                    return (
                      <AppDropdownMenuItem
                        key={ws.id}
                        onClick={() => onSelectWorkspace(ws.id)}
                        className="flex items-center justify-between gap-2 rounded-md px-2.5 py-2"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          {ws.available ? (
                            <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
                          ) : (
                            <AlertTriangle className="size-3.5 shrink-0 text-warning-surface-foreground" />
                          )}
                          <div className="flex min-w-0 flex-col">
                            <span className="truncate font-medium text-foreground">
                              {ws.name}
                            </span>
                            <span className="truncate font-mono text-xs text-muted-foreground">
                              {ws.available
                                ? truncatePathMiddle(ws.path, 34)
                                : t("sidebar.workspaceMissing")}
                            </span>
                          </div>
                        </div>
                        {isSelected && (
                          <Check className="size-3.5 shrink-0 text-foreground" />
                        )}
                      </AppDropdownMenuItem>
                    );
                  })}
                </DropdownMenuGroup>
              )}

              {workspaces.length > 0 && (
                <DropdownMenuSeparator className="my-1 bg-border-subtle" />
              )}

              <DropdownMenuGroup>
                <AppDropdownMenuItem
                  disabled={!hostActionsAvailable}
                  onClick={onOpenWorkspacePicker}
                  className="flex items-center gap-2 rounded-md px-2.5 py-2 text-foreground"
                >
                  <FolderPlus className="size-3.5 text-muted-foreground" />
                  <span>{t("home.openWorkspaceMenuAction")}</span>
                </AppDropdownMenuItem>
              </DropdownMenuGroup>
            </AppDropdownMenuContent>
          </DropdownMenu>
        )}

        {workspaceMissing && activeWorkspace ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={!hostActionsAvailable}
            onClick={() => onRelocateWorkspace(activeWorkspace.id)}
            className="h-7 gap-1.5 rounded-md px-2 font-medium text-warning-surface-foreground hover:text-warning-surface-foreground"
          >
            <RefreshCw />
            <span>{t("home.workspaceMissingChip")}</span>
          </Button>
        ) : activeWorkspace ? (
          worktreeEligible && worktreeSelection.enabled ? (
            <HomeWorktreePicker
              workspaceId={activeWorkspace.id}
              currentBranchLabel={currentBranchLabel}
              selection={worktreeSelection}
              disabled={worktreeDisabled}
              side="bottom"
              onChangeSelection={onChangeWorktreeSelection}
            />
          ) : showInteractiveBranchSwitcher ? (
            <GitBranchSwitcher variant="home" side="bottom" />
          ) : activeWorkspace.isGitRepo && activeWorkspace.gitBranch ? (
            <span
              title={activeWorkspace.path}
              className="inline-flex h-7 max-w-48 items-center gap-1.5 rounded-full pr-2 pl-3 font-mono text-base text-muted-foreground"
            >
              <GitBranch className="size-4 shrink-0 text-subtle-foreground" />
              <span className="truncate">{activeWorkspace.gitBranch}</span>
            </span>
          ) : (
            <span
              title={activeWorkspace.path}
              className="inline-flex h-7 items-center gap-1.5 rounded-full pr-2 pl-3 text-base text-muted-foreground"
            >
              <Folder className="size-4 shrink-0 text-subtle-foreground" />
              <span>{t("home.plainFolderLabel")}</span>
            </span>
          )
        ) : workspaces.length === 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="default"
            disabled={!hostActionsAvailable}
            onClick={onOpenWorkspacePicker}
            className="h-7 gap-1.5 rounded-full pr-2 pl-3 text-base font-normal text-foreground hover:bg-hover"
          >
            <FolderPlus className="size-4 text-muted-foreground" />
            <span>{t("sidebar.openWorkspace")}</span>
          </Button>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {needsSetup ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => onOpenProviderSettings(activeInstance.instance.id)}
            className="h-7 gap-1 rounded-md px-2 font-medium text-warning-surface-foreground hover:text-warning-surface-foreground"
          >
            <span>
              {activeInstance.readiness.kind === "unauthenticated"
                ? t("home.configureLoginCta", { name: activeShortName })
                : t("home.configureProviderCta", { name: activeShortName })}
            </span>
            <ArrowRight />
          </Button>
        ) : (
          noticeVisible && (
            <span className="truncate text-xs text-warning-surface-foreground">
              {noticeText}
            </span>
          )
        )}

        {worktreeEligible && (
          <HomeWorktreeToggle
            checked={worktreeSelection.enabled}
            disabled={worktreeDisabled}
            onCheckedChange={(checked) => {
              onChangeWorktreeSelection(
                checked
                  ? {
                      enabled: true,
                      mode: "new",
                      startRef: null,
                      branchName: "",
                    }
                  : { enabled: false },
              );
            }}
          />
        )}
      </div>
    </div>
  );
}
