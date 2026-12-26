/**
 * High-risk confirmation dialog required before switching any session into `full_access` permission mode.
 * Focuses Cancel by default, blocks Enter-to-confirm, and requires an explicit risk checkbox acknowledgement.
 */

import { FolderOpen, Layers, ShieldAlert, SquareTerminal } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { AppCheckbox } from "@/components/FormField";

export interface FullAccessConfirmDialogProps {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

const CAPABILITY_ROWS = [
  {
    key: "files",
    icon: FolderOpen,
    titleKey: "permission.fullAccessFilesTitle",
    descriptionKey: "permission.fullAccessRiskWrites",
  },
  {
    key: "commands",
    icon: SquareTerminal,
    titleKey: "permission.fullAccessCommandsTitle",
    descriptionKey: "permission.fullAccessRiskCommands",
  },
  {
    key: "scope",
    icon: Layers,
    titleKey: "permission.fullAccessScopeTitle",
    descriptionKey: "permission.fullAccessRiskScope",
  },
] as const;

export interface FullAccessConfirmDialogBodyProps {
  checkboxId: string;
  acknowledged: boolean;
  onAcknowledgedChange: (acknowledged: boolean) => void;
  onBlockEnterKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
}

// Renders the neutral capability list and inline acknowledgement checkbox for Full Access mode.
export function FullAccessConfirmDialogBody({
  checkboxId,
  acknowledged,
  onAcknowledgedChange,
  onBlockEnterKeyDown,
}: FullAccessConfirmDialogBodyProps) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-3">
      <ul className="divide-y divide-border/50 rounded-xl border border-border-subtle bg-surface px-3.5">
        {CAPABILITY_ROWS.map(
          ({ key, icon: Icon, titleKey, descriptionKey }) => (
            <li key={key} className="flex items-start gap-3 py-2.5">
              <Icon
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0 text-muted-foreground"
              />
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">
                  {t(titleKey)}
                </p>
                <p className="text-sm text-subtle-foreground">
                  {t(descriptionKey)}
                </p>
              </div>
            </li>
          ),
        )}
      </ul>

      <label
        htmlFor={checkboxId}
        className="flex cursor-pointer items-center gap-2.5 pt-0.5 text-sm text-foreground select-none"
      >
        <AppCheckbox
          id={checkboxId}
          checked={acknowledged}
          onCheckedChange={(checked) => onAcknowledgedChange(Boolean(checked))}
          onKeyDown={onBlockEnterKeyDown}
          data-testid="full-access-risk-checkbox"
          className="data-checked:border-destructive-solid data-checked:bg-destructive-solid"
        />
        <span>{t("permission.fullAccessAckCheckbox")}</span>
      </label>
    </div>
  );
}

// Renders the Full Access risk confirmation dialog with Cancel focused, Enter disabled, and explicit checkbox gate.
export function FullAccessConfirmDialog({
  open,
  onCancel,
  onConfirm,
}: FullAccessConfirmDialogProps) {
  const { t } = useTranslation();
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
      <FullAccessConfirmDialogBody
        checkboxId={checkboxId}
        acknowledged={acknowledged}
        onAcknowledgedChange={setAcknowledged}
        onBlockEnterKeyDown={handleBlockEnterKeyDown}
      />
    </ConfirmDialog>
  );
}
