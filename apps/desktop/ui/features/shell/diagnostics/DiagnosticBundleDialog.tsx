/**
 * Direct offline Diagnostic Bundle export modal dialog.
 * Discloses the strict whitelist included files, hard-excluded local stores, and 10 MiB chronological
 * trimming policy, then delegates streaming `.zip` export and OS file-manager reveal to the host.
 */
import { DIAGNOSTIC_BUNDLE_MAX_BYTES } from "@pamu/contracts";
import {
  AlertCircle,
  AlertTriangle,
  Bug,
  CheckCircle2,
  Download,
  FileArchive,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Dialog } from "@/components/ui/dialog";
import { formatStorageBytes } from "@/features/settings/storage";
import { truncatePathMiddle } from "@/lib/executionRoot";
import { openBugReport, useDialogStore } from "@/state";
import {
  createDiagnosticBundleController,
  createInitialDiagnosticBundleState,
  type DiagnosticBundleDialogState,
} from "./diagnosticBundleModel";

// Renders export-saved confirmation with path, size, optional truncation notice, and GitHub bug-report CTA.
function DiagnosticBundleSavedCard({
  result,
  onReportIssue,
}: {
  result: Extract<
    DiagnosticBundleDialogState["exportPhase"],
    { kind: "saved" }
  >["result"];
  onReportIssue?: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-col gap-2.5">
      <StatusAlert
        tone="success"
        role="status"
        data-testid="diagnostic-bundle-export-saved"
        icon={<CheckCircle2 />}
        title={t("diagnostics.exportSavedTitle")}
        action={
          onReportIssue ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="diagnostic-bundle-report-issue-button"
              onClick={onReportIssue}
            >
              <Bug data-icon="inline-start" />
              {t("diagnostics.reportIssueOnGitHub")}
            </Button>
          ) : undefined
        }
        className="rounded-xl px-3.5 py-2.5"
      >
        <span
          title={result.filePath ?? undefined}
          className="break-words font-mono text-xs"
        >
          {result.filePath
            ? t("diagnostics.exportSavedDetail", {
                path: truncatePathMiddle(result.filePath, 52),
                size: formatStorageBytes(result.bytesWritten),
              })
            : t("diagnostics.exportSavedGeneric", {
                size: formatStorageBytes(result.bytesWritten),
              })}
        </span>
        <span className="pt-0.5 text-sm">
          {t("diagnostics.exportSavedAttachHint")}
        </span>
      </StatusAlert>

      {result.truncated && (
        <StatusAlert
          tone="warning"
          role="status"
          data-testid="diagnostic-bundle-truncated-notice"
          icon={<AlertTriangle />}
          title={t("diagnostics.truncatedTitle")}
          description={t("diagnostics.truncatedDescription", {
            omitted: result.omittedEvents,
            limit: formatStorageBytes(DIAGNOSTIC_BUNDLE_MAX_BYTES),
          })}
          className="rounded-xl px-3.5 py-2.5"
        />
      )}
    </div>
  );
}

// Renders saved, cancelled, or error status feedback after invoking direct offline `.zip` export.
function DiagnosticBundleExportFeedback({
  exportPhase,
  onReportIssue,
}: {
  exportPhase: DiagnosticBundleDialogState["exportPhase"];
  onReportIssue?: () => void;
}) {
  const { t } = useTranslation();

  if (exportPhase.kind === "saved") {
    return (
      <DiagnosticBundleSavedCard
        result={exportPhase.result}
        onReportIssue={onReportIssue}
      />
    );
  }
  if (exportPhase.kind === "cancelled") {
    return (
      <StatusAlert
        tone="neutral"
        role="status"
        data-testid="diagnostic-bundle-export-cancelled"
        description={t("diagnostics.exportCancelledNotice")}
        className="rounded-xl px-3.5 py-2 text-muted-foreground"
      />
    );
  }
  if (exportPhase.kind === "error") {
    return (
      <StatusAlert
        tone="destructive"
        role="alert"
        data-testid="diagnostic-bundle-export-error"
        icon={<AlertCircle />}
        title={t("diagnostics.exportFailedTitle")}
        description={
          exportPhase.message || t("diagnostics.exportFailedFallback")
        }
        className="rounded-xl px-3.5 py-2.5"
      />
    );
  }
  return null;
}

// Pure presentational body disclosing included/excluded inventories and export feedback for direct SSR tests.
export function DiagnosticBundleDialogBody({
  state,
  onReportIssue,
}: {
  state: DiagnosticBundleDialogState;
  onReportIssue?: () => void;
}) {
  const { t } = useTranslation();

  return (
    <AppDialogBody className="flex flex-col gap-3.5 pr-0.5">
      <section
        aria-label={t("diagnostics.privacyTitle")}
        className="flex flex-col gap-2.5 rounded-xl border border-border-subtle bg-surface p-4"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-foreground">
            <ShieldCheck className="size-4 shrink-0 text-success-surface-foreground" />
            <h2 className="text-sm font-semibold">
              {t("diagnostics.privacyTitle")}
            </h2>
          </div>
          <StatusBadge tone="neutral" shape="pill" className="font-normal">
            {t("diagnostics.offlineOnlyBadge")}
          </StatusBadge>
        </div>

        <ul className="flex flex-col gap-1 text-sm text-muted-foreground">
          <li>{t("diagnostics.guaranteeSecrets")}</li>
          <li>{t("diagnostics.guaranteePaths")}</li>
          <li>
            {t("diagnostics.guaranteeSizeLimit", {
              limit: formatStorageBytes(DIAGNOSTIC_BUNDLE_MAX_BYTES),
            })}
          </li>
        </ul>
      </section>

      <section className="flex flex-col overflow-hidden rounded-xl border border-border-subtle bg-surface">
        <div className="border-b border-border-subtle px-4 py-2.5">
          <span className="text-sm font-medium text-foreground">
            {t("diagnostics.includedListTitle")}
          </span>
        </div>
        <ul className="flex flex-wrap gap-1.5 px-4 py-3">
          {[
            t("diagnostics.includedManifest"),
            t("diagnostics.includedEnvironment"),
            t("diagnostics.includedRedactedSettings"),
            t("diagnostics.includedRedactedProviders"),
            t("diagnostics.includedRedactedMcp"),
            t("diagnostics.includedLogs"),
          ].map((item) => (
            <li key={item}>
              <StatusBadge tone="neutral" className="text-xs text-foreground">
                {item}
              </StatusBadge>
            </li>
          ))}
        </ul>
        <div className="border-t border-border-subtle px-4 py-2.5 text-xs text-muted-foreground">
          {t("diagnostics.guaranteeExcludedStores", {
            stores: [
              t("diagnostics.excludedCredentials"),
              t("diagnostics.excludedChatHistoryDb"),
              t("diagnostics.excludedWorkspaceSource"),
              t("diagnostics.excludedTerminalOutput"),
            ].join(", "),
          })}
        </div>
      </section>

      <DiagnosticBundleExportFeedback
        exportPhase={state.exportPhase}
        onReportIssue={onReportIssue}
      />
    </AppDialogBody>
  );
}

// Top-level dialog connected to `useDialogStore.diagnosticBundleOpen` and direct streaming export IPC.
export function DiagnosticBundleDialog() {
  const { t } = useTranslation();
  const open = useDialogStore((state) => state.diagnosticBundleOpen);
  const setDiagnosticBundleOpen = useDialogStore(
    (state) => state.setDiagnosticBundleOpen,
  );
  const [dialogState, setDialogState] = useState<DiagnosticBundleDialogState>(
    createInitialDiagnosticBundleState,
  );

  const controller = useMemo(
    () => createDiagnosticBundleController(setDialogState),
    [],
  );

  useEffect(() => {
    if (!open) {
      controller.reset();
    }
  }, [open, controller]);

  const exporting = dialogState.exportPhase.kind === "exporting";

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen || !exporting) {
          setDiagnosticBundleOpen(nextOpen);
        }
      }}
    >
      <AppDialogContent
        showCloseButton={!exporting}
        className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-lg"
      >
        <AppDialogHeader className="shrink-0">
          <div className="flex items-center gap-2">
            <FileArchive className="size-5 shrink-0 text-foreground" />
            <AppDialogTitle>{t("diagnostics.dialogTitle")}</AppDialogTitle>
          </div>
          <AppDialogDescription>
            {t("diagnostics.dialogDescription")}
          </AppDialogDescription>
        </AppDialogHeader>

        <DiagnosticBundleDialogBody
          state={dialogState}
          onReportIssue={() => openBugReport()}
        />

        <AppDialogFooter className="shrink-0 gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={exporting}
            onClick={() => setDiagnosticBundleOpen(false)}
          >
            {t("diagnostics.close")}
          </Button>
          <Button
            type="button"
            disabled={exporting}
            onClick={() => void controller.confirmExport()}
          >
            {exporting ? (
              <AppSpinner data-icon="inline-start" />
            ) : (
              <Download data-icon="inline-start" />
            )}
            {exporting
              ? t("diagnostics.savingAction")
              : t("diagnostics.saveBundleAction")}
          </Button>
        </AppDialogFooter>
      </AppDialogContent>
    </Dialog>
  );
}
