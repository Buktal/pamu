/**
 * Destructive confirmation dialog guarding provider switches while native subagents are still
 * actively running on the current provider connection.
 */

import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";

export interface ActiveSubagentsSwitchDialogProps {
  open: boolean;
  activeSubagentCount: number;
  targetDisplayName: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

// Prompts the user before cancelling active subagents and committing a cross-provider switch.
export function ActiveSubagentsSwitchDialog({
  open,
  activeSubagentCount,
  targetDisplayName,
  busy = false,
  onCancel,
  onConfirm,
}: ActiveSubagentsSwitchDialogProps) {
  const { t } = useTranslation();

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel();
      }}
      tone="destructive"
      busy={busy}
      locked={busy}
      contentTestId="active-subagents-switch-dialog"
      title={t("providerSwitch.subagentConfirmTitle")}
      description={t("providerSwitch.subagentConfirmDescription", {
        count: activeSubagentCount,
        target: targetDisplayName,
      })}
      footer={
        <>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={onCancel}
          >
            {t("providerSwitch.subagentConfirmCancel")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            data-testid="active-subagents-switch-confirm"
            disabled={busy}
            onClick={onConfirm}
          >
            {t("providerSwitch.subagentConfirmAction")}
          </Button>
        </>
      }
    />
  );
}
