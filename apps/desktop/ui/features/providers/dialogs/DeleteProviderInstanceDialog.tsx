/**
 * Confirmation modal shown before deleting a custom Provider Instance.
 * Clearly communicates that stored secrets are removed while bound conversation history remains readable.
 */

import type { ProviderInstanceConfig } from "@pamu/contracts";
import { AlertTriangle } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog, ConfirmDialogBody } from "@/components/ConfirmDialog";
import { StatusAlert } from "@/components/StatusAlert";
import { Spinner } from "@/components/ui/spinner";
import { useModalScope } from "@/state";

export interface DeleteProviderInstanceDialogProps {
  instance: ProviderInstanceConfig | null;
  onClose: () => void;
  onConfirm: (instanceId: string) => Promise<boolean>;
}

// Renders the Cancel and destructive Delete action buttons for provider instance removal.
function DeleteProviderInstanceFooter({
  deleting,
  onClose,
  onConfirm,
}: {
  deleting: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={deleting}
        onClick={onClose}
      >
        {t("deleteThreadDialog.cancel")}
      </Button>
      <Button
        type="button"
        variant="destructive"
        size="sm"
        data-testid="delete-instance-confirm-button"
        disabled={deleting}
        onClick={onConfirm}
      >
        {deleting && <Spinner data-icon="inline-start" />}
        {t("provider.deleteInstanceConfirm")}
      </Button>
    </>
  );
}

// Pure confirmation body for deleting one custom Provider Instance (exported for deterministic SSR testing).
export function DeleteProviderInstanceDialogBody({
  instance,
  deleting,
  onClose,
  onConfirm,
}: {
  instance: ProviderInstanceConfig;
  deleting: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div data-testid="delete-provider-instance-body">
      <ConfirmDialogBody
        tone="destructive"
        icon={<AlertTriangle />}
        title={t("provider.deleteInstanceTitle")}
        description={t("provider.deleteInstanceDescription", {
          name: instance.displayName,
        })}
        footer={
          <DeleteProviderInstanceFooter
            deleting={deleting}
            onClose={onClose}
            onConfirm={onConfirm}
          />
        }
      >
        <StatusAlert
          tone="neutral"
          density="compact"
          description={t("provider.deleteInstanceHistoryPreserved")}
        />
      </ConfirmDialogBody>
    </div>
  );
}

// Renders a calm destructive confirmation dialog for removing one custom Provider Instance.
export function DeleteProviderInstanceDialog({
  instance,
  onClose,
  onConfirm,
}: DeleteProviderInstanceDialogProps) {
  const { t } = useTranslation();
  useModalScope("delete-provider-instance", instance !== null);
  const [deleting, setDeleting] = useState(false);

  // Executes confirmed deletion and closes the dialog once complete.
  const handleConfirm = async () => {
    if (!instance || deleting) return;
    setDeleting(true);
    try {
      const ok = await onConfirm(instance.id);
      if (ok) onClose();
    } finally {
      setDeleting(false);
    }
  };

  return (
    <ConfirmDialog
      open={instance !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      locked={deleting}
      tone="destructive"
      icon={<AlertTriangle />}
      contentTestId="delete-provider-instance-dialog"
      contentClassName="sm:max-w-md"
      title={t("provider.deleteInstanceTitle")}
      description={
        instance
          ? t("provider.deleteInstanceDescription", {
              name: instance.displayName,
            })
          : undefined
      }
      footer={
        instance ? (
          <DeleteProviderInstanceFooter
            deleting={deleting}
            onClose={onClose}
            onConfirm={() => void handleConfirm()}
          />
        ) : null
      }
    >
      {instance && (
        <div data-testid="delete-provider-instance-body">
          <StatusAlert
            tone="neutral"
            density="compact"
            description={t("provider.deleteInstanceHistoryPreserved")}
          />
        </div>
      )}
    </ConfirmDialog>
  );
}
