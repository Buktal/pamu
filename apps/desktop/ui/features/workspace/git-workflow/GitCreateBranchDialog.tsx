/**
 * Host-mounted dialog for creating a new local Git branch from current HEAD and switching to it.
 * Validates non-empty branch names and surfaces localized backend errors without losing user input.
 * Exports a pure `GitCreateBranchDialogBody` for direct static-markup tests alongside the modal wrapper.
 */
import { AlertCircle, GitBranch, Lock } from "lucide-react";
import type { FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  FormField,
  FormFieldDescription,
  FormFieldLabel,
} from "@/components/FormField";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogTitle,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useWriteLeaseBusy } from "@/features/workspace/git/writeLeaseStore";
import type { TranslationKey } from "@/i18n";
import { gitWorkflowStore, useGitWorkflowStore } from "./gitWorkflowStore";

export interface GitCreateBranchDialogBodyProps {
  branchName: string;
  writeLeaseBusy: boolean;
  mutationPending: boolean;
  errorKey: TranslationKey | null;
  errorDetail: string | null;
  onBranchNameChange: (name: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

// Pure dialog body shared between the portal modal and static-markup tests across locales.
export function GitCreateBranchDialogBody({
  branchName,
  writeLeaseBusy,
  mutationPending,
  errorKey,
  errorDetail,
  onBranchNameChange,
  onSubmit,
  onCancel,
}: GitCreateBranchDialogBodyProps) {
  const { t } = useTranslation();
  const canSubmit =
    !mutationPending && !writeLeaseBusy && branchName.trim().length > 0;
  const localizedError = errorKey
    ? t(errorKey, { branch: branchName.trim() })
    : errorDetail;

  // Handles form submission for creating and switching to the new local branch.
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit) return;
    onSubmit();
  };

  return (
    <>
      <DialogHeader className="gap-1.5 px-6 pt-5 pb-4">
        <AppDialogTitle className="flex items-center gap-2 text-lg font-medium">
          <GitBranch className="size-4 text-muted-foreground" />
          <span>{t("git.createBranchDialogTitle")}</span>
        </AppDialogTitle>
        <AppDialogDescription>
          {t("git.createBranchDialogDescription")}
        </AppDialogDescription>
      </DialogHeader>

      <form onSubmit={handleSubmit} className="flex flex-col">
        <div className="flex flex-col gap-4 px-6 pb-5">
          {writeLeaseBusy && (
            <StatusAlert
              tone="warning"
              icon={<Lock />}
              description={t("git.errorWriteLeaseBusy")}
              className="rounded-xl py-2.5"
            />
          )}

          <FormField>
            <FormFieldLabel
              htmlFor="git-create-branch-name"
              className="text-sm"
            >
              {t("git.createBranchNameLabel")}
            </FormFieldLabel>
            <Input
              id="git-create-branch-name"
              data-testid="git-create-branch-input"
              autoFocus
              value={branchName}
              disabled={mutationPending}
              placeholder={t("git.createBranchNamePlaceholder")}
              onChange={(event) => onBranchNameChange(event.target.value)}
              className="h-8 rounded-lg border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
            />
            <FormFieldDescription className="text-xs">
              {t("git.createBranchNameHelper")}
            </FormFieldDescription>
          </FormField>

          {localizedError && (
            <StatusAlert
              tone="destructive"
              data-testid="git-create-branch-error"
              icon={<AlertCircle />}
              description={localizedError}
              className="rounded-xl py-2.5"
            />
          )}
        </div>

        <AppDialogFooter className="mx-0 mb-0 px-6 py-3.5">
          <Button
            type="button"
            variant="outline"
            disabled={mutationPending}
            onClick={onCancel}
          >
            {t("deleteThreadDialog.cancel")}
          </Button>
          <Button
            type="submit"
            data-testid="git-create-branch-submit"
            disabled={!canSubmit}
          >
            {mutationPending && <AppSpinner />}
            <span>{t("git.createBranchConfirm")}</span>
          </Button>
        </AppDialogFooter>
      </form>
    </>
  );
}

// Renders the shared Create Branch dialog managed by `GitWorkflowHost`.
export function GitCreateBranchDialog() {
  const open = useGitWorkflowStore((state) => state.createBranchOpen);
  const branchName = useGitWorkflowStore((state) => state.createBranchName);
  const errorKey = useGitWorkflowStore((state) => state.createBranchErrorKey);
  const errorDetail = useGitWorkflowStore(
    (state) => state.createBranchErrorDetail,
  );
  const mutationPending = useGitWorkflowStore((state) => state.mutationPending);
  const writeLeaseBusy = useWriteLeaseBusy();

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !mutationPending) {
          gitWorkflowStore.getState().closeCreateBranchDialog();
        }
      }}
    >
      <AppDialogContent
        data-testid="git-create-branch-dialog"
        className="max-w-md gap-0 overflow-hidden p-0"
      >
        <GitCreateBranchDialogBody
          branchName={branchName}
          writeLeaseBusy={writeLeaseBusy}
          mutationPending={mutationPending}
          errorKey={errorKey}
          errorDetail={errorDetail}
          onBranchNameChange={(name) =>
            gitWorkflowStore.getState().setCreateBranchName(name)
          }
          onSubmit={() => void gitWorkflowStore.getState().submitCreateBranch()}
          onCancel={() => gitWorkflowStore.getState().closeCreateBranchDialog()}
        />
      </AppDialogContent>
    </Dialog>
  );
}
