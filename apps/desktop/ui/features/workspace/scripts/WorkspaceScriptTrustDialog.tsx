/**
 * Confirmation modal prompting the user before executing a repository-defined workspace script
 * or worktree archive command for the first time in an untrusted workspace.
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
import { useWorkspaceScriptsStore } from "./workspaceScriptsStore";

export interface WorkspaceScriptTrustDialogBodyProps {
  command: string;
  rememberTrust: boolean;
  onToggleRememberTrust: (next: boolean) => void;
}

// Pure dialog body rendering the repository command preview and trust-workspace checkbox.
export function WorkspaceScriptTrustDialogBody({
  command,
  rememberTrust,
  onToggleRememberTrust,
}: WorkspaceScriptTrustDialogBodyProps) {
  const { t } = useTranslation();
  const checkboxId = useId();

  return (
    <div className="flex flex-col gap-3">
      <div
        data-testid="workspace-script-trust-command"
        className="max-h-32 overflow-auto rounded-xl bg-surface-recessed px-3.5 py-2.5 font-mono text-sm break-words [overflow-wrap:anywhere] text-foreground select-all"
      >
        {command}
      </div>
      <div className="flex items-center gap-2 text-sm text-foreground">
        <AppCheckbox
          id={checkboxId}
          checked={rememberTrust}
          data-testid="workspace-script-trust-checkbox"
          onCheckedChange={(checked) => onToggleRememberTrust(checked === true)}
        />
        <label htmlFor={checkboxId} className="cursor-pointer select-none">
          {t("workspaceScripts.trustCheckbox")}
        </label>
      </div>
    </div>
  );
}

// Connected shell-level confirmation dialog backed by `useWorkspaceScriptsStore.pendingTrust`.
export function WorkspaceScriptTrustDialog() {
  const { t } = useTranslation();
  const pending = useWorkspaceScriptsStore((state) => state.pendingTrust);
  const respond = useWorkspaceScriptsStore(
    (state) => state.respondRepoScriptTrust,
  );
  const [rememberTrust, setRememberTrust] = useState(false);

  const handleCancel = () => {
    setRememberTrust(false);
    respond({ run: false, rememberTrust: false });
  };

  const handleConfirm = () => {
    const shouldTrust = rememberTrust;
    setRememberTrust(false);
    respond({ run: true, rememberTrust: shouldTrust });
  };

  return (
    <ConfirmDialog
      open={pending !== null}
      tone="neutral"
      icon={<Terminal />}
      closeLabel={t("workspaceScripts.trustCancelAction")}
      title={t("workspaceScripts.trustTitle")}
      description={
        pending
          ? t("workspaceScripts.trustDescription", {
              workspace: pending.workspaceName,
              script: pending.scriptName,
            })
          : undefined
      }
      contentTestId="workspace-script-trust-dialog"
      onOpenChange={(open) => {
        if (!open) handleCancel();
      }}
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            data-testid="workspace-script-trust-cancel"
            {...{ [CONFIRM_DEFAULT_FOCUS_ATTR]: "true" }}
            onClick={handleCancel}
          >
            {t("workspaceScripts.trustCancelAction")}
          </Button>
          <Button
            type="button"
            variant="default"
            data-testid="workspace-script-trust-run"
            onClick={handleConfirm}
          >
            {t("workspaceScripts.trustRunAction")}
          </Button>
        </>
      }
    >
      {pending && (
        <WorkspaceScriptTrustDialogBody
          command={pending.command}
          rememberTrust={rememberTrust}
          onToggleRememberTrust={setRememberTrust}
        />
      )}
    </ConfirmDialog>
  );
}
