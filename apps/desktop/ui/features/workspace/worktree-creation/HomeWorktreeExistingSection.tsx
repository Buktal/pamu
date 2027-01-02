/**
 * Reusable existing-worktree selection list rendered inside `HomeWorktreePickerPanel`
 * when the user switches to the "Reuse existing" tab.
 */

import type { ManagedWorktreeInfo } from "@pamu/contracts";
import { cn } from "cn";
import { Check, FolderGit2, GitBranch, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { formatWorktreeLabel } from "@/features/workspace/worktreeShared";
import type { HomeWorktreeSelection } from "./worktreeCreationModel";

type EnabledWorktreeSelection = Extract<
  HomeWorktreeSelection,
  { enabled: true }
>;

// Renders one selectable reusable managed worktree row inside Existing Worktree mode.
function ExistingWorktreeOptionRow({
  item,
  selected,
  onSelect,
}: {
  item: ManagedWorktreeInfo;
  selected: boolean;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const shortLabel = formatWorktreeLabel(item.path) ?? item.repoName;
  return (
    <Pressable
      type="button"
      onClick={onSelect}
      className={cn(
        "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-surface-hover",
        selected ? "bg-selected text-foreground" : "text-popover-foreground",
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <GitBranch className="size-3 shrink-0 text-subtle-foreground" />
          <span
            title={item.branch ?? shortLabel}
            className="truncate font-mono text-sm font-medium"
          >
            {item.branch ?? shortLabel}
          </span>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="truncate font-mono">{shortLabel}</span>
          {item.dirty?.isDirty && (
            <span className="shrink-0 font-mono text-git-modified">
              {t("worktreeFlow.existingDirtyBadge", {
                count: item.dirty.totalCount,
              })}
            </span>
          )}
        </div>
      </div>
      {selected && <Check className="size-3.5 shrink-0 text-foreground" />}
    </Pressable>
  );
}

// Renders the list of reusable managed worktrees or a guided empty state for Reuse Existing mode.
export function ExistingWorktreeSection({
  selection,
  reusableWorktrees,
  onChangeSelection,
  onClose,
}: {
  selection: Extract<EnabledWorktreeSelection, { mode: "existing" }>;
  reusableWorktrees: readonly ManagedWorktreeInfo[];
  onChangeSelection: (next: EnabledWorktreeSelection) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();

  if (reusableWorktrees.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2.5 px-4 py-6 text-center">
        <FolderGit2 className="size-5 text-subtle-foreground" />
        <p className="text-sm text-muted-foreground">
          {t("worktreeFlow.existingEmptyTitle")}
        </p>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() =>
            onChangeSelection({
              enabled: true,
              mode: "new",
              startRef: null,
              branchName: "",
            })
          }
          className="gap-1.5"
        >
          <Plus />
          <span>{t("worktreeFlow.existingEmptyAction")}</span>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <div className="max-h-60 overflow-y-auto p-1.5">
        <div className="px-2 py-1 text-xs font-medium text-subtle-foreground">
          {t("worktreeFlow.existingWorktreesHeading")}
        </div>
        {reusableWorktrees.map((item) => (
          <ExistingWorktreeOptionRow
            key={item.path}
            item={item}
            selected={selection.worktreePath === item.path}
            onSelect={() => {
              onChangeSelection({
                enabled: true,
                mode: "existing",
                worktreePath: item.path,
              });
              onClose();
            }}
          />
        ))}
      </div>

      <div className="border-t border-border-subtle px-3 py-2">
        <p className="text-xs leading-relaxed text-subtle-foreground">
          {t("worktreeFlow.existingWorktreeNote")}
        </p>
      </div>
    </div>
  );
}
