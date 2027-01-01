/**
 * Renders the top workspace selector, upward Git branch/worktree picker, and setup CTA
 * inside the outer composer tray of `HomeView`. Non-Git folders omit redundant folder labels.
 */

import type { Workspace } from "@pamu/contracts";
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
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  SearchableComboboxOption,
  SearchableComboboxPanel,
  SearchableComboboxPopover,
  type UseSearchableComboboxAriaResult,
} from "@/components/searchable-combobox";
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
  onChangeWorktreeSelection: (next: HomeWorktreeSelection) => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onOpenWorkspacePicker: () => void;
  onRelocateWorkspace: (workspaceId: string) => void;
  onOpenProviderSettings: (instanceId: string) => void;
}

export interface HomeWorkspacePopoverContentProps {
  workspaces: readonly Workspace[];
  activeWorkspace: Workspace | null;
  hostActionsAvailable: boolean;
  query: string;
  clampedIndex: number;
  aria: UseSearchableComboboxAriaResult;
  inputRef?: React.Ref<HTMLInputElement>;
  onSearchChange: (nextQuery: string) => void;
  onKeyDown: React.KeyboardEventHandler<HTMLInputElement>;
  onCompositionStart?: React.CompositionEventHandler<HTMLInputElement>;
  onCompositionEnd?: React.CompositionEventHandler<HTMLInputElement>;
  onHoverIndex: (index: number) => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onOpenWorkspacePicker: () => void;
}

// Renders the unportaled workspace combobox body with option rows and bottom open-folder action.
export function HomeWorkspacePopoverContent({
  workspaces,
  activeWorkspace,
  hostActionsAvailable,
  query,
  clampedIndex,
  aria,
  inputRef,
  onSearchChange,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
  onHoverIndex,
  onSelectWorkspace,
  onOpenWorkspacePicker,
}: HomeWorkspacePopoverContentProps) {
  const { t } = useTranslation();

  return (
    <SearchableComboboxPanel
      query={query}
      itemCount={workspaces.length}
      searchLabel={t("home.searchWorkspacesPlaceholder")}
      searchPlaceholder={t("home.searchWorkspacesPlaceholder")}
      searchInputTestId="home-workspace-search-input"
      listboxLabel={t("home.workspacePlaceholder")}
      inputRef={inputRef}
      inputAriaProps={aria.inputAriaProps}
      listboxAriaProps={aria.listboxAriaProps}
      onSearchChange={onSearchChange}
      onKeyDown={onKeyDown}
      onCompositionStart={onCompositionStart}
      onCompositionEnd={onCompositionEnd}
      emptyState={
        <div className="px-2.5 py-2 text-sm text-subtle-foreground">
          {t("home.noMatchingWorkspaces")}
        </div>
      }
      footer={
        <div className="border-t border-border-subtle p-1">
          <Pressable
            type="button"
            disabled={!hostActionsAvailable}
            data-testid="home-workspace-open-folder"
            onClick={onOpenWorkspacePicker}
            className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-left text-base text-foreground transition-colors hover:bg-menu-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          >
            <FolderPlus className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">
              {t("home.openWorkspaceMenuAction")}
            </span>
          </Pressable>
        </div>
      }
    >
      {workspaces.map((ws, index) => {
        const isSelected = activeWorkspace?.id === ws.id;
        return (
          <SearchableComboboxOption
            key={ws.id}
            optionProps={aria.getOptionProps(index, isSelected)}
            highlighted={index === clampedIndex}
            title={ws.path}
            data-testid={`home-workspace-option-${ws.id}`}
            onMouseEnter={() => onHoverIndex(index)}
            onClick={() => onSelectWorkspace(ws.id)}
            className="h-8"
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
          </SearchableComboboxOption>
        );
      })}
    </SearchableComboboxPanel>
  );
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
  const triggerAriaLabel = activeWorkspace
    ? `${t("home.workspacePlaceholder")}: ${activeWorkspace.name}`
    : undefined;

  return (
    <SearchableComboboxPopover
      open={picker.open}
      onOpenChange={picker.handleOpenChange}
      align="start"
      side="top"
      sideOffset={6}
      popoverTestId="home-workspace-picker-popover"
      popoverClassName="w-64"
      query={picker.query}
      itemCount={picker.filteredWorkspaces.length}
      searchLabel={t("home.searchWorkspacesPlaceholder")}
      searchPlaceholder={t("home.searchWorkspacesPlaceholder")}
      searchInputTestId="home-workspace-search-input"
      listboxLabel={t("home.workspacePlaceholder")}
      inputRef={picker.inputRef}
      inputAriaProps={picker.aria.inputAriaProps}
      listboxAriaProps={picker.aria.listboxAriaProps}
      onSearchChange={picker.handleSearchChange}
      onKeyDown={picker.handleKeyDown}
      onCompositionStart={picker.handleCompositionStart}
      onCompositionEnd={picker.handleCompositionEnd}
      trigger={
        <Button
          type="button"
          variant="ghost"
          size="default"
          aria-label={triggerAriaLabel}
          data-testid="home-workspace-picker-trigger"
          className="h-7 max-w-60 gap-1.5 rounded-lg pr-2 pl-3 text-base font-normal text-foreground hover:bg-hover data-popup-open:bg-hover"
        />
      }
      triggerChildren={
        <>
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
        </>
      }
      emptyState={
        <div className="px-2.5 py-2 text-sm text-subtle-foreground">
          {t("home.noMatchingWorkspaces")}
        </div>
      }
      footer={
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
      }
    >
      {picker.filteredWorkspaces.map((ws, index) => {
        const isSelected = activeWorkspace?.id === ws.id;
        return (
          <SearchableComboboxOption
            key={ws.id}
            optionProps={picker.aria.getOptionProps(index, isSelected)}
            highlighted={index === picker.clampedIndex}
            title={ws.path}
            data-testid={`home-workspace-option-${ws.id}`}
            onMouseEnter={() => picker.setActiveIndex(index)}
            onClick={() => picker.handleSelect(ws.id)}
            className="h-8"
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
          </SearchableComboboxOption>
        );
      })}
    </SearchableComboboxPopover>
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
              onChangeSelection={onChangeWorktreeSelection}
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
