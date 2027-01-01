/**
 * Confirmation modal for safe bulk cleanup of merged, unlinked, and missing/prunable worktrees.
 * Lists eligible worktrees and protected skipped items (dirty, locked, submodules, checking),
 * allows toggling safe deletion of proven-merged local branches, and locks dismissal while running.
 */

import { AlertTriangle, GitBranch, Trash2 } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog, ConfirmDialogBody } from "@/components/ConfirmDialog";
import { AppCheckbox } from "@/components/FormField";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import type { TranslationKey } from "@/i18n";
import type { BulkCleanupConfirmState } from "./worktreeManageActions";
import {
  type BulkCleanupCandidateKind,
  type BulkCleanupPlan,
  type BulkCleanupSkippedKind,
  formatManagedWorktreeLabel,
} from "./worktreeManageModel";

export interface BulkCleanupConfirmDialogBodyProps {
  confirm: BulkCleanupConfirmState;
  plan: BulkCleanupPlan;
  cleaning: boolean;
  onDeleteMergedBranchesChange: (checked: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}

export interface BulkCleanupConfirmDialogProps {
  confirm: BulkCleanupConfirmState | null;
  plan: BulkCleanupPlan;
  cleaning: boolean;
  onDeleteMergedBranchesChange: (checked: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}

const CANDIDATE_BADGE_MAP: Record<
  BulkCleanupCandidateKind,
  { tone: "success" | "neutral" | "warning"; key: TranslationKey }
> = {
  merged: { tone: "success", key: "worktreeManage.bulkCleanup.reasonMerged" },
  unlinked: {
    tone: "neutral",
    key: "worktreeManage.bulkCleanup.reasonUnlinked",
  },
  missing: { tone: "warning", key: "worktreeManage.bulkCleanup.reasonMissing" },
};

const SKIPPED_BADGE_KEY: Record<BulkCleanupSkippedKind, TranslationKey> = {
  dirty: "worktreeManage.bulkCleanup.skipDirty",
  locked: "worktreeManage.bulkCleanup.skipLocked",
  submodules: "worktreeManage.bulkCleanup.skipSubmodules",
  probe_pending: "worktreeManage.bulkCleanup.skipProbePending",
};

// Renders eligible cleanup list, skipped protected items, merged-branch option, and inline errors.
function BulkCleanupDetails({
  confirm,
  plan,
  cleaning,
  onDeleteMergedBranchesChange,
}: {
  confirm: BulkCleanupConfirmState;
  plan: BulkCleanupPlan;
  cleaning: boolean;
  onDeleteMergedBranchesChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  const checkboxId = useId();

  return (
    <div className="flex flex-col gap-3 py-1">
      {plan.eligible.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-foreground">
            {t("worktreeManage.bulkCleanup.eligibleHeading", {
              count: plan.eligible.length,
            })}
          </span>
          <ul
            data-testid="bulk-cleanup-eligible-list"
            className="divide-y divide-border-subtle rounded-lg bg-surface-recessed"
          >
            {plan.eligible.map(({ worktree, kind }) => {
              const badge = CANDIDATE_BADGE_MAP[kind];
              return (
                <li
                  key={worktree.path}
                  className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate font-medium text-foreground">
                      {formatManagedWorktreeLabel(worktree)}
                    </span>
                    {worktree.branch && (
                      <span className="flex items-center gap-1 truncate font-mono text-muted-foreground">
                        <GitBranch className="size-3 shrink-0" />
                        <span className="truncate">{worktree.branch}</span>
                      </span>
                    )}
                  </div>
                  <StatusBadge tone={badge.tone}>{t(badge.key)}</StatusBadge>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {plan.skipped.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            {t("worktreeManage.bulkCleanup.skippedHeading", {
              count: plan.skipped.length,
            })}
          </span>
          <ul
            data-testid="bulk-cleanup-skipped-list"
            className="divide-y divide-border-subtle rounded-lg border border-border-subtle bg-surface"
          >
            {plan.skipped.map(({ worktree, kind }) => (
              <li
                key={worktree.path}
                className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <span className="truncate text-muted-foreground">
                  {formatManagedWorktreeLabel(worktree)}
                </span>
                <StatusBadge tone="warning">
                  {t(SKIPPED_BADGE_KEY[kind])}
                </StatusBadge>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex items-start gap-2.5 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-foreground">
        <AppCheckbox
          id={checkboxId}
          data-testid="bulk-cleanup-delete-branches-checkbox"
          checked={confirm.deleteMergedBranches}
          disabled={cleaning}
          onCheckedChange={(next) =>
            onDeleteMergedBranchesChange(Boolean(next))
          }
          className="mt-0.5"
        />
        <label
          htmlFor={checkboxId}
          className="cursor-pointer text-sm text-foreground"
        >
          {t("worktreeManage.bulkCleanup.deleteMergedBranchesLabel")}
        </label>
      </div>

      {confirm.errorMessage && (
        <StatusAlert
          tone="destructive"
          data-testid="bulk-cleanup-error"
          icon={<AlertTriangle />}
          description={confirm.errorMessage}
          className="rounded-xl"
        />
      )}
    </div>
  );
}

// Renders Cancel and Clean up footer buttons for the bulk cleanup modal.
function BulkCleanupFooter({
  eligibleCount,
  cleaning,
  onCancel,
  onConfirm,
}: {
  eligibleCount: number;
  cleaning: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <Button
        type="button"
        variant="outline"
        data-testid="bulk-cleanup-cancel-action"
        disabled={cleaning}
        onClick={onCancel}
      >
        {t("worktreeManage.bulkCleanup.cancel")}
      </Button>
      <Button
        type="button"
        variant="destructive"
        data-testid="bulk-cleanup-confirm-action"
        disabled={cleaning || eligibleCount === 0}
        onClick={onConfirm}
      >
        {cleaning ? (
          <>
            <AppSpinner className="size-3.5" />
            <span>{t("worktreeManage.bulkCleanup.cleaning")}</span>
          </>
        ) : (
          <span>
            {t("worktreeManage.bulkCleanup.confirmAction", {
              count: eligibleCount,
            })}
          </span>
        )}
      </Button>
    </>
  );
}

// Pure dialog body shared between BulkCleanupConfirmDialog and static-markup tests.
export function BulkCleanupConfirmDialogBody({
  confirm,
  plan,
  cleaning,
  onDeleteMergedBranchesChange,
  onCancel,
  onConfirm,
}: BulkCleanupConfirmDialogBodyProps) {
  const { t } = useTranslation();
  return (
    <ConfirmDialogBody
      tone="destructive"
      busy={cleaning}
      icon={<Trash2 />}
      title={t("worktreeManage.bulkCleanup.title")}
      description={t("worktreeManage.bulkCleanup.description")}
      footer={
        <BulkCleanupFooter
          eligibleCount={plan.eligible.length}
          cleaning={cleaning}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      }
    >
      <BulkCleanupDetails
        confirm={confirm}
        plan={plan}
        cleaning={cleaning}
        onDeleteMergedBranchesChange={onDeleteMergedBranchesChange}
      />
    </ConfirmDialogBody>
  );
}

// Modal AlertDialog confirming safe bulk cleanup of merged, unlinked, and missing worktrees.
export function BulkCleanupConfirmDialog({
  confirm,
  plan,
  cleaning,
  onDeleteMergedBranchesChange,
  onCancel,
  onConfirm,
}: BulkCleanupConfirmDialogProps) {
  const { t } = useTranslation();
  return (
    <ConfirmDialog
      open={confirm !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !cleaning) onCancel();
      }}
      locked={cleaning}
      tone="destructive"
      busy={cleaning}
      icon={<Trash2 />}
      contentTestId="bulk-cleanup-confirm-dialog"
      contentClassName="sm:max-w-lg"
      title={t("worktreeManage.bulkCleanup.title")}
      description={t("worktreeManage.bulkCleanup.description")}
      footer={
        <BulkCleanupFooter
          eligibleCount={plan.eligible.length}
          cleaning={cleaning}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      }
    >
      {confirm && (
        <BulkCleanupDetails
          confirm={confirm}
          plan={plan}
          cleaning={cleaning}
          onDeleteMergedBranchesChange={onDeleteMergedBranchesChange}
        />
      )}
    </ConfirmDialog>
  );
}
