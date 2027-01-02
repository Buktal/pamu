/**
 * Renders the top workspace selector, upward Git branch/worktree picker, and setup CTA
 * inside the outer composer tray of `HomeView`. Non-Git folders omit redundant folder labels.
 */

import type { Workspace } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  Folder,
  FolderGit2,
  FolderPlus,
  GitBranch,
  RefreshCw,
  Search,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
} from "@/components/FormField";
import { AppPopoverContent } from "@/components/Overlays";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import type { ProviderInstanceState } from "@/features/providers/status";
import {
  GitBranchSwitcher,
  isGitWorkflowAvailable,
  useWorkspaceGitStore,
} from "@/features/workspace/git";
import {
  HomeWorktreePicker,
  type HomeWorktreeSelection,
  HomeWorktreeToggle,
  isWorktreeToggleEligible,
} from "@/features/workspace/worktree-creation";
import { useHomeWorkspacePicker } from "./useHomeWorkspacePicker";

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
  allowPullRequestCheckout?: boolean;
  onChangeWorktreeSelection: (next: HomeWorktreeSelection) => void;
  onCheckoutPrNow?: () => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onOpenWorkspacePicker: () => void;
  onRelocateWorkspace: (workspaceId: string) => void;
  onOpenProviderSettings: (instanceId: string) => void;
}

// Upward searchable workspace selector with compact single-line rows and bottom open-folder action.
function HomeWorkspacePopover({
  workspaces,
  activeWorkspace,
  workspaceMissing,
  hostActionsAvailable,
  onSelectWorkspace,
  onOpenWorkspacePicker,
}: {
  workspaces: readonly Workspace[];
  activeWorkspace: Workspace | null;
  workspaceMissing: boolean;
  hostActionsAvailable: boolean;
  onSelectWorkspace: (workspaceId: string) => void;
  onOpenWorkspacePicker: () => void;
}) {
  const { t } = useTranslation();
  const picker = useHomeWorkspacePicker({ workspaces, onSelectWorkspace });

  return (
    <Popover open={picker.open} onOpenChange={picker.handleOpenChange}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="default"
            data-testid="home-workspace-picker-trigger"
            className="h-7 max-w-60 gap-1.5 rounded-lg pr-2 pl-3 text-base font-normal text-foreground hover:bg-hover data-popup-open:bg-hover"
          />
        }
      >
        {workspaceMissing ? (
          <AlertTriangle className="size-4 shrink-0 text-warning-surface-foreground" />
        ) : activeWorkspace?.isGitRepo ? (
          <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
        ) : (
          <Folder className="size-4 shrink-0 text-muted-foreground" />
        )}
        <span className="truncate">
          {activeWorkspace
            ? activeWorkspace.name
            : t("home.workspacePlaceholder")}
        </span>
        <ChevronDown className="size-3.5 shrink-0 text-subtle-foreground" />
      </PopoverTrigger>

      <AppPopoverContent
        align="start"
        side="top"
        sideOffset={6}
        data-testid="home-workspace-picker-popover"
        className="w-64 overflow-hidden rounded-xl border border-border bg-menu p-0 shadow-md"
      >
        <div className="border-b border-border-subtle p-1.5">
          <AppInputGroup className="h-8 rounded-lg">
            <InputGroupAddon align="inline-start">
              <Search
                aria-hidden="true"
                className="size-3.5 text-subtle-foreground"
              />
            </InputGroupAddon>
            <AppInputGroupInput
              ref={picker.inputRef}
              type="text"
              role="searchbox"
              spellCheck={false}
              autoComplete="off"
              value={picker.query}
              data-testid="home-workspace-search-input"
              aria-label={t("home.searchWorkspacesPlaceholder")}
              placeholder={t("home.searchWorkspacesPlaceholder")}
              onChange={(event) =>
                picker.handleSearchChange(event.target.value)
              }
              onCompositionStart={picker.handleCompositionStart}
              onCompositionEnd={picker.handleCompositionEnd}
              onKeyDown={picker.handleKeyDown}
              className="text-sm"
            />
          </AppInputGroup>
        </div>

        <div
          role="listbox"
          aria-label={t("home.workspacePlaceholder")}
          className="flex max-h-60 flex-col gap-0.5 overflow-y-auto p-1"
        >
          {picker.filteredWorkspaces.length === 0 ? (
            <div className="px-2.5 py-2 text-sm text-subtle-foreground">
              {t("home.noMatchingWorkspaces")}
            </div>
          ) : (
            picker.filteredWorkspaces.map((ws, index) => {
              const isSelected = activeWorkspace?.id === ws.id;
              const isHighlighted = index === picker.clampedIndex;
              return (
                <Pressable
                  key={ws.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  title={ws.path}
                  data-testid={`home-workspace-option-${ws.id}`}
                  onMouseEnter={() => picker.setActiveIndex(index)}
                  onClick={() => picker.handleSelect(ws.id)}
                  className={cn(
                    "flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 text-left text-base text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isHighlighted ? "bg-menu-hover" : "hover:bg-menu-hover",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {!ws.available ? (
                      <AlertTriangle className="size-4 shrink-0 text-warning-surface-foreground" />
                    ) : ws.isGitRepo ? (
                      <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <Folder className="size-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate">{ws.name}</span>
                  </span>
                  {isSelected && (
                    <Check className="size-4 shrink-0 text-foreground" />
                  )}
                </Pressable>
              );
            })
          )}
        </div>

        <div className="border-t border-border-subtle p-1">
          <Pressable
            type="button"
            disabled={!hostActionsAvailable}
            data-testid="home-workspace-open-folder"
            onClick={() => {
              picker.handleOpenChange(false);
              onOpenWorkspacePicker();
            }}
            className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-left text-base text-foreground transition-colors hover:bg-menu-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          >
            <FolderPlus className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">
              {t("home.openWorkspaceMenuAction")}
            </span>
          </Pressable>
        </div>
      </AppPopoverContent>
    </Popover>
  );
}

// Renders the workspace popover, upward Git branch/worktree picker, Worktree toggle, and setup CTA.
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
  allowPullRequestCheckout = false,
  onChangeWorktreeSelection,
  onCheckoutPrNow,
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
          <HomeWorkspacePopover
            workspaces={workspaces}
            activeWorkspace={activeWorkspace}
            workspaceMissing={workspaceMissing}
            hostActionsAvailable={hostActionsAvailable}
            onSelectWorkspace={onSelectWorkspace}
            onOpenWorkspacePicker={onOpenWorkspacePicker}
          />
        )}

        {workspaceMissing && activeWorkspace ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={!hostActionsAvailable}
            onClick={() => onRelocateWorkspace(activeWorkspace.id)}
            className="h-7 gap-1.5 rounded-lg px-2 font-medium text-warning-surface-foreground hover:text-warning-surface-foreground"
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
              side="top"
              allowPullRequestCheckout={allowPullRequestCheckout}
              onChangeSelection={onChangeWorktreeSelection}
              onCheckoutPrNow={onCheckoutPrNow}
            />
          ) : showInteractiveBranchSwitcher ? (
            <GitBranchSwitcher variant="home" side="top" />
          ) : activeWorkspace.isGitRepo && activeWorkspace.gitBranch ? (
            <span
              title={activeWorkspace.path}
              className="inline-flex h-7 max-w-48 items-center gap-1.5 rounded-lg pr-2 pl-3 font-mono text-base text-muted-foreground"
            >
              <GitBranch className="size-4 shrink-0 text-subtle-foreground" />
              <span className="truncate">{activeWorkspace.gitBranch}</span>
            </span>
          ) : null
        ) : workspaces.length === 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="default"
            disabled={!hostActionsAvailable}
            onClick={onOpenWorkspacePicker}
            className="h-7 gap-1.5 rounded-lg pr-2 pl-3 text-base font-normal text-foreground hover:bg-hover"
          >
            <FolderPlus className="size-4 text-muted-foreground" />
            <span>{t("sidebar.openWorkspace")}</span>
          </Button>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {needsSetup && !workspaceMissing ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => onOpenProviderSettings(activeInstance.instance.id)}
            className="h-7 gap-1 rounded-lg px-2 font-medium text-warning-surface-foreground hover:text-warning-surface-foreground"
          >
            <span>
              {activeInstance.readiness.kind === "unauthenticated"
                ? t("home.configureLoginCta", { name: activeShortName })
                : t("home.configureProviderCta", { name: activeShortName })}
            </span>
            <ArrowRight />
          </Button>
        ) : (
          noticeVisible &&
          !workspaceMissing && (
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
