/**
 * Searchable local branch list panel shared between `GitBranchSwitcher` and `ComposerGitChangesPill`.
 * Filters local branches live (case-insensitive), keeps current branch first, displays detached HEAD
 * orientation and dirty file counts, and provides a footer action to create a new branch.
 */

import { cn } from "cn";
import {
  ArrowLeft,
  Check,
  GitBranch,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { AppSpinner } from "@/components/Spinner";
import { Separator } from "@/components/ui/separator";
import {
  countUniqueChangedFiles,
  filterAndSortLocalBranches,
  resolveGitBranchLabel,
} from "@/features/workspace/git-workflow/gitWorkflowModel";
import {
  gitWorkflowStore,
  useGitWorkflowStore,
} from "@/features/workspace/git-workflow/gitWorkflowStore";
import { createImeCompositionGuard, isSubmitEnterBlocked } from "@/lib/ime";
import { isImeComposing } from "@/lib/shortcuts";
import { useWorkspaceGitStore } from "./workspaceGitStore";

export interface GitBranchListPanelProps {
  onSelectComplete?: () => void;
  onBack?: () => void;
  autoFocusSearch?: boolean;
}

// Renders one local branch option row with an optional non-current delete action button.
function GitBranchListRow({
  branchName,
  isCurrent,
  isActive,
  dirtyFileCount,
  disabled,
  onHover,
  onSelect,
  onDelete,
}: {
  branchName: string;
  isCurrent: boolean;
  isActive: boolean;
  dirtyFileCount: number;
  disabled: boolean;
  onHover: () => void;
  onSelect: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div
      className={cn(
        "group flex w-full min-w-0 items-center gap-0.5 rounded-lg transition-colors",
        isCurrent
          ? "bg-selected font-medium text-foreground"
          : isActive
            ? "bg-surface-hover text-foreground"
            : "text-foreground hover:bg-surface-hover",
      )}
    >
      <Pressable
        id={`git-branch-option-${branchName}`}
        type="button"
        role="option"
        aria-selected={isCurrent}
        data-testid={`git-branch-item-${branchName}`}
        data-branch-current={isCurrent ? "true" : undefined}
        disabled={disabled}
        onMouseEnter={onHover}
        onClick={onSelect}
        className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
      >
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <GitBranch className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate font-mono text-sm">{branchName}</span>
            {isCurrent && dirtyFileCount > 0 && (
              <span className="text-xs text-muted-foreground">
                {t("git.branchDirtyCount", { count: dirtyFileCount })}
              </span>
            )}
          </div>
        </div>
        {isCurrent && <Check className="size-3.5 shrink-0 text-foreground" />}
      </Pressable>
      {!isCurrent && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={disabled}
          data-testid={`git-branch-delete-${branchName}`}
          aria-label={t("git.deleteBranchAria", { branch: branchName })}
          title={t("git.deleteBranchAria", { branch: branchName })}
          onClick={onDelete}
          className="mr-1 shrink-0 text-muted-foreground opacity-60 transition-opacity hover:bg-destructive-surface hover:text-destructive-surface-foreground group-hover:opacity-100 focus-visible:opacity-100"
        >
          <Trash2 className="size-3.5" />
        </Button>
      )}
    </div>
  );
}

// Renders a searchable local Git branch picker with live filter, dirty indicator, and create-branch footer action.
export function GitBranchListPanel({
  onSelectComplete,
  onBack,
  autoFocusSearch = true,
}: GitBranchListPanelProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listboxRef = useRef<HTMLDivElement | null>(null);
  const imeGuardRef = useRef(createImeCompositionGuard());

  const status = useWorkspaceGitStore((state) => state.status);
  const branchesResult = useGitWorkflowStore((state) => state.branchesResult);
  const loadingBranches = useGitWorkflowStore((state) => state.loadingBranches);
  const branchesError = useGitWorkflowStore((state) => state.branchesError);
  const mutationPending = useGitWorkflowStore((state) => state.mutationPending);

  // Focuses the branch search input when opened so keyboard filtering starts immediately.
  useEffect(() => {
    if (!autoFocusSearch) return;
    const frame = requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [autoFocusSearch]);

  const dirtyFileCount = useMemo(
    () => countUniqueChangedFiles(status),
    [status],
  );
  const headInfo = useMemo(
    () => resolveGitBranchLabel(status?.summary ?? null),
    [status?.summary],
  );

  const currentBranchName =
    status?.summary.currentBranch ?? branchesResult?.currentBranch ?? null;

  const filteredBranches = useMemo(() => {
    const raw = (branchesResult?.branches ?? []).map((branch) => ({
      ...branch,
      isCurrent:
        !headInfo.isDetached &&
        currentBranchName !== null &&
        branch.name === currentBranchName,
    }));
    return filterAndSortLocalBranches(raw, query);
  }, [branchesResult?.branches, currentBranchName, headInfo.isDetached, query]);

  const clampedActiveIndex =
    filteredBranches.length === 0
      ? -1
      : Math.min(activeIndex, filteredBranches.length - 1);
  const activeBranch =
    clampedActiveIndex >= 0 ? filteredBranches[clampedActiveIndex] : null;
  const actionsDisabled = mutationPending;

  // Keeps the active keyboard-selected branch visible inside the scrollable listbox.
  useEffect(() => {
    if (activeBranch && listboxRef.current) {
      const node = listboxRef.current.querySelector<HTMLElement>(
        `[id="${CSS.escape(`git-branch-option-${activeBranch.name}`)}"]`,
      );
      node?.scrollIntoView({ block: "nearest" });
    }
  }, [activeBranch]);

  // Handles selecting a local branch to switch HEAD.
  const handleSelectBranch = (branchName: string) => {
    if (actionsDisabled) return;
    onSelectComplete?.();
    void gitWorkflowStore.getState().requestSwitchBranch(branchName);
  };

  // Opens the host-mounted Create Branch dialog and dismisses any parent popover.
  const handleOpenCreateBranch = () => {
    if (actionsDisabled) return;
    onSelectComplete?.();
    gitWorkflowStore.getState().openCreateBranchDialog();
  };

  // Opens the host-mounted Delete Branch confirmation dialog for a non-current branch.
  const handleOpenDeleteBranch = (branchName: string) => {
    if (actionsDisabled) return;
    onSelectComplete?.();
    gitWorkflowStore.getState().openDeleteBranchDialog(branchName);
  };

  return (
    <div
      data-testid="git-branch-list-panel"
      className="flex w-full flex-col overflow-hidden"
    >
      {onBack && (
        <div className="flex items-center gap-1.5 border-b border-border-subtle px-2 py-1.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("git.branchSwitcherBack")}
            onClick={onBack}
            className="text-muted-foreground"
          >
            <ArrowLeft />
          </Button>
          <span className="text-sm font-medium text-foreground">
            {t("git.branchSwitcherHeading")}
          </span>
        </div>
      )}

      {/* Search input row */}
      <div className="border-b border-border-subtle px-2 py-1.5">
        <AppInputGroup className="h-7 rounded-md">
          <InputGroupAddon align="inline-start">
            <Search className="size-3.5 text-subtle-foreground" />
          </InputGroupAddon>
          <AppInputGroupInput
            ref={searchInputRef}
            type="text"
            value={query}
            role="combobox"
            aria-expanded="true"
            aria-controls="git-branch-listbox"
            aria-activedescendant={
              activeBranch
                ? `git-branch-option-${activeBranch.name}`
                : undefined
            }
            data-testid="git-branch-search-input"
            aria-label={t("git.branchSearchPlaceholder")}
            placeholder={t("git.branchSearchPlaceholder")}
            onCompositionStart={() => imeGuardRef.current.onCompositionStart()}
            onCompositionEnd={() => imeGuardRef.current.onCompositionEnd()}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={(event) => {
              if (filteredBranches.length === 0) return;
              if (isImeComposing(event.nativeEvent)) return;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActiveIndex(
                  (clampedActiveIndex + 1) % filteredBranches.length,
                );
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveIndex(
                  clampedActiveIndex <= 0
                    ? filteredBranches.length - 1
                    : clampedActiveIndex - 1,
                );
              } else if (event.key === "Home") {
                event.preventDefault();
                setActiveIndex(0);
              } else if (event.key === "End") {
                event.preventDefault();
                setActiveIndex(filteredBranches.length - 1);
              } else if (
                event.key === "Enter" &&
                activeBranch &&
                !isSubmitEnterBlocked(event.nativeEvent, imeGuardRef.current)
              ) {
                event.preventDefault();
                handleSelectBranch(activeBranch.name);
              }
            }}
          />
          {query.length > 0 && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("git.branchClearSearch")}
                onClick={() => {
                  setQuery("");
                  setActiveIndex(0);
                  searchInputRef.current?.focus();
                }}
                className="size-6 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              >
                <X className="size-3.5" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </AppInputGroup>
      </div>

      {/* Detached HEAD notice */}
      {headInfo.isDetached && (
        <div className="border-b border-border-subtle bg-surface px-3 py-1.5 text-xs text-muted-foreground">
          {t("git.detachedHeadHint", {
            shortOid: headInfo.shortOid ?? "",
          })}
        </div>
      )}

      {/* Branch list */}
      <div
        ref={listboxRef}
        id="git-branch-listbox"
        role="listbox"
        className="flex max-h-60 flex-col gap-0.5 overflow-y-auto p-1"
      >
        {loadingBranches && !branchesResult ? (
          <div className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
            <AppSpinner className="size-3.5" />
            <span>{t("git.loadingBranches")}</span>
          </div>
        ) : branchesError && !branchesResult ? (
          <div className="flex flex-col items-center gap-2 px-3 py-5 text-center">
            <p className="m-0 text-sm text-destructive-surface-foreground">
              {branchesError}
            </p>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() =>
                void gitWorkflowStore.getState().loadBranches({ force: true })
              }
            >
              <RefreshCw />
              <span>{t("files.retry")}</span>
            </Button>
          </div>
        ) : filteredBranches.length === 0 ? (
          <div className="px-3 py-5 text-center text-sm text-muted-foreground">
            {query.trim().length > 0
              ? t("git.branchSearchEmpty", { query: query.trim() })
              : t("git.branchListEmpty")}
          </div>
        ) : (
          filteredBranches.map((branch, index) => (
            <GitBranchListRow
              key={branch.name}
              branchName={branch.name}
              isCurrent={branch.isCurrent}
              isActive={index === clampedActiveIndex}
              dirtyFileCount={dirtyFileCount}
              disabled={actionsDisabled}
              onHover={() => setActiveIndex(index)}
              onSelect={() => handleSelectBranch(branch.name)}
              onDelete={() => handleOpenDeleteBranch(branch.name)}
            />
          ))
        )}
      </div>

      <Separator className="bg-border-subtle" />

      {/* Footer create-branch CTA */}
      <div className="p-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={mutationPending}
          data-testid="git-branch-create-trigger"
          onClick={handleOpenCreateBranch}
          className="w-full justify-start gap-2 rounded-lg px-2.5 text-sm text-foreground"
        >
          <Plus className="text-muted-foreground" />
          <span>{t("git.createBranchAction")}</span>
        </Button>
      </div>
    </div>
  );
}
