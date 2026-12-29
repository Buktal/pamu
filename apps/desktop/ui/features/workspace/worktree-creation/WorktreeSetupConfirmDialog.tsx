/**
 * Lightweight Worktree Setup confirmation modal shown the first time a workspace without
 * `auto_run_worktree_setup` creates a managed worktree containing `.pamu/worktree-setup.json`.
 */
import { Terminal } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  CONFIRM_DEFAULT_FOCUS_ATTR,
  ConfirmDialog,
} from "@/components/ConfirmDialog";
import { AppCheckbox } from "@/components/FormField";
import { useWorktreeSetupConfirmStore } from "./worktreeSetupConfirmStore";

export interface WorktreeSetupConfirmDialogBodyProps {
  workspaceName: string;
  command: string;
  rememberAutoRun: boolean;
  onToggleRememberAutoRun: (next: boolean) => void;
}

// Pure dialog body showing the setup command block and inline auto-run checkbox.
export function WorktreeSetupConfirmDialogBody({
  workspaceName,
  command,
  rememberAutoRun,
  onToggleRememberAutoRun,
}: WorktreeSetupConfirmDialogBodyProps) {
  const { t } = useTranslation();
  const autoRunId = useId();

  return (
    <div className="flex flex-col gap-3">
      <div
        data-testid="worktree-setup-command"
        className="max-h-32 overflow-auto rounded-xl bg-surface-recessed px-3.5 py-2.5 font-mono text-sm break-words [overflow-wrap:anywhere] text-foreground select-all"
      >
        {command}
      </div>
      <div className="flex items-center gap-2 text-sm text-foreground">
        <AppCheckbox
          id={autoRunId}
          checked={rememberAutoRun}
          data-testid="worktree-setup-auto-run-checkbox"
          onCheckedChange={(checked) =>
            onToggleRememberAutoRun(checked === true)
          }
        />
        <label htmlFor={autoRunId} className="cursor-pointer select-none">
          {t("worktreeManage.confirm.setupHookAutoRunCheckbox", {
            workspace: workspaceName,
          })}
        </label>
      </div>
    </div>
  );
}

// Connected shell-level confirmation dialog backed by `useWorktreeSetupConfirmStore`.
export function WorktreeSetupConfirmDialog() {
  const { t } = useTranslation();
  const pending = useWorktreeSetupConfirmStore((state) => state.pending);
  const respond = useWorktreeSetupConfirmStore((state) => state.respond);
  const [rememberAutoRun, setRememberAutoRun] = useState(false);

  const handleSkip = () => {
    setRememberAutoRun(false);
    respond({ run: false, rememberAutoRun: false });
  };

  const handleRun = () => {
    const shouldRemember = rememberAutoRun;
    setRememberAutoRun(false);
    respond({ run: true, rememberAutoRun: shouldRemember });
  };

  return (
    <ConfirmDialog
      open={pending !== null}
      tone="neutral"
      icon={<Terminal />}
      closeLabel={t("worktreeManage.confirm.setupHookSkipAction")}
      title={t("worktreeManage.confirm.setupHookConfirmTitle")}
      description={
        pending
          ? t("worktreeManage.confirm.setupHookConfirmDescription", {
              workspace: pending.workspaceName,
            })
          : undefined
      }
      contentTestId="worktree-setup-confirm-dialog"
      onOpenChange={(open) => {
        if (!open) handleSkip();
      }}
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            data-testid="worktree-setup-skip"
            {...{ [CONFIRM_DEFAULT_FOCUS_ATTR]: "true" }}
            onClick={handleSkip}
          >
            {t("worktreeManage.confirm.setupHookSkipAction")}
          </Button>
          <Button
            type="button"
            variant="default"
            data-testid="worktree-setup-run"
            onClick={handleRun}
          >
            {t("worktreeManage.confirm.setupHookRunAction")}
          </Button>
        </>
      }
    >
      {pending && (
        <WorktreeSetupConfirmDialogBody
          workspaceName={pending.workspaceName}
          command={pending.command}
          rememberAutoRun={rememberAutoRun}
          onToggleRememberAutoRun={setRememberAutoRun}
        />
      )}
    </ConfirmDialog>
  );
}
