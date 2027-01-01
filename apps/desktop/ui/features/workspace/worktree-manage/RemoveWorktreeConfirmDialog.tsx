/**
 * Safe removal confirmation view for a Pamu-managed Git worktree rendered inline inside
 * `ManagedWorktreesDialog` so removal never stacks a second modal backdrop or focus trap.
 * Clearly lists permanent directory deletion, preserved local Git branch, and read-only session impact,
 * gates dirty/locked/submodule/crash-leftover removal behind an explicit opt-in checkbox, renders
 * structured occupancy blockers when rejected, and locks dismissal while removal executes.
 */

import {
  AlertTriangle,
  ArrowLeft,
  GitBranch,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialogBody } from "@/components/ConfirmDialog";
import { AppCheckbox } from "@/components/FormField";
import {
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { truncatePathMiddle } from "@/features/workspace/workspaceUtils";
import type { RemoveWorktreeConfirmState } from "./managedWorktreesDialogStore";
import {
  formatManagedWorktreeLabel,
  requiresWorktreeForceConfirmation,
  worktreeBlockerTranslationKey,
} from "./worktreeManageModel";

export interface RemoveWorktreeConfirmDialogBodyProps {
  target: RemoveWorktreeConfirmState;
  removing: boolean;
  onForceConfirmedChange: (checked: boolean) => void;
  onDeleteMergedBranchChange?: (checked: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}

// Renders dirty/locked/submodule/crash-leftover destructive warning box with explicit force checkbox.
function ForceConfirmationSection({
  target,
  removing,
  onForceConfirmedChange,
}: {
  target: RemoveWorktreeConfirmState;
  removing: boolean;
  onForceConfirmedChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  const checkboxId = useId();
  const dirty = target.dirty;
  const isDirty = dirty?.isDirty === true;

  return (
    <StatusAlert
      tone="destructive"
      data-testid="remove-worktree-dirty-warning"
      icon={<AlertTriangle />}
      title={t("worktreeManage.confirm.dirtyWarningTitle")}
      className="rounded-xl px-3.5 py-3"
    >
      <div className="flex flex-col gap-1 text-xs">
        {isDirty && dirty && (
          <p>
            {t("worktreeManage.confirm.dirtyWarningCounts", {
              total: dirty.totalCount,
              staged: dirty.stagedCount,
              unstaged: dirty.unstagedCount,
              untracked: dirty.untrackedCount,
            })}
          </p>
        )}
        {target.worktree.health === "crash_leftover" && (
          <p>{t("worktreeManage.confirm.crashLeftoverNotice")}</p>
        )}
        {target.locked && target.worktree.health !== "crash_leftover" && (
          <p>
            {target.lockReason
              ? t("worktreeManage.confirm.lockedNotice", {
                  reason: target.lockReason,
                })
              : t("worktreeManage.confirm.lockedNoticeGeneric")}
          </p>
        )}
        {target.hasSubmodules && (
          <p>{t("worktreeManage.confirm.submodulesNotice")}</p>
        )}
        {target.probePending && (
          <p data-testid="remove-worktree-probe-pending-notice">
            {t("worktreeManage.confirm.probePendingNotice")}
          </p>
        )}
      </div>

      <div className="mt-2 flex items-start gap-2.5 rounded-lg border border-border-subtle bg-background px-3 py-2 text-foreground">
        <AppCheckbox
          id={checkboxId}
          data-testid="remove-worktree-force-checkbox"
          checked={target.forceConfirmed}
          disabled={removing}
          onCheckedChange={(next) => onForceConfirmedChange(Boolean(next))}
          className="mt-0.5"
        />
        <label
          htmlFor={checkboxId}
          className="cursor-pointer text-sm font-medium text-foreground"
        >
          {isDirty
            ? t("worktreeManage.confirm.forceCheckboxDirty")
            : t("worktreeManage.confirm.forceCheckboxProtected")}
        </label>
      </div>
    </StatusAlert>
  );
}

// Renders structured occupancy blockers returned by the synchronous removal gate.
function RemovalBlockersAlert({
  target,
}: {
  target: RemoveWorktreeConfirmState;
}) {
  const { t } = useTranslation();
  if (target.blockers.length === 0 && !target.errorMessage) return null;

  return (
    <StatusAlert
      tone="destructive"
      data-testid="remove-worktree-blockers-alert"
      icon={<ShieldAlert />}
      title={
        target.blockers.length > 0
          ? t("worktreeManage.confirm.blockersTitle")
          : undefined
      }
      description={target.errorMessage ?? undefined}
      className="rounded-xl"
    >
      {target.blockers.length > 0 && (
        <ul className="list-disc space-y-1 pl-4 text-xs">
          {target.blockers.map((blocker) => (
            <li key={blocker.kind}>
              <span>
                {t(worktreeBlockerTranslationKey(blocker.kind), {
                  count: blocker.count,
                })}
              </span>
              {blocker.labels.length > 0 && (
                <span className="mt-0.5 block break-words [overflow-wrap:anywhere] font-mono text-muted-foreground">
                  {blocker.labels.join(", ")}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </StatusAlert>
  );
}

// Renders target path, branch, impact bullets, optional force guard, and blockers inside the dialog body.
function RemoveWorktreeConfirmDetails({
  target,
  removing,
  needsForce,
  onForceConfirmedChange,
  onDeleteMergedBranchChange,
}: {
  target: RemoveWorktreeConfirmState;
  removing: boolean;
  needsForce: boolean;
  onForceConfirmedChange: (checked: boolean) => void;
  onDeleteMergedBranchChange?: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  const deleteBranchCheckboxId = useId();
  const branch = target.worktree.branch;

  return (
    <div className="flex flex-col gap-3 py-1">
      <div className="flex flex-col gap-1.5 rounded-xl bg-surface-recessed px-3.5 py-2.5">
        {branch && (
          <div className="flex min-w-0 items-center gap-1.5 font-mono text-xs text-muted-foreground">
            <GitBranch className="size-3.5 shrink-0" />
            <span className="truncate">{branch}</span>
          </div>
        )}
        <p
          title={target.worktree.path}
          className="truncate font-mono text-xs text-subtle-foreground"
        >
          {truncatePathMiddle(target.worktree.path, 60)}
        </p>
      </div>

      <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted-foreground">
        <li>{t("worktreeManage.confirm.impactDirectory")}</li>
        <li className="font-medium text-foreground">
          {branch && target.deleteMergedBranch
            ? t("worktreeManage.confirm.impactBranchDeleteIfMergedNamed", {
                branch,
              })
            : branch
              ? t("worktreeManage.confirm.impactBranchPreservedNamed", {
                  branch,
                })
              : t("worktreeManage.confirm.impactBranchPreservedGeneric")}
        </li>
        <li>{t("worktreeManage.confirm.impactThreadsReadOnly")}</li>
        {(target.worktree.terminalCount ?? 0) > 0 && (
          <li data-testid="remove-worktree-auto-close-terminals">
            {t("worktreeManage.confirm.impactCloseTerminals", {
              count: target.worktree.terminalCount,
            })}
          </li>
        )}
      </ul>

      {branch && onDeleteMergedBranchChange && (
        <div className="flex items-start gap-2.5 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-foreground">
          <AppCheckbox
            id={deleteBranchCheckboxId}
            data-testid="remove-worktree-delete-merged-branch-checkbox"
            checked={target.deleteMergedBranch}
            disabled={removing}
            onCheckedChange={(next) =>
              onDeleteMergedBranchChange(Boolean(next))
            }
            className="mt-0.5"
          />
          <label
            htmlFor={deleteBranchCheckboxId}
            className="cursor-pointer text-sm text-foreground"
          >
            {t("worktreeManage.confirm.deleteMergedBranchLabel", { branch })}
          </label>
        </div>
      )}

      {needsForce && (
        <ForceConfirmationSection
          target={target}
          removing={removing}
          onForceConfirmedChange={onForceConfirmedChange}
        />
      )}

      <RemovalBlockersAlert target={target} />
    </div>
  );
}

// Renders Cancel and Confirm/Force-Remove buttons for the safe worktree removal footer.
function RemoveWorktreeConfirmFooter({
  removing,
  needsForce,
  confirmDisabled,
  onCancel,
  onConfirm,
}: {
  removing: boolean;
  needsForce: boolean;
  confirmDisabled: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <Button
        type="button"
        variant="outline"
        data-testid="remove-worktree-cancel-action"
        disabled={removing}
        onClick={onCancel}
      >
        {t("worktreeManage.confirm.cancel")}
      </Button>
      <Button
        type="button"
        variant="destructive"
        data-testid="remove-worktree-confirm-action"
        disabled={confirmDisabled}
        onClick={onConfirm}
      >
        {removing ? (
          <>
            <AppSpinner className="size-3.5" />
            <span>{t("worktreeManage.confirm.removing")}</span>
          </>
        ) : (
          <span>
            {needsForce
              ? t("worktreeManage.confirm.forceAction")
              : t("worktreeManage.confirm.action")}
          </span>
        )}
      </Button>
    </>
  );
}

// Pure dialog body shared between RemoveWorktreeConfirmDialog and static-markup tests.
export function RemoveWorktreeConfirmDialogBody({
  target,
  removing,
  onForceConfirmedChange,
  onDeleteMergedBranchChange,
  onCancel,
  onConfirm,
}: RemoveWorktreeConfirmDialogBodyProps) {
  const { t } = useTranslation();
  const needsForce = requiresWorktreeForceConfirmation({
    health: target.worktree.health,
    dirty: target.dirty,
    locked: target.locked,
    hasSubmodules: target.hasSubmodules,
    probePending: target.probePending,
    serverRequiresForce: target.serverRequiresForce,
  });
  const confirmDisabled = removing || (needsForce && !target.forceConfirmed);
  const name = formatManagedWorktreeLabel(target.worktree);

  return (
    <ConfirmDialogBody
      tone="destructive"
      busy={removing}
      icon={<Trash2 />}
      title={t("worktreeManage.confirm.title", { name })}
      description={t("worktreeManage.confirm.description")}
      footer={
        <RemoveWorktreeConfirmFooter
          removing={removing}
          needsForce={needsForce}
          confirmDisabled={confirmDisabled}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      }
    >
      <RemoveWorktreeConfirmDetails
        target={target}
        removing={removing}
        needsForce={needsForce}
        onForceConfirmedChange={onForceConfirmedChange}
        onDeleteMergedBranchChange={onDeleteMergedBranchChange}
      />
    </ConfirmDialogBody>
  );
}

// Inline removal confirmation step rendered inside ManagedWorktreesDialog's single AppDialogContent surface.
export function RemoveWorktreeInlineConfirm({
  target,
  removing,
  onForceConfirmedChange,
  onDeleteMergedBranchChange,
  onCancel,
  onConfirm,
}: RemoveWorktreeConfirmDialogBodyProps) {
  const { t } = useTranslation();
  const needsForce = requiresWorktreeForceConfirmation({
    health: target.worktree.health,
    dirty: target.dirty,
    locked: target.locked,
    hasSubmodules: target.hasSubmodules,
    probePending: target.probePending,
    serverRequiresForce: target.serverRequiresForce,
  });
  const confirmDisabled = removing || (needsForce && !target.forceConfirmed);
  const name = formatManagedWorktreeLabel(target.worktree);

  return (
    <div
      data-testid="remove-worktree-inline-confirm"
      className="flex min-h-0 flex-1 flex-col"
    >
      <AppDialogHeader flush>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="remove-worktree-back-action"
            disabled={removing}
            aria-label={t("worktreeManage.confirm.backToList")}
            onClick={onCancel}
            className="shrink-0 text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft />
          </Button>
          <span
            aria-hidden="true"
            className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-destructive-surface text-destructive-surface-foreground [&_svg]:size-4"
          >
            <Trash2 />
          </span>
          <AppDialogTitle className="min-w-0 truncate text-xl font-semibold">
            {t("worktreeManage.confirm.title", { name })}
          </AppDialogTitle>
        </div>
        <AppDialogDescription className="break-words">
          {t("worktreeManage.confirm.description")}
        </AppDialogDescription>
      </AppDialogHeader>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-4">
        <RemoveWorktreeConfirmDetails
          target={target}
          removing={removing}
          needsForce={needsForce}
          onForceConfirmedChange={onForceConfirmedChange}
          onDeleteMergedBranchChange={onDeleteMergedBranchChange}
        />
      </div>

      <AppDialogFooter flush={false}>
        <RemoveWorktreeConfirmFooter
          removing={removing}
          needsForce={needsForce}
          confirmDisabled={confirmDisabled}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      </AppDialogFooter>
    </div>
  );
}
