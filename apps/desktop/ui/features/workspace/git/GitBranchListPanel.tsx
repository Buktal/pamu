/**
 * Searchable local branch list panel shared between `GitBranchSwitcher` and `ComposerGitChangesPill`.
 * Filters local branches live (case-insensitive), keeps current branch first, displays detached HEAD
 * orientation and dirty file counts, and provides a footer action to create a new branch.
 */
import {
  ArrowLeft,
  Check,
  GitBranch,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  countUniqueChangedFiles,
  filterAndSortLocalBranches,
  resolveGitBranchLabel,
} from "../git-workflow/gitWorkflowModel";
import {
  gitWorkflowStore,
  useGitWorkflowStore,
} from "../git-workflow/gitWorkflowStore";
import { useWorkspaceGitStore } from "./workspaceGitStore";
import { useWriteLeaseBusy } from "./writeLeaseStore";

export interface GitBranchListPanelProps {
  onSelectComplete?: () => void;
  onBack?: () => void;
  autoFocusSearch?: boolean;
}

// Renders a searchable local Git branch picker with live filter, dirty indicator, and create-branch footer action.
export function GitBranchListPanel({
  onSelectComplete,
  onBack,
  autoFocusSearch = true,
}: GitBranchListPanelProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const status = useWorkspaceGitStore((state) => state.status);
  const writeLeaseBusy = useWriteLeaseBusy();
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

  const actionsDisabled = writeLeaseBusy || mutationPending;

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
          <span className="text-ui-sm font-medium text-foreground">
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
            data-testid="git-branch-search-input"
            aria-label={t("git.branchSearchPlaceholder")}
            placeholder={t("git.branchSearchPlaceholder")}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query.length > 0 && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("git.branchClearSearch")}
                onClick={() => setQuery("")}
                className="size-5 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              >
                <X className="size-3" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </AppInputGroup>
      </div>

      {/* Detached HEAD notice */}
      {headInfo.isDetached && (
        <div className="border-b border-border-subtle bg-surface px-3 py-1.5 text-ui-xs text-muted-foreground">
          {t("git.detachedHeadHint", {
            shortOid: headInfo.shortOid ?? "",
          })}
        </div>
      )}

      {/* Branch list */}
      <div className="flex max-h-60 flex-col gap-0.5 overflow-y-auto p-1">
        {loadingBranches && !branchesResult ? (
          <div className="flex items-center justify-center gap-2 py-6 text-ui-sm text-muted-foreground">
            <Spinner className="size-3.5" />
            <span>{t("git.loadingBranches")}</span>
          </div>
        ) : branchesError && !branchesResult ? (
          <div className="flex flex-col items-center gap-2 px-3 py-5 text-center">
            <p className="m-0 text-ui-sm text-destructive">{branchesError}</p>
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
          <div className="px-3 py-5 text-center text-ui-sm text-muted-foreground">
            {query.trim().length > 0
              ? t("git.branchSearchEmpty", { query: query.trim() })
              : t("git.branchListEmpty")}
          </div>
        ) : (
          filteredBranches.map((branch) => (
            <button
              key={branch.name}
              type="button"
              data-testid={`git-branch-item-${branch.name}`}
              data-branch-current={branch.isCurrent ? "true" : undefined}
              disabled={actionsDisabled}
              onClick={() => handleSelectBranch(branch.name)}
              className={cn(
                "flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-control transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60",
                branch.isCurrent
                  ? "bg-selected font-medium text-foreground"
                  : "text-foreground hover:bg-surface-hover",
              )}
            >
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <GitBranch className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-mono text-ui-control">
                    {branch.name}
                  </span>
                  {branch.isCurrent && dirtyFileCount > 0 && (
                    <span className="text-ui-xs text-muted-foreground">
                      {t("git.branchDirtyCount", { count: dirtyFileCount })}
                    </span>
                  )}
                </div>
              </div>
              {branch.isCurrent && (
                <Check className="size-3.5 shrink-0 text-foreground" />
              )}
            </button>
          ))
        )}
      </div>

      <Separator className="bg-border-subtle" />

      {/* Footer create-branch CTA */}
      <div className="p-1">
        {writeLeaseBusy ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="block w-full">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled
                    data-testid="git-branch-create-trigger"
                    className="w-full justify-start gap-2 rounded-lg px-2.5 text-ui-control text-muted-foreground"
                  >
                    <Plus />
                    <span>{t("git.createBranchAction")}</span>
                  </Button>
                </span>
              }
            />
            <TooltipContent side="top">
              <span className="text-ui-sm">
                {t("git.writeLeaseBlockedTooltip")}
              </span>
            </TooltipContent>
          </Tooltip>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={mutationPending}
            data-testid="git-branch-create-trigger"
            onClick={handleOpenCreateBranch}
            className="w-full justify-start gap-2 rounded-lg px-2.5 text-ui-control text-foreground"
          >
            <Plus className="text-muted-foreground" />
            <span>{t("git.createBranchAction")}</span>
          </Button>
        )}
      </div>
    </div>
  );
}
