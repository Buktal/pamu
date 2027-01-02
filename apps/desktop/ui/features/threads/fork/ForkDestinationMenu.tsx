/**
 * Fork destination selector used on completed assistant turn hover bars.
 * In Git repositories opens a popover menu (current root, new managed Worktree, and optional
 * carry-uncommitted-changes when the current execution root is dirty); in plain non-Git folders
 * triggers an immediate `current_root` fork in a single click.
 */

import type { ForkThreadTarget } from "@pamu/contracts";
import { cn } from "cn";
import { FileDiff, FolderGit2, FolderOpen, GitFork } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ForkAvailability } from "./forkModel";
import type { ForkThreadOptions } from "./forkThreadCommand";

export interface ForkDestinationMenuItemsProps {
  hasUncommittedChanges?: boolean;
  onSelect: (target: ForkThreadTarget, options?: ForkThreadOptions) => void;
}

// Renders fork destination items for Git repositories, surfacing carry-uncommitted-changes when dirty.
export function ForkDestinationMenuItems({
  hasUncommittedChanges = false,
  onSelect,
}: ForkDestinationMenuItemsProps) {
  const { t } = useTranslation();

  return (
    <DropdownMenuGroup>
      <AppDropdownMenuItem
        data-testid="fork-target-current-root"
        onClick={() => onSelect("current_root")}
        className="flex items-start gap-2.5 px-2.5 py-2"
      >
        <FolderOpen className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="whitespace-normal text-sm font-medium leading-snug text-foreground">
            {t("thread.forkTargetCurrentRoot")}
          </span>
          <span className="whitespace-normal text-xs leading-snug text-muted-foreground">
            {t("thread.forkTargetCurrentRootHint")}
          </span>
        </div>
      </AppDropdownMenuItem>

      <AppDropdownMenuItem
        data-testid="fork-target-new-worktree"
        onClick={() => onSelect("new_worktree")}
        className="flex items-start gap-2.5 px-2.5 py-2"
      >
        <FolderGit2 className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="whitespace-normal text-sm font-medium leading-snug text-foreground">
            {t("thread.forkTargetNewWorktree")}
          </span>
          <span className="whitespace-normal text-xs leading-snug text-muted-foreground">
            {t("thread.forkTargetNewWorktreeHint")}
          </span>
        </div>
      </AppDropdownMenuItem>

      {hasUncommittedChanges && (
        <AppDropdownMenuItem
          data-testid="fork-target-new-worktree-carry"
          onClick={() =>
            onSelect("new_worktree", { carryUncommittedChanges: true })
          }
          className="flex items-start gap-2.5 px-2.5 py-2"
        >
          <FileDiff className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="whitespace-normal text-sm font-medium leading-snug text-foreground">
              {t("thread.forkTargetNewWorktreeCarry")}
            </span>
            <span className="whitespace-normal text-xs leading-snug text-muted-foreground">
              {t("thread.forkTargetNewWorktreeCarryHint")}
            </span>
          </div>
        </AppDropdownMenuItem>
      )}
    </DropdownMenuGroup>
  );
}

export interface ForkDestinationMenuProps {
  turnId: string;
  isGitRepo: boolean;
  hasUncommittedChanges?: boolean;
  availability: ForkAvailability;
  isForking: boolean;
  onSelectTarget: (
    target: ForkThreadTarget,
    options?: ForkThreadOptions,
  ) => void;
}

// Renders the turn-tail "Fork from here" trigger with Git target popover or single-click plain-folder fork.
export function ForkDestinationMenu({
  turnId,
  isGitRepo,
  hasUncommittedChanges = false,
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
    "text-muted-foreground hover:text-foreground",
    open && "bg-selected text-foreground",
  );

  const triggerContent = isForking ? (
    <AppSpinner className="size-3.5 shrink-0" />
  ) : (
    <GitFork className="size-3.5 shrink-0" />
  );

  // Disabled state or non-Git plain folder uses a direct button wrapped in an explanatory Tooltip.
  if (disabled || !isGitRepo) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="inline-flex">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="turn-fork-button"
                data-turn-id={turnId}
                disabled={disabled}
                aria-label={t("thread.forkFromTurnAction")}
                onClick={() => {
                  if (!disabled) {
                    onSelectTarget("current_root");
                  }
                }}
                className={triggerButtonClass}
              >
                {triggerContent}
              </Button>
            </span>
          }
        />
        <AppTooltipContent side="top">
          <span className="text-sm">{tooltipText}</span>
        </AppTooltipContent>
      </Tooltip>
    );
  }

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip open={open ? false : undefined}>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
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
        <AppTooltipContent side="top">
          <span className="text-sm">{tooltipText}</span>
        </AppTooltipContent>
      </Tooltip>

      <AppDropdownMenuContent
        align="start"
        side="top"
        sideOffset={6}
        data-testid="fork-destination-menu"
        className="w-76 max-w-80"
      >
        <ForkDestinationMenuItems
          hasUncommittedChanges={hasUncommittedChanges}
          onSelect={(target, options) => {
            setOpen(false);
            onSelectTarget(target, options);
          }}
        />
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}
