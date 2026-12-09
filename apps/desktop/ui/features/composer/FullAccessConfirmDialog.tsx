/**
 * High-risk confirmation dialog required before switching any session into `full_access` permission mode.
 * Focuses Cancel by default, blocks Enter-to-confirm, and requires an explicit risk checkbox acknowledgement.
 */

import { ShieldAlert } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { StatusAlert } from "@/components/StatusAlert";
import { Checkbox } from "@/components/ui/checkbox";
import { useModalScope } from "@/state";

export interface FullAccessConfirmDialogProps {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

// Renders the Full Access risk confirmation dialog with Cancel focused, Enter disabled, and explicit checkbox gate.
export function FullAccessConfirmDialog({
  open,
  onCancel,
  onConfirm,
}: FullAccessConfirmDialogProps) {
  const { t } = useTranslation();
  useModalScope("permission-full-access", open);
  const checkboxId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);

  // Reset risk acknowledgement whenever the confirmation modal closes or opens cleanly.
  useEffect(() => {
    if (!open) {
      setAcknowledged(false);
    }
  }, [open]);

  // Blocks Enter from directly confirming Full Access; only Cancel may activate via Enter.
  const handleBlockEnterKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter") return;
    if (document.activeElement === cancelButtonRef.current) return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel();
      }}
      initialFocus={cancelButtonRef}
      showCloseButton={false}
      tone="destructive"
      icon={<ShieldAlert />}
      contentTestId="full-access-confirm-dialog"
      contentClassName="sm:max-w-md"
      title={t("permission.fullAccessDialogTitle")}
      description={t("permission.fullAccessDialogDescription")}
      footer={
        <>
          <Button
            ref={cancelButtonRef}
            type="button"
            variant="outline"
            data-testid="full-access-cancel-button"
            onClick={onCancel}
          >
            {t("permission.fullAccessCancel")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={!acknowledged}
            data-testid="full-access-confirm-button"
            onKeyDown={handleBlockEnterKeyDown}
            onClick={() => {
              if (!acknowledged) return;
              onConfirm();
            }}
          >
            {t("permission.fullAccessConfirm")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <StatusAlert tone="destructive" className="rounded-xl px-3.5 py-3">
          <ul className="flex flex-col gap-1.5 text-ui-sm">
            <li>• {t("permission.fullAccessRiskWrites")}</li>
            <li>• {t("permission.fullAccessRiskCommands")}</li>
            <li>• {t("permission.fullAccessRiskScope")}</li>
          </ul>
        </StatusAlert>

        <label
          htmlFor={checkboxId}
          className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border-subtle bg-surface px-3 py-2.5 text-ui-sm text-foreground select-none hover:bg-surface-hover"
        >
          <Checkbox
            id={checkboxId}
            checked={acknowledged}
            onCheckedChange={(checked) => setAcknowledged(Boolean(checked))}
            onKeyDown={handleBlockEnterKeyDown}
            data-testid="full-access-risk-checkbox"
            className="mt-0.5 border-input-border bg-input text-destructive-foreground data-checked:border-destructive data-checked:bg-destructive"
          />
          <span className="leading-snug">
            {t("permission.fullAccessAckCheckbox")}
          </span>
        </label>
      </div>
    </ConfirmDialog>
  );
}
