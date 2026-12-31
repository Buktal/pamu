/**
 * Offline Diagnostic Bundle export modal dialog.
 * Pre-export presents one calm summary (local redacted archive scope and exclusions directly on
 * the modal surface); post-export transitions to a focused saved view with copyable file path
 * and issue-reporting actions.
 */
import { DIAGNOSTIC_BUNDLE_MAX_BYTES } from "@pamu/contracts";
import {
  AlertCircle,
  AlertTriangle,
  Bug,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileArchive,
  Minus,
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
import { Dialog } from "@/components/ui/dialog";
import { useCopyFeedback } from "@/lib/clipboard";
import { truncatePathMiddle } from "@/lib/executionRoot";
import { formatByteSize } from "@/lib/format";
import { openBugReport, useDialogStore } from "@/state";
import {
  createDiagnosticBundleController,
  createInitialDiagnosticBundleState,
  type DiagnosticBundleDialogState,
} from "./diagnosticBundleModel";

const DIAGNOSTIC_LIMIT_LABEL = formatByteSize(DIAGNOSTIC_BUNDLE_MAX_BYTES, {
  decimals: { M: 0 },
});

// Renders a flat hairline-divided two-row summary contrasting included vs excluded bundle data.
function DiagnosticScopeSummary() {
  const { t } = useTranslation();

  return (
    <dl
      data-testid="diagnostic-bundle-scope-summary"
      className="grid grid-cols-1 divide-y divide-border-subtle border-y border-border-subtle sm:grid-cols-[max-content_minmax(0,1fr)] sm:gap-x-3"
    >
      <div className="grid grid-cols-1 gap-1 py-2.5 text-sm sm:col-span-2 sm:grid-cols-subgrid sm:items-baseline sm:gap-y-1">
        <dt className="flex items-center gap-1.5 whitespace-nowrap font-medium text-foreground">
          <Check
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <span>{t("diagnostics.includedListTitle")}</span>
        </dt>
        <dd className="m-0 min-w-0 text-pretty text-foreground">
          {t("diagnostics.includedSummary")}
        </dd>
      </div>
      <div className="grid grid-cols-1 gap-1 py-2.5 text-sm sm:col-span-2 sm:grid-cols-subgrid sm:items-baseline sm:gap-y-1">
        <dt className="flex items-center gap-1.5 whitespace-nowrap font-medium text-muted-foreground">
          <Minus
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <span>{t("diagnostics.excludedListTitle")}</span>
        </dt>
        <dd className="m-0 min-w-0 text-pretty text-muted-foreground">
          {t("diagnostics.excludedSummary")}
        </dd>
      </div>
    </dl>
  );
}

// Renders the focused post-export saved view with summary, copyable file path, and optional trim notice.
function DiagnosticBundleSavedView({
  result,
}: {
  result: Extract<
    DiagnosticBundleDialogState["exportPhase"],
    { kind: "saved" }
  >["result"];
}) {
  const { t } = useTranslation();
  const [copiedPath, copyPath] = useCopyFeedback();
  const formattedSize = formatByteSize(result.bytesWritten);

  return (
    <div className="flex flex-col gap-3.5">
      <StatusAlert
        tone="success"
        role="status"
        data-testid="diagnostic-bundle-export-saved"
        icon={<CheckCircle2 />}
        title={t("diagnostics.exportSavedTitle")}
        description={
          result.filePath
            ? t("diagnostics.exportSavedSummary", { size: formattedSize })
            : t("diagnostics.exportSavedGeneric", { size: formattedSize })
        }
        className="rounded-lg px-3.5 py-2.5"
      />

      {result.filePath && (
        <div
          data-testid="diagnostic-bundle-saved-path"
          className="flex items-center gap-2.5 rounded-lg bg-surface-recessed px-3.5 py-2.5"
        >
          <FileArchive
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground"
          />
          <span
            title={result.filePath}
            className="min-w-0 flex-1 truncate font-mono text-sm text-foreground"
          >
            {truncatePathMiddle(result.filePath, 36)}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="diagnostic-bundle-copy-path-button"
            onClick={() => void copyPath(result.filePath ?? "")}
            className="shrink-0"
          >
            {copiedPath ? (
              <Check data-icon="inline-start" className="text-success" />
            ) : (
              <Copy data-icon="inline-start" />
            )}
            {copiedPath
              ? t("diagnostics.pathCopied")
              : t("diagnostics.copyPathAction")}
          </Button>
        </div>
      )}

      {result.truncated && (
        <StatusAlert
          tone="warning"
          role="status"
          data-testid="diagnostic-bundle-truncated-notice"
          icon={<AlertTriangle />}
          title={t("diagnostics.truncatedTitle", {
            limit: DIAGNOSTIC_LIMIT_LABEL,
          })}
          description={t("diagnostics.truncatedDescription", {
            omitted: result.omittedEvents,
          })}
          className="rounded-lg px-3.5 py-2.5"
        />
      )}
    </div>
  );
}

// Pure header displaying the diagnostic bundle title and concise state-aware description.
export function DiagnosticBundleDialogHeader({
  saved = false,
}: {
  saved?: boolean;
}) {
  const { t } = useTranslation();

  return (
    <AppDialogHeader flush={false} className="shrink-0 gap-1.5">
      <AppDialogTitle>{t("diagnostics.dialogTitle")}</AppDialogTitle>
      {!saved && (
        <AppDialogDescription>
          {t("diagnostics.dialogDescription", {
            limit: DIAGNOSTIC_LIMIT_LABEL,
          })}
        </AppDialogDescription>
      )}
    </AppDialogHeader>
  );
}

// Pure presentational body presenting either the pre-export scope summary or the saved result view.
export function DiagnosticBundleDialogBody({
  state,
}: {
  state: DiagnosticBundleDialogState;
}) {
  const { t } = useTranslation();

  if (state.exportPhase.kind === "saved") {
    return (
      <AppDialogBody className="-mx-3 -my-2 flex flex-col px-3 py-2 [scrollbar-gutter:auto]">
        <DiagnosticBundleSavedView result={state.exportPhase.result} />
      </AppDialogBody>
    );
  }

  return (
    <AppDialogBody className="-mx-3 -my-2 flex flex-col gap-3 px-3 py-2 [scrollbar-gutter:auto]">
      {state.exportPhase.kind === "error" && (
        <StatusAlert
          tone="destructive"
          role="alert"
          data-testid="diagnostic-bundle-export-error"
          icon={<AlertCircle />}
          title={t("diagnostics.exportFailedTitle")}
          description={
            state.exportPhase.message || t("diagnostics.exportFailedFallback")
          }
          className="rounded-lg px-3.5 py-2.5"
        />
      )}

      <DiagnosticScopeSummary />
    </AppDialogBody>
  );
}

// Pure footer pairing right-aligned pre-export or post-export actions cleanly without redundant status chrome.
export function DiagnosticBundleDialogFooter({
  exporting,
  saved = false,
  onClose,
  onConfirmExport,
  onReportIssue,
}: {
  exporting: boolean;
  saved?: boolean;
  onClose: () => void;
  onConfirmExport: () => void;
  onReportIssue?: () => void;
}) {
  const { t } = useTranslation();

  return (
    <AppDialogFooter flush className="shrink-0">
      {saved ? (
        <>
          <Button
            type="button"
            variant="ghost"
            disabled={exporting}
            data-testid="diagnostic-bundle-export-again-button"
            onClick={onConfirmExport}
          >
            {t("diagnostics.exportAgainAction")}
          </Button>
          {onReportIssue && (
            <Button
              type="button"
              variant="outline"
              data-testid="diagnostic-bundle-report-issue-button"
              onClick={onReportIssue}
            >
              <Bug data-icon="inline-start" />
              {t("diagnostics.reportIssueAction")}
            </Button>
          )}
          <Button type="button" onClick={onClose}>
            {t("diagnostics.doneAction")}
          </Button>
        </>
      ) : (
        <>
          <Button
            type="button"
            variant="outline"
            disabled={exporting}
            onClick={onClose}
          >
            {t("diagnostics.close")}
          </Button>
          <Button type="button" disabled={exporting} onClick={onConfirmExport}>
            {exporting ? (
              <AppSpinner data-icon="inline-start" />
            ) : (
              <Download data-icon="inline-start" />
            )}
            {exporting
              ? t("diagnostics.savingAction")
              : t("diagnostics.saveBundleAction")}
          </Button>
        </>
      )}
    </AppDialogFooter>
  );
}

// Top-level dialog connected to `useDialogStore.diagnosticBundleOpen` and direct streaming export IPC.
export function DiagnosticBundleDialog() {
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
  const saved = dialogState.exportPhase.kind === "saved";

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
        className="flex max-h-[85dvh] max-w-md flex-col gap-4 overflow-hidden p-5"
      >
        <DiagnosticBundleDialogHeader saved={saved} />

        <DiagnosticBundleDialogBody state={dialogState} />

        <DiagnosticBundleDialogFooter
          exporting={exporting}
          saved={saved}
          onClose={() => setDiagnosticBundleOpen(false)}
          onConfirmExport={() => void controller.confirmExport()}
          onReportIssue={() => openBugReport()}
        />
      </AppDialogContent>
    </Dialog>
  );
}
