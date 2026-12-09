/**
 * Pre-export Diagnostic Bundle preview and confirmation modal dialog.
 * Displays offline privacy guarantees, excluded stores, manifest file sizes, 10 MiB truncation notices,
 * and tabbed redacted excerpts before delegating atomic `.zip` export to the desktop host.
 */

import {
  DIAGNOSTIC_BUNDLE_MAX_BYTES,
  type DiagnosticBundlePreview,
} from "@pamu/contracts";
import {
  AlertCircle,
  AlertTriangle,
  Bug,
  CheckCircle2,
  Download,
  FileArchive,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { exportDiagnosticBundle, previewDiagnosticBundle } from "@/agent/shell";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Dialog, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { openBugReport } from "@/features/shell/diagnostics/bugReportAction";
import { formatStorageBytes } from "@/features/storage";
import { cn } from "@/lib/utils";
import { useDialogStore } from "@/state";
import {
  countTotalRedactions,
  createDiagnosticBundleController,
  createInitialDiagnosticBundleState,
  type DiagnosticBundleDialogState,
  formatDiagnosticTimeRange,
} from "./diagnosticBundleModel";

export interface DiagnosticBundleDialogViewProps {
  open: boolean;
  state: DiagnosticBundleDialogState;
  onOpenChange: (open: boolean) => void;
  onRefresh: () => void;
  onSelectExcerpt: (path: string) => void;
  onConfirmExport: () => void;
}

// Renders offline privacy guarantees, excluded local stores, and redaction replacement totals.
function DiagnosticBundlePrivacyCard({
  preview,
}: {
  preview: DiagnosticBundlePreview;
}) {
  const { t } = useTranslation();
  const totalRedactions = countTotalRedactions(preview);

  return (
    <section
      aria-label={t("diagnostics.privacyTitle")}
      className="flex flex-col gap-2.5 rounded-xl border border-border-subtle bg-panel p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-foreground">
          <ShieldCheck className="size-4 shrink-0 text-success" />
          <h2 className="text-ui-control font-semibold">
            {t("diagnostics.privacyTitle")}
          </h2>
        </div>
        <StatusBadge tone="neutral" shape="pill" className="font-normal">
          {t("diagnostics.offlineOnlyBadge")}
        </StatusBadge>
      </div>

      <ul className="flex flex-col gap-1 text-ui-sm text-muted-foreground">
        <li>{t("diagnostics.guaranteeSecrets")}</li>
        <li>{t("diagnostics.guaranteePaths")}</li>
        <li>
          {t("diagnostics.guaranteeExcludedStores", {
            stores: preview.excludedStores.join(", "),
          })}
        </li>
      </ul>

      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        <StatusBadge
          tone="neutral"
          className="font-mono tabular-nums text-foreground"
        >
          {t("diagnostics.redactionTotalBadge", { count: totalRedactions })}
        </StatusBadge>
        <span className="text-ui-xs text-subtle-foreground">
          {t("diagnostics.redactionBreakdown", {
            secrets:
              preview.redactionSummary.secretReplacements +
              preview.redactionSummary.sensitiveFieldReplacements,
            home: preview.redactionSummary.homePathReplacements,
            workspaces: preview.redactionSummary.workspacePathReplacements,
          })}
        </span>
      </div>
    </section>
  );
}

// Renders archive size vs. 10 MiB budget, included event range, and overflow truncation notice.
function DiagnosticBundleBudgetCard({
  preview,
  locale,
}: {
  preview: DiagnosticBundlePreview;
  locale: string;
}) {
  const { t } = useTranslation();
  const formattedRange = formatDiagnosticTimeRange(
    preview.includedTimeRange,
    locale,
  );

  return (
    <section className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-panel p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ui-control font-medium text-foreground">
          {t("diagnostics.summaryHeading")}
        </span>
        <span className="font-mono text-ui-sm tabular-nums text-foreground">
          {t("diagnostics.sizeVsLimit", {
            compressed: formatStorageBytes(preview.totalCompressedBytes),
            limit: formatStorageBytes(
              preview.maxBytes || DIAGNOSTIC_BUNDLE_MAX_BYTES,
            ),
          })}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-ui-xs text-muted-foreground">
        <span>
          {t("diagnostics.eventsIncluded", {
            included: preview.includedEvents,
            priority: preview.includedErrorWarnEvents,
          })}
        </span>
        {formattedRange && (
          <span className="font-mono tabular-nums">
            {t("diagnostics.timeRangeLabel", { range: formattedRange })}
          </span>
        )}
      </div>

      {preview.truncated && (
        <StatusAlert
          tone="warning"
          role="status"
          data-testid="diagnostic-bundle-truncated-notice"
          icon={<AlertTriangle />}
          title={t("diagnostics.truncatedTitle")}
          description={t("diagnostics.truncatedDescription", {
            omitted: preview.omittedEvents,
            priority: preview.includedErrorWarnEvents,
            limit: formatStorageBytes(preview.maxBytes),
          })}
          className="mt-1"
        />
      )}
    </section>
  );
}

// Renders the whitelisted archive file manifest and keyboard-navigable redacted file excerpts.
function DiagnosticBundleManifestAndExcerpts({
  preview,
  activeExcerptPath,
  onSelectExcerpt,
}: {
  preview: DiagnosticBundlePreview;
  activeExcerptPath: string | null;
  onSelectExcerpt: (path: string) => void;
}) {
  const { t } = useTranslation();
  const activeExcerpt =
    preview.excerpts.find((item) => item.path === activeExcerptPath) ??
    preview.excerpts[0] ??
    null;

  return (
    <>
      <section className="flex flex-col overflow-hidden rounded-xl border border-border-subtle bg-panel">
        <div className="flex items-center justify-between border-b border-border-subtle px-4 py-2.5">
          <span className="text-ui-control font-medium text-foreground">
            {t("diagnostics.manifestFilesTitle")}
          </span>
          <span className="font-mono text-ui-xs tabular-nums text-muted-foreground">
            {t("diagnostics.fileCount", { count: preview.files.length })}
          </span>
        </div>
        <div className="divide-y divide-border-subtle">
          {preview.files.map((file) => (
            <div
              key={file.path}
              className="flex items-center justify-between gap-3 px-4 py-2"
            >
              <span className="min-w-0 truncate font-mono text-ui-xs text-foreground">
                {file.path}
              </span>
              <span className="shrink-0 font-mono text-ui-xs tabular-nums text-muted-foreground">
                {formatStorageBytes(file.uncompressedBytes)} →{" "}
                {formatStorageBytes(file.compressedBytes)}
              </span>
            </div>
          ))}
        </div>
      </section>

      {preview.excerpts.length > 0 && activeExcerpt && (
        <section className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-panel p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-ui-control font-medium text-foreground">
              {t("diagnostics.excerptPreviewTitle")}
            </span>
            {activeExcerpt.truncated && (
              <span className="text-ui-xs text-subtle-foreground">
                {t("diagnostics.excerptTruncatedHint", {
                  total: formatStorageBytes(activeExcerpt.totalBytes),
                })}
              </span>
            )}
          </div>

          {preview.excerpts.length === 1 ? (
            <StatusBadge
              tone="neutral"
              className="w-fit font-mono text-foreground"
            >
              {activeExcerpt.path}
            </StatusBadge>
          ) : preview.excerpts.length <= 7 ? (
            <SegmentedControl
              value={activeExcerpt.path}
              onValueChange={onSelectExcerpt}
              ariaLabel={t("diagnostics.excerptTabsLabel")}
              size="xs"
              className="flex-wrap"
              options={preview.excerpts.map((excerpt) => ({
                value: excerpt.path,
                label: <span className="font-mono">{excerpt.path}</span>,
              }))}
            />
          ) : (
            <Tabs
              value={activeExcerpt.path}
              onValueChange={(val) => {
                if (typeof val === "string" && val.length > 0) {
                  onSelectExcerpt(val);
                }
              }}
              className="gap-0"
            >
              <TabsList
                aria-label={t("diagnostics.excerptTabsLabel")}
                className="flex h-auto w-full flex-wrap justify-start gap-1 rounded-none bg-transparent p-0 group-data-horizontal/tabs:h-auto"
              >
                {preview.excerpts.map((excerpt) => (
                  <TabsTrigger
                    key={excerpt.path}
                    value={excerpt.path}
                    className="h-6 flex-none cursor-pointer rounded-md border border-transparent bg-surface px-2.5 py-0.5 font-mono text-ui-xs text-muted-foreground shadow-none after:hidden hover:bg-surface-hover hover:text-foreground data-active:border-border data-active:bg-selected data-active:font-medium data-active:text-foreground data-active:shadow-none dark:data-active:border-border dark:data-active:bg-selected dark:data-active:text-foreground group-data-[variant=default]/tabs-list:data-active:shadow-none"
                  >
                    {excerpt.path}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          )}

          <pre
            data-testid="diagnostic-bundle-excerpt"
            className="max-h-48 overflow-auto rounded-lg border border-border-subtle bg-background p-3 font-mono text-ui-xs leading-relaxed text-foreground whitespace-pre-wrap break-all"
          >
            {activeExcerpt.content}
          </pre>
        </section>
      )}
    </>
  );
}

// Renders export-saved confirmation with saved file details and an optional GitHub bug-report CTA.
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
      <span className="break-all font-mono text-ui-xs">
        {result.filePath
          ? t("diagnostics.exportSavedDetail", {
              path: result.filePath,
              size: formatStorageBytes(result.bytesWritten),
            })
          : t("diagnostics.exportSavedGeneric", {
              size: formatStorageBytes(result.bytesWritten),
            })}
      </span>
      <span className="pt-0.5 text-ui-sm">
        {t("diagnostics.exportSavedAttachHint")}
      </span>
    </StatusAlert>
  );
}

// Renders saved, cancelled, or error status feedback after invoking offline `.zip` export.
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

// Pure presentational body for the Diagnostic Bundle preview modal so unit tests can verify SSR markup directly.
export function DiagnosticBundleDialogBody({
  state,
  onRefresh,
  onSelectExcerpt,
  onReportIssue,
}: {
  state: DiagnosticBundleDialogState;
  onRefresh: () => void;
  onSelectExcerpt: (path: string) => void;
  onReportIssue?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { loading, preview, loadError, activeExcerptPath, exportPhase } = state;

  if (loading && !preview) {
    return (
      <EmptyState
        compact
        data-testid="diagnostic-bundle-loading"
        icon={<Spinner className="size-4" />}
        title={t("diagnostics.loadingPreview")}
        className="min-h-48 rounded-xl border border-border-subtle bg-panel"
      />
    );
  }

  if (loadError) {
    return (
      <StatusAlert
        tone="destructive"
        role="alert"
        data-testid="diagnostic-bundle-load-error"
        icon={<AlertCircle />}
        title={t("diagnostics.previewFailedTitle")}
        description={loadError || t("diagnostics.previewFailedFallback")}
        action={
          <Button type="button" variant="outline" size="sm" onClick={onRefresh}>
            <RefreshCw data-icon="inline-start" />
            {t("diagnostics.retryPreview")}
          </Button>
        }
        className="rounded-xl p-4"
      />
    );
  }

  if (!preview) {
    return null;
  }

  return (
    <div className="flex min-h-0 flex-col gap-3.5 overflow-y-auto pr-0.5">
      <DiagnosticBundlePrivacyCard preview={preview} />
      <DiagnosticBundleBudgetCard preview={preview} locale={i18n.language} />
      <DiagnosticBundleManifestAndExcerpts
        preview={preview}
        activeExcerptPath={activeExcerptPath}
        onSelectExcerpt={onSelectExcerpt}
      />
      <DiagnosticBundleExportFeedback
        exportPhase={exportPhase}
        onReportIssue={onReportIssue}
      />
    </div>
  );
}

// Renders Close and Save Diagnostic Bundle actions in the modal footer.
function DiagnosticBundleDialogFooter({
  exporting,
  canSave,
  onClose,
  onConfirmExport,
}: {
  exporting: boolean;
  canSave: boolean;
  onClose: () => void;
  onConfirmExport: () => void;
}) {
  const { t } = useTranslation();

  return (
    <DialogFooter className="shrink-0 gap-2 pt-2">
      <Button
        type="button"
        variant="outline"
        disabled={exporting}
        onClick={onClose}
      >
        {t("diagnostics.close")}
      </Button>
      <Button
        type="button"
        disabled={!canSave || exporting}
        onClick={onConfirmExport}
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
  );
}

// Top-level dialog connected to `useDialogStore.diagnosticBundleOpen` and host diagnostic bundle IPC.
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
        {
          loadPreview: previewDiagnosticBundle,
          exportBundle: exportDiagnosticBundle,
        },
        setDialogState,
      ),
    [],
  );

  useEffect(() => {
    if (open) {
      void controller.loadPreview();
    } else {
      controller.reset();
    }
  }, [open, controller]);

  const exporting = dialogState.exportPhase.kind === "exporting";

  return (
    <Dialog open={open} onOpenChange={setDiagnosticBundleOpen}>
      <AppDialogContent className="flex max-h-[85vh] flex-col sm:max-w-2xl">
        <DialogHeader className="shrink-0">
          <div className="flex items-center justify-between gap-3 pr-6">
            <div className="flex items-center gap-2">
              <FileArchive className="size-5 shrink-0 text-foreground" />
              <AppDialogTitle>{t("diagnostics.dialogTitle")}</AppDialogTitle>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("diagnostics.refreshPreview")}
              disabled={dialogState.loading || exporting}
              onClick={() => void controller.loadPreview()}
              className="text-muted-foreground hover:text-foreground"
            >
              <RefreshCw
                className={cn(dialogState.loading && "animate-spin")}
              />
            </Button>
          </div>
          <AppDialogDescription>
            {t("diagnostics.dialogDescription")}
          </AppDialogDescription>
        </DialogHeader>

        <DiagnosticBundleDialogBody
          state={dialogState}
          onRefresh={() => void controller.loadPreview()}
          onSelectExcerpt={(path) => controller.selectExcerpt(path)}
          onReportIssue={() => openBugReport()}
        />

        <DiagnosticBundleDialogFooter
          exporting={exporting}
          canSave={!dialogState.loading && Boolean(dialogState.preview)}
          onClose={() => setDiagnosticBundleOpen(false)}
          onConfirmExport={() => void controller.confirmExport()}
        />
      </AppDialogContent>
    </Dialog>
  );
}
