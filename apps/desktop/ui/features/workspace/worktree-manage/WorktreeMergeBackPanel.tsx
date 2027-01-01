/**
 * Inline local Merge-back panel rendered beneath a managed worktree row inside
 * `ManagedWorktreesDialog`. Provides target branch selection, merge strategy segmented control,
 * optional post-merge cleanup checkbox, and inline preflight conflict/dirty error reporting.
 */

import type { WorktreeMergeStrategy } from "@pamu/contracts";
import { AlertTriangle, GitBranch, GitMerge, Send } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppCheckbox,
  AppSelect,
  type AppSelectOption,
} from "@/components/FormField";
import { GuardedActionButton } from "@/components/Overlays";
import {
  SegmentedControl,
  type SegmentedControlOption,
} from "@/components/SegmentedControl";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import type { MergeBackPanelState } from "./worktreeManageActions";
import { worktreeBlockerTranslationKey } from "./worktreeManageModel";

export interface WorktreeMergeBackPanelProps {
  panel: MergeBackPanelState;
  merging: boolean;
  conflictAgentDisabled?: boolean;
  conflictAgentTooltip?: string | null;
  dispatchingConflictToAgent?: boolean;
  onTargetBranchChange: (branch: string) => void;
  onStrategyChange: (strategy: WorktreeMergeStrategy) => void;
  onRemoveAfterMergeChange: (checked: boolean) => void;
  onResolveConflictsWithAgent?: () => void;
  onCancel: () => void;
  onSubmit: () => void;
}

// Renders the Send-to-Agent action button (with optional disabled tooltip) for merge-back conflicts.
function MergeBackConflictAgentAction({
  disabled,
  tooltip,
  dispatching,
  onClick,
}: {
  disabled: boolean;
  tooltip: string | null;
  dispatching: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  return (
    <GuardedActionButton
      type="button"
      variant="outline"
      size="xs"
      data-testid="worktree-merge-resolve-conflicts-agent"
      disabled={disabled}
      disabledReason={tooltip}
      tooltipSide="top"
      onClick={onClick}
    >
      {dispatching ? (
        <AppSpinner className="size-3" />
      ) : (
        <Send data-icon="inline-start" />
      )}
      <span>
        {dispatching
          ? t("worktreeManage.mergeBack.resolvingWithAgentAction")
          : t("worktreeManage.mergeBack.resolveWithAgentAction")}
      </span>
    </GuardedActionButton>
  );
}

// Renders target branch select, merge strategy toggle, cleanup option, preflight alerts, and submit actions.
export function WorktreeMergeBackPanel({
  panel,
  merging,
  conflictAgentDisabled = false,
  conflictAgentTooltip = null,
  dispatchingConflictToAgent = false,
  onTargetBranchChange,
  onStrategyChange,
  onRemoveAfterMergeChange,
  onResolveConflictsWithAgent,
  onCancel,
  onSubmit,
}: WorktreeMergeBackPanelProps) {
  const { t } = useTranslation();
  const cleanupCheckboxId = useId();
  const targetOptions: AppSelectOption<string>[] = panel.targetOptions.map(
    (branch) => ({
      value: branch,
      label: branch,
      icon: <GitBranch className="size-3.5 text-muted-foreground" />,
      mono: true,
    }),
  );
  const strategyOptions: SegmentedControlOption<WorktreeMergeStrategy>[] = [
    {
      value: "fast_forward",
      label: t("worktreeManage.mergeBack.strategyFastForward"),
      disabled: merging,
      testId: "worktree-merge-strategy-ff",
    },
    {
      value: "merge_commit",
      label: t("worktreeManage.mergeBack.strategyMergeCommit"),
      disabled: merging,
      testId: "worktree-merge-strategy-merge",
    },
    {
      value: "squash",
      label: t("worktreeManage.mergeBack.strategySquash"),
      disabled: merging,
      testId: "worktree-merge-strategy-squash",
    },
  ];
  const submitDisabled =
    merging || panel.loadingTargets || !panel.targetBranch.trim();

  return (
    <div
      data-testid="worktree-merge-back-panel"
      className="mt-2.5 flex flex-col gap-3 rounded-lg border border-border-subtle bg-card p-3"
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,180px)_minmax(0,1fr)]">
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">
            {t("worktreeManage.mergeBack.targetBranchLabel")}
          </span>
          <AppSelect
            testId="worktree-merge-target-select"
            ariaLabel={t("worktreeManage.mergeBack.targetBranchLabel")}
            value={panel.targetBranch}
            onValueChange={onTargetBranchChange}
            options={targetOptions}
            disabled={
              merging || panel.loadingTargets || targetOptions.length === 0
            }
            placeholder={
              panel.loadingTargets
                ? t("worktreeManage.mergeBack.loadingTargets")
                : t("worktreeManage.mergeBack.targetBranchPlaceholder")
            }
          />
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">
            {t("worktreeManage.mergeBack.strategyLabel")}
          </span>
          <SegmentedControl
            testId="worktree-merge-strategy-control"
            ariaLabel={t("worktreeManage.mergeBack.strategyLabel")}
            value={panel.strategy}
            onValueChange={onStrategyChange}
            options={strategyOptions}
            size="sm"
            variant="recessed"
            fullWidth
          />
        </div>
      </div>

      <div className="flex items-start gap-2.5">
        <AppCheckbox
          id={cleanupCheckboxId}
          data-testid="worktree-merge-remove-after-checkbox"
          checked={panel.removeAfterMerge}
          disabled={merging}
          onCheckedChange={(next) => onRemoveAfterMergeChange(Boolean(next))}
          className="mt-0.5"
        />
        <label
          htmlFor={cleanupCheckboxId}
          className="cursor-pointer text-xs text-foreground"
        >
          {t("worktreeManage.mergeBack.removeAfterMerge")}
        </label>
      </div>

      {panel.errorMessage && (
        <StatusAlert
          tone="destructive"
          data-testid="worktree-merge-back-error"
          icon={<AlertTriangle />}
          title={t("worktreeManage.mergeBack.errorTitle")}
          description={panel.errorMessage}
          className="rounded-lg"
          action={
            panel.conflictFiles.length > 0 && onResolveConflictsWithAgent ? (
              <MergeBackConflictAgentAction
                disabled={conflictAgentDisabled || merging}
                tooltip={conflictAgentTooltip}
                dispatching={dispatchingConflictToAgent}
                onClick={onResolveConflictsWithAgent}
              />
            ) : undefined
          }
        >
          {panel.conflictFiles.length > 0 && (
            <ul
              data-testid="worktree-merge-conflict-files"
              className="mt-1 list-disc space-y-0.5 pl-4 font-mono text-xs"
            >
              {panel.conflictFiles.map((file) => (
                <li key={file} className="break-all">
                  {file}
                </li>
              ))}
            </ul>
          )}
          {panel.blockers.length > 0 && (
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs">
              {panel.blockers.map((blocker) => (
                <li key={blocker.kind}>
                  {t(worktreeBlockerTranslationKey(blocker.kind), {
                    count: blocker.count,
                  })}
                </li>
              ))}
            </ul>
          )}
        </StatusAlert>
      )}

      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="worktree-merge-cancel"
          disabled={merging}
          onClick={onCancel}
        >
          {t("worktreeManage.mergeBack.cancel")}
        </Button>
        <Button
          type="button"
          variant="default"
          size="sm"
          data-testid="worktree-merge-submit"
          disabled={submitDisabled}
          onClick={onSubmit}
        >
          {merging ? (
            <>
              <AppSpinner className="size-3.5" />
              <span>{t("worktreeManage.mergeBack.merging")}</span>
            </>
          ) : (
            <>
              <GitMerge data-icon="inline-start" />
              <span>
                {panel.targetBranch
                  ? t("worktreeManage.mergeBack.submit", {
                      branch: panel.targetBranch,
                    })
                  : t("worktreeManage.mergeBack.submitDefault")}
              </span>
            </>
          )}
        </Button>
      </div>
    </div>
  );
}
