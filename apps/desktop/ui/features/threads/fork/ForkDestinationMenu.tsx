/**
 * Fork destination selector used on completed assistant turn hover bars.
 * In Git repositories opens a two-option popover menu (current root vs new managed Worktree);
 * in plain non-Git folders triggers an immediate `current_root` fork in a single click.
 */

import type { ForkThreadTarget } from "@pamu/contracts";
import { cn } from "cn";
import { FolderGit2, FolderOpen, GitFork } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { ForkAvailability } from "./forkModel";

export interface ForkDestinationMenuProps {
  turnId: string;
  isGitRepo: boolean;
  availability: ForkAvailability;
  isForking: boolean;
  onSelectTarget: (target: ForkThreadTarget) => void;
}

// Renders the turn-tail "Fork from here" trigger with Git two-target popover or single-click plain-folder fork.
export function ForkDestinationMenu({
  turnId,
  isGitRepo,
  availability,
  isForking,
  onSelectTarget,
}: ForkDestinationMenuProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  const disabled = !availability.allowed || isForking;
  const tooltipText = isForking
    ? t("thread.forkCreating")
    : availability.disabledReasonKey
      ? t(availability.disabledReasonKey)
      : t("thread.forkFromTurnAction");

  const triggerButtonClass = cn(
    "inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition-colors",
    disabled
      ? "cursor-not-allowed opacity-50"
      : "cursor-pointer hover:bg-surface hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
    open && "bg-surface text-foreground",
  );

  const triggerContent = (
    <>
      {isForking ? (
        <Spinner className="size-3 shrink-0" />
      ) : (
        <GitFork className="size-3 shrink-0" />
      )}
      <span>
        {isForking ? t("thread.forkCreating") : t("thread.forkFromTurnAction")}
      </span>
    </>
  );

  // Disabled state or non-Git plain folder uses a direct button wrapped in an explanatory Tooltip.
  if (disabled || !isGitRepo) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="inline-flex">
              <Pressable
                type="button"
                data-testid="turn-fork-button"
                data-turn-id={turnId}
                disabled={disabled}
                aria-label={t("thread.forkFromTurnAction")}
                title={tooltipText}
                onClick={() => {
                  if (!disabled) {
                    onSelectTarget("current_root");
                  }
                }}
                className={triggerButtonClass}
              >
                {triggerContent}
              </Pressable>
            </span>
          }
        />
        <TooltipContent side="top">
          <span className="text-sm">{tooltipText}</span>
        </TooltipContent>
      </Tooltip>
    );
  }

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Pressable
                  type="button"
                  data-testid="turn-fork-button"
                  data-turn-id={turnId}
                  aria-label={t("thread.forkFromTurnAction")}
                  className={triggerButtonClass}
                />
              }
            >
              {triggerContent}
            </DropdownMenuTrigger>
          }
        />
        <TooltipContent side="top">
          <span className="text-sm">{tooltipText}</span>
        </TooltipContent>
      </Tooltip>

      <AppDropdownMenuContent
        align="start"
        side="top"
        sideOffset={6}
        data-testid="fork-destination-menu"
        className="w-72"
      >
        <DropdownMenuGroup>
          <AppDropdownMenuItem
            data-testid="fork-target-current-root"
            onClick={() => {
              setOpen(false);
              onSelectTarget("current_root");
            }}
            className="flex items-start gap-2.5 px-2.5 py-2"
          >
            <FolderOpen className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm font-medium text-foreground">
                {t("thread.forkTargetCurrentRoot")}
              </span>
              <span className="text-xs text-muted-foreground">
                {t("thread.forkTargetCurrentRootHint")}
              </span>
            </div>
          </AppDropdownMenuItem>

          <AppDropdownMenuItem
            data-testid="fork-target-new-worktree"
            onClick={() => {
              setOpen(false);
              onSelectTarget("new_worktree");
            }}
            className="flex items-start gap-2.5 px-2.5 py-2"
          >
            <FolderGit2 className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm font-medium text-foreground">
                {t("thread.forkTargetNewWorktree")}
              </span>
              <span className="text-xs text-muted-foreground">
                {t("thread.forkTargetNewWorktreeHint")}
              </span>
            </div>
          </AppDropdownMenuItem>
        </DropdownMenuGroup>
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}
