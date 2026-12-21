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
import { exportDiagnosticBundle } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Dialog, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { formatStorageBytes } from "@/features/settings/storage";
import { openBugReport } from "@/features/shell/diagnostics/bugReportAction";
import { useDialogStore } from "@/state";
import {
  createDiagnosticBundleController,
  createInitialDiagnosticBundleState,
  type DiagnosticBundleDialogState,
} from "./diagnosticBundleModel";

/** Strict whitelist entries bundled into every exported diagnostic `.zip`. */
export const DIAGNOSTIC_INCLUDED_FILES: readonly string[] = [
  "manifest.json",
  "environment.json",
  "settings.redacted.json",
  "providers.redacted.json",
  "external_mcp.redacted.json",
  "logs/*.jsonl",
];

/** Sensitive local stores hard-excluded from every diagnostic `.zip` (mirrors Rust `DIAGNOSTIC_BUNDLE_EXCLUDED_STORES`). */
export const DIAGNOSTIC_EXCLUDED_STORES: readonly string[] = [
  "secrets.enc",
  "agent.sqlite3*",
  "workspace source code",
  "terminal scrollback",
];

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
        <span className="break-all font-mono text-xs">
          {result.filePath
            ? t("diagnostics.exportSavedDetail", {
                path: result.filePath,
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
    <div className="flex min-h-0 flex-col gap-3.5 overflow-y-auto pr-0.5">
      <section
        aria-label={t("diagnostics.privacyTitle")}
        className="flex flex-col gap-2.5 rounded-xl border border-border-subtle bg-panel p-4"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-foreground">
            <ShieldCheck className="size-4 shrink-0 text-success" />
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

      <section className="flex flex-col overflow-hidden rounded-xl border border-border-subtle bg-panel">
        <div className="border-b border-border-subtle px-4 py-2.5">
          <span className="text-sm font-medium text-foreground">
            {t("diagnostics.includedListTitle")}
          </span>
        </div>
        <ul className="flex flex-wrap gap-1.5 px-4 py-3">
          {DIAGNOSTIC_INCLUDED_FILES.map((file) => (
            <li key={file}>
              <StatusBadge
                tone="neutral"
                className="font-mono text-xs text-foreground"
              >
                {file}
              </StatusBadge>
            </li>
          ))}
        </ul>
        <div className="border-t border-border-subtle px-4 py-2.5 text-xs text-muted-foreground">
          {t("diagnostics.guaranteeExcludedStores", {
            stores: DIAGNOSTIC_EXCLUDED_STORES.join(", "),
          })}
        </div>
      </section>

      <DiagnosticBundleExportFeedback
        exportPhase={state.exportPhase}
        onReportIssue={onReportIssue}
      />
    </div>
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
    () =>
      createDiagnosticBundleController(
        { exportBundle: exportDiagnosticBundle },
        setDialogState,
      ),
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
        className="flex max-h-[85vh] flex-col sm:max-w-lg"
      >
        <DialogHeader className="shrink-0">
          <div className="flex items-center gap-2 pr-6">
            <FileArchive className="size-5 shrink-0 text-foreground" />
            <AppDialogTitle>{t("diagnostics.dialogTitle")}</AppDialogTitle>
          </div>
          <AppDialogDescription>
            {t("diagnostics.dialogDescription")}
          </AppDialogDescription>
        </DialogHeader>

        <DiagnosticBundleDialogBody
          state={dialogState}
          onReportIssue={() => openBugReport()}
        />

        <DialogFooter className="shrink-0 gap-2 pt-2">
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
              <Spinner data-icon="inline-start" />
            ) : (
              <Download data-icon="inline-start" />
            )}
            {exporting
              ? t("diagnostics.savingAction")
              : t("diagnostics.saveBundleAction")}
          </Button>
        </DialogFooter>
      </AppDialogContent>
    </Dialog>
  );
}
