/**
 * Host-mounted dialog for creating a new local Git branch from current HEAD and switching to it.
 * Validates non-empty branch names and surfaces localized backend errors without losing user input.
 * Exports a pure `GitCreateBranchDialogBody` for direct static-markup tests alongside the modal wrapper.
 */
import { AlertCircle } from "lucide-react";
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
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { TranslationKey } from "@/i18n";
import { gitWorkflowStore, useGitWorkflowStore } from "./gitWorkflowStore";

export interface GitCreateBranchDialogBodyProps {
  branchName: string;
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
  mutationPending,
  errorKey,
  errorDetail,
  onBranchNameChange,
  onSubmit,
  onCancel,
}: GitCreateBranchDialogBodyProps) {
  const { t } = useTranslation();
  const canSubmit = !mutationPending && branchName.trim().length > 0;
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
      <AppDialogHeader flush>
        <AppDialogTitle className="text-xl font-semibold">
          {t("git.createBranchDialogTitle")}
        </AppDialogTitle>
        <AppDialogDescription>
          {t("git.createBranchDialogDescription")}
        </AppDialogDescription>
      </AppDialogHeader>

      <form onSubmit={handleSubmit} className="flex flex-col">
        <div className="flex flex-col gap-4 px-5 py-4">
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

        <AppDialogFooter className="mx-0 mb-0 bg-transparent px-5 py-3.5">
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
