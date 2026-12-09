/**
 * Cross-platform Reset & Pre-Uninstall Pamu local data cleanup wizard dialog.
 * Prompts the user to export a `.sqlite3` snapshot first, defaults `deleteSettingsAndSecrets`
 * to `false`, declares ownership red lines (never touches Managed Worktrees, workspaces, or
 * external CLI credentials), and requires a secondary destructive confirmation before executing.
 */
import type {
  PreUninstallCleanupRequest,
  RuntimeExitSummary,
} from "@pamu/contracts";
import { Download, ShieldCheck, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  exportDatabaseSnapshot,
  getPendingExitSummary,
  runPreUninstallCleanup,
} from "@/agent/shell";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { extractErrorMessage } from "@/i18n";
import {
  countPendingExitBarrierItems,
  formatStorageBytes,
} from "./storageUtils";

export interface PreUninstallCleanupDialogProps {
  open: boolean;
  managedWorktreesPath?: string | null;
  onOpenChange: (open: boolean) => void;
}

/** Default safe pre-uninstall cleanup selection (settings & secrets explicitly off). */
export const DEFAULT_PRE_UNINSTALL_REQUEST: PreUninstallCleanupRequest = {
  deleteDatabaseAndBackups: true,
  deleteCacheAndLogs: true,
  deleteSettingsAndSecrets: false,
  exitAfterCleanup: true,
};

// Renders one checkbox row inside the pre-uninstall cleanup wizard.
function CleanupOptionRow({
  id,
  testId,
  checked,
  disabled,
  label,
  hint,
  onCheckedChange,
}: {
  id: string;
  testId: string;
  checked: boolean;
  disabled: boolean;
  label: string;
  hint?: string;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label
      htmlFor={id}
      className="flex cursor-pointer items-start gap-3 rounded-lg border border-border-subtle bg-background p-3"
    >
      <Checkbox
        id={id}
        data-testid={testId}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(value) => onCheckedChange(value === true)}
        className="mt-0.5"
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-ui-control font-medium text-foreground">
          {label}
        </span>
        {hint && (
          <span className="text-ui-xs text-muted-foreground">{hint}</span>
        )}
      </span>
    </label>
  );
}

// Body content for the pre-uninstall cleanup wizard (exported standalone for deterministic SSR tests).
export function PreUninstallCleanupBody({
  request,
  managedWorktreesPath,
  busy,
  exporting,
  notice,
  errorText,
  onChange,
  onExportFirst,
  onCancel,
  onProceed,
}: {
  request: PreUninstallCleanupRequest;
  managedWorktreesPath?: string | null;
  busy: boolean;
  exporting: boolean;
  notice: string | null;
  errorText: string | null;
  onChange: (next: PreUninstallCleanupRequest) => void;
  onExportFirst: () => void;
  onCancel: () => void;
  onProceed: () => void;
}) {
  const { t } = useTranslation();
  const hasSelection =
    request.deleteDatabaseAndBackups ||
    request.deleteCacheAndLogs ||
    request.deleteSettingsAndSecrets;

  return (
    <div
      data-testid="pre-uninstall-wizard-body"
      className="flex flex-col gap-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border-subtle bg-panel p-3.5">
        <p className="min-w-0 flex-1 text-ui-sm text-muted-foreground">
          {t("dataBackup.wizardExportFirstHint")}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy || exporting}
          data-testid="wizard-export-snapshot-first"
          onClick={onExportFirst}
        >
          <Download data-icon="inline-start" />
          {exporting
            ? t("dataBackup.exportingSnapshot")
            : t("dataBackup.exportSnapshotAction")}
        </Button>
      </div>

      <div className="flex flex-col gap-2">
        <CleanupOptionRow
          id="cleanup-opt-db"
          testId="wizard-opt-database"
          checked={request.deleteDatabaseAndBackups}
          disabled={busy}
          label={t("dataBackup.wizardOptionDb")}
          hint={t("dataBackup.wizardOptionDbHint")}
          onCheckedChange={(checked) =>
            onChange({ ...request, deleteDatabaseAndBackups: checked })
          }
        />
        <CleanupOptionRow
          id="cleanup-opt-cache"
          testId="wizard-opt-cache-logs"
          checked={request.deleteCacheAndLogs}
          disabled={busy}
          label={t("dataBackup.wizardOptionCacheLogs")}
          hint={t("dataBackup.wizardOptionCacheLogsHint")}
          onCheckedChange={(checked) =>
            onChange({ ...request, deleteCacheAndLogs: checked })
          }
        />
        <CleanupOptionRow
          id="cleanup-opt-settings"
          testId="wizard-opt-settings-secrets"
          checked={request.deleteSettingsAndSecrets}
          disabled={busy}
          label={t("dataBackup.wizardOptionSettings")}
          hint={t("dataBackup.wizardOptionSettingsHint")}
          onCheckedChange={(checked) =>
            onChange({ ...request, deleteSettingsAndSecrets: checked })
          }
        />
        <CleanupOptionRow
          id="cleanup-opt-exit"
          testId="wizard-opt-exit-after"
          checked={request.exitAfterCleanup}
          disabled={busy}
          label={t("dataBackup.wizardExitAfter")}
          onCheckedChange={(checked) =>
            onChange({ ...request, exitAfterCleanup: checked })
          }
        />
      </div>

      <StatusAlert
        tone="info"
        icon={<ShieldCheck />}
        title={t("dataBackup.wizardRedLineTitle")}
        description={
          <span className="flex flex-col gap-1">
            <span>{t("dataBackup.wizardRedLineBody")}</span>
            {managedWorktreesPath && (
              <span
                data-testid="wizard-worktrees-path"
                className="font-mono text-ui-xs break-all"
              >
                {t("dataBackup.wizardWorktreesPathLabel", {
                  path: managedWorktreesPath,
                })}
              </span>
            )}
          </span>
        }
        className="rounded-xl px-4 py-3"
      />

      {notice && (
        <StatusAlert
          tone="success"
          role="status"
          title={notice}
          className="rounded-xl px-4 py-2.5"
        />
      )}
      {errorText && (
        <StatusAlert
          tone="destructive"
          role="alert"
          title={errorText}
          className="rounded-xl px-4 py-2.5"
        />
      )}
      {!hasSelection && (
        <p className="text-ui-xs text-muted-foreground">
          {t("dataBackup.wizardNoSelectionHint")}
        </p>
      )}

      <DialogFooter className="flex justify-end gap-2 pt-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={onCancel}
        >
          {t("dataBackup.cancelAction")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          disabled={busy || !hasSelection}
          data-testid="wizard-proceed-confirm"
          onClick={onProceed}
        >
          <Trash2 data-icon="inline-start" />
          {t("dataBackup.wizardProceedAction")}
        </Button>
      </DialogFooter>
    </div>
  );
}

// Modal dialog orchestrating export-first guidance, bucket selection, and final destructive confirmation.
export function PreUninstallCleanupDialog({
  open,
  managedWorktreesPath,
  onOpenChange,
}: PreUninstallCleanupDialogProps) {
  const { t } = useTranslation();
  const [request, setRequest] = useState<PreUninstallCleanupRequest>(
    DEFAULT_PRE_UNINSTALL_REQUEST,
  );
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pendingExitSummary, setPendingExitSummary] =
    useState<RuntimeExitSummary | null>(null);
  const [exporting, setExporting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const handleOpenConfirm = async () => {
    setErrorText(null);
    try {
      const summary = await getPendingExitSummary();
      setPendingExitSummary(summary);
    } catch {
      setPendingExitSummary(null);
    }
    setConfirmOpen(true);
  };

  const pendingWorkCount = countPendingExitBarrierItems(pendingExitSummary);

  const handleExportFirst = async () => {
    setExporting(true);
    setErrorText(null);
    setNotice(null);
    try {
      const result = await exportDatabaseSnapshot();
      if (result.saved) {
        setNotice(
          t("dataBackup.snapshotExportedNotice", {
            size: formatStorageBytes(result.bytesWritten),
          }),
        );
      }
    } catch (error) {
      setErrorText(extractErrorMessage(error));
    } finally {
      setExporting(false);
    }
  };

  const handleExecuteCleanup = async () => {
    setBusy(true);
    setErrorText(null);
    try {
      await runPreUninstallCleanup(request);
      setConfirmOpen(false);
      setNotice(t("startupRecovery.restartingNotice"));
    } catch (error) {
      setConfirmOpen(false);
      setErrorText(extractErrorMessage(error));
      setBusy(false);
    }
  };

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) onOpenChange(next);
        }}
      >
        <AppDialogContent className="max-w-xl rounded-2xl p-6">
          <DialogHeader>
            <AppDialogTitle>{t("dataBackup.wizardTitle")}</AppDialogTitle>
            <AppDialogDescription>
              {t("dataBackup.wizardDescription")}
            </AppDialogDescription>
          </DialogHeader>
          <PreUninstallCleanupBody
            request={request}
            managedWorktreesPath={managedWorktreesPath}
            busy={busy}
            exporting={exporting}
            notice={notice}
            errorText={errorText}
            onChange={setRequest}
            onExportFirst={() => void handleExportFirst()}
            onCancel={() => onOpenChange(false)}
            onProceed={() => void handleOpenConfirm()}
          />
        </AppDialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(next) => {
          if (!next && !busy) setConfirmOpen(false);
        }}
        locked={busy}
        busy={busy}
        tone="destructive"
        title={t("dataBackup.wizardFinalConfirmTitle")}
        description={t("dataBackup.wizardFinalConfirmDescription")}
        footer={
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => setConfirmOpen(false)}
            >
              {t("dataBackup.cancelAction")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={busy}
              data-testid="wizard-final-confirm-button"
              onClick={() => void handleExecuteCleanup()}
            >
              {t("dataBackup.wizardFinalConfirmAction")}
            </Button>
          </div>
        }
      >
        {pendingWorkCount > 0 && (
          <StatusAlert
            tone="warning"
            role="alert"
            data-testid="wizard-pending-exit-warning"
            title={t("dataBackup.pendingWorkWarningTitle", {
              count: pendingWorkCount,
            })}
            description={t("dataBackup.pendingWorkWarningBody")}
            className="rounded-xl px-3.5 py-2.5"
          />
        )}
      </ConfirmDialog>
    </>
  );
}
