/**
 * Host-mounted confirmation dialog for deleting a local Git branch.
 * Defaults to safe delete (`git branch -d`) and escalates to an explicit
 * force-delete (`git branch -D`) confirmation when the branch is unmerged.
 */
import { AlertCircle, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog, ConfirmDialogBody } from "@/components/ConfirmDialog";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import type { TranslationKey } from "@/i18n";
import { gitWorkflowStore, useGitWorkflowStore } from "./gitWorkflowStore";

export interface GitDeleteBranchDialogBodyProps {
  branchName: string;
  forceRequired: boolean;
  pending: boolean;
  errorKey: TranslationKey | null;
  errorDetail: string | null;
  onConfirm: (force: boolean) => void;
  onCancel: () => void;
}

// Renders Cancel and Delete/Force-delete footer actions shared by modal and body views.
function GitDeleteBranchFooter({
  forceRequired,
  pending,
  onCancel,
  onConfirm,
}: {
  forceRequired: boolean;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <Button
        type="button"
        variant="outline"
        disabled={pending}
        data-testid="git-delete-branch-cancel"
        onClick={onCancel}
      >
        {t("deleteThreadDialog.cancel")}
      </Button>
      <Button
        type="button"
        variant="destructive"
        disabled={pending}
        data-testid={
          forceRequired
            ? "git-delete-branch-force-confirm"
            : "git-delete-branch-confirm"
        }
        onClick={onConfirm}
      >
        {pending && <AppSpinner />}
        <span>
          {forceRequired
            ? t("git.deleteBranchForceConfirmAction")
            : t("git.deleteBranchConfirmAction")}
        </span>
      </Button>
    </>
  );
}

// Renders the inline branch-delete error alert when a delete attempt fails or requires force.
function GitDeleteBranchError({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <StatusAlert
      tone="destructive"
      data-testid="git-delete-branch-error"
      icon={<AlertCircle />}
      description={
        <span className="whitespace-pre-wrap wrap-break-word">{error}</span>
      }
      className="rounded-xl py-2.5"
    />
  );
}

// Pure confirmation body shared between the modal dialog and static-markup tests.
export function GitDeleteBranchDialogBody({
  branchName,
  forceRequired,
  pending,
  errorKey,
  errorDetail,
  onConfirm,
  onCancel,
}: GitDeleteBranchDialogBodyProps) {
  const { t } = useTranslation();
  const localizedError = errorKey
    ? t(errorKey, { branch: branchName })
    : errorDetail;

  return (
    <ConfirmDialogBody
      tone="destructive"
      busy={pending}
      icon={<Trash2 />}
      title={t("git.deleteBranchDialogTitle")}
      description={
        forceRequired
          ? t("git.deleteBranchForceDescription", { branch: branchName })
          : t("git.deleteBranchDialogDescription", { branch: branchName })
      }
      footer={
        <GitDeleteBranchFooter
          forceRequired={forceRequired}
          pending={pending}
          onCancel={onCancel}
          onConfirm={() => onConfirm(forceRequired)}
        />
      }
    >
      <GitDeleteBranchError error={localizedError} />
    </ConfirmDialogBody>
  );
}

// Renders the shared local branch delete confirmation dialog mounted by `ExecutionRootDeliveryHost`.
export function GitDeleteBranchDialog() {
  const { t } = useTranslation();
  const branchName = useGitWorkflowStore((state) => state.deleteBranchTarget);
  const forceRequired = useGitWorkflowStore(
    (state) => state.deleteBranchForceRequired,
  );
  const errorKey = useGitWorkflowStore((state) => state.deleteBranchErrorKey);
  const errorDetail = useGitWorkflowStore(
    (state) => state.deleteBranchErrorDetail,
  );
  const pending = useGitWorkflowStore((state) => state.mutationPending);
  const open = branchName !== null;
  const resolvedBranch = branchName ?? "";
  const localizedError = errorKey
    ? t(errorKey, { branch: resolvedBranch })
    : errorDetail;

  return (
    <ConfirmDialog
      open={open}
      locked={pending}
      tone="destructive"
      busy={pending}
      icon={<Trash2 />}
      contentTestId="git-delete-branch-dialog"
      title={t("git.deleteBranchDialogTitle")}
      description={
        forceRequired
          ? t("git.deleteBranchForceDescription", { branch: resolvedBranch })
          : t("git.deleteBranchDialogDescription", { branch: resolvedBranch })
      }
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !pending) {
          gitWorkflowStore.getState().closeDeleteBranchDialog();
        }
      }}
      footer={
        <GitDeleteBranchFooter
          forceRequired={forceRequired}
          pending={pending}
          onCancel={() => gitWorkflowStore.getState().closeDeleteBranchDialog()}
          onConfirm={() =>
            void gitWorkflowStore.getState().submitDeleteBranch(forceRequired)
          }
        />
      }
    >
      <GitDeleteBranchError error={localizedError} />
    </ConfirmDialog>
  );
}
