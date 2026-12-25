/**
 * Searchable local branch switcher popover trigger mounted in `TitleBar` and `HomeHeaderControls`.
 * Automatically hides when the active workspace is not an available Git repository or when `git` is unavailable.
 */

import { cn } from "cn";
import { ChevronDown, GitBranch } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import {
  AppPopoverContent,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import {
  countUniqueChangedFiles,
  isGitWorkflowAvailable,
  resolveGitBranchLabel,
} from "@/features/workspace/git-workflow/gitWorkflowModel";
import {
  gitWorkflowStore,
  useGitWorkflowStore,
} from "@/features/workspace/git-workflow/gitWorkflowStore";
import { GitBranchListPanel } from "./GitBranchListPanel";
import { useWorkspaceGitStore } from "./workspaceGitStore";
import { useWriteLeaseBusy } from "./writeLeaseStore";

export interface GitBranchSwitcherProps {
  variant?: "titlebar" | "home" | "dialog";
  side?: "top" | "bottom";
  className?: string;
}

// Renders a compact branch switcher trigger and searchable local branch popover for an active Git workspace.
export function GitBranchSwitcher({
  variant = "titlebar",
  side,
  className,
}: GitBranchSwitcherProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  const status = useWorkspaceGitStore((state) => state.status);
  const writeLeaseBusy = useWriteLeaseBusy();
  const mutationPending = useGitWorkflowStore((state) => state.mutationPending);
  const createBranchOpen = useGitWorkflowStore(
    (state) => state.createBranchOpen,
  );
  const switchAssistStep = useGitWorkflowStore(
    (state) => state.switchAssistStep,
  );
  const commitDialogOpen = useGitWorkflowStore(
    (state) => state.commitDialogOpen,
  );

  const visible = isGitWorkflowAvailable(status);
  const headInfo = useMemo(
    () => resolveGitBranchLabel(status?.summary ?? null),
    [status?.summary],
  );
  const dirtyCount = useMemo(() => countUniqueChangedFiles(status), [status]);

  // Refreshes local branches whenever the switcher popover opens so branch metadata stays fresh.
  useEffect(() => {
    if (!open || !visible) return;
    void gitWorkflowStore.getState().loadBranches({ force: true });
  }, [open, visible]);

  // Closes the trigger popover whenever a host-mounted Git workflow dialog opens (except when mounted inside Commit dialog).
  useEffect(() => {
    const blockedByDialog =
      createBranchOpen ||
      switchAssistStep !== null ||
      (variant !== "dialog" && commitDialogOpen);
    if (blockedByDialog) {
      setOpen(false);
    }
  }, [commitDialogOpen, createBranchOpen, switchAssistStep, variant]);

  if (!visible) {
    return null;
  }

  const displayLabel = headInfo.isDetached
    ? t("git.detachedHeadLabel", { shortOid: headInfo.shortOid ?? "" })
    : headInfo.label || t("git.branchFallbackLabel");
  const triggerDisabled =
    mutationPending || (variant === "dialog" && writeLeaseBusy);

  const triggerButton = (
    <Pressable
      type="button"
      data-testid={`git-branch-switcher-${variant}`}
      disabled={triggerDisabled}
      title={writeLeaseBusy ? t("git.writeLeaseBlockedTooltip") : displayLabel}
      aria-label={t("git.branchSwitcherAria", { branch: displayLabel })}
      className={cn(
        "inline-flex min-w-0 cursor-pointer items-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60",
        variant === "home"
          ? "h-7 max-w-48 rounded-full pr-2 pl-3 text-base text-foreground hover:bg-hover"
          : "h-6 max-w-44 rounded-md border border-border-subtle bg-surface px-2 text-xs text-muted-foreground hover:border-border-hover hover:bg-surface-hover hover:text-foreground",
        className,
      )}
    />
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {variant === "dialog" && writeLeaseBusy ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span className="inline-flex">
                <PopoverTrigger render={triggerButton}>
                  <GitBranch className="size-3 shrink-0 text-subtle-foreground" />
                  <span className="min-w-0 truncate font-mono">
                    {displayLabel}
                  </span>
                  <ChevronDown className="size-3 shrink-0 text-subtle-foreground" />
                </PopoverTrigger>
              </span>
            }
          />
          <AppTooltipContent side="bottom">
            <span className="text-sm">{t("git.writeLeaseBlockedTooltip")}</span>
          </AppTooltipContent>
        </Tooltip>
      ) : (
        <PopoverTrigger render={triggerButton}>
          <GitBranch
            className={cn(
              "shrink-0 text-subtle-foreground",
              variant === "home" ? "size-4" : "size-3",
            )}
          />
          <span className="min-w-0 truncate font-mono">{displayLabel}</span>
          {variant !== "dialog" && dirtyCount > 0 && (
            <span
              data-testid={`git-branch-dirty-count-${variant}`}
              className="inline-flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums text-git-modified"
            >
              <span className="size-1.5 rounded-full bg-git-modified" />
              <span>{dirtyCount}</span>
            </span>
          )}
          {mutationPending ? (
            <AppSpinner className="size-3 shrink-0" />
          ) : (
            <ChevronDown
              className={cn(
                "shrink-0 text-subtle-foreground",
                variant === "home" ? "size-3.5" : "size-3",
              )}
            />
          )}
        </PopoverTrigger>
      )}

      <AppPopoverContent
        side={side ?? (variant === "home" ? "top" : "bottom")}
        align={variant === "home" ? "start" : "end"}
        sideOffset={6}
        data-testid="git-branch-switcher-popover"
        className="w-76 max-w-[calc(100vw-2rem)] gap-0 p-0 shadow-composer-soft"
      >
        <GitBranchListPanel onSelectComplete={() => setOpen(false)} />
      </AppPopoverContent>
    </Popover>
  );
}
