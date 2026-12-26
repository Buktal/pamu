/**
 * Offline Diagnostic Bundle export modal dialog.
 * Pairs one recessed split-scope container (included vs excluded items) with borderless
 * key-value redaction/limit specification rows, then delegates streaming `.zip` export to the host.
 */
import { DIAGNOSTIC_BUNDLE_MAX_BYTES } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  AlertTriangle,
  Bug,
  Check,
  CheckCircle2,
  Download,
  Lock,
  Minus,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useMemo, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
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
import type { TranslationKey } from "@/i18n";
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

const INCLUDED_ITEM_KEYS: readonly TranslationKey[] = [
  "diagnostics.includedManifest",
  "diagnostics.includedEnvironment",
  "diagnostics.includedRedactedSettings",
  "diagnostics.includedRedactedProviders",
  "diagnostics.includedRedactedMcp",
  "diagnostics.includedLogs",
];

const EXCLUDED_ITEM_KEYS: readonly TranslationKey[] = [
  "diagnostics.excludedCredentials",
  "diagnostics.excludedChatHistoryDb",
  "diagnostics.excludedWorkspaceSource",
  "diagnostics.excludedTerminalOutput",
];

// Renders one inventory column (included or excluded) inside the recessed split-scope container.
function ScopeInventoryColumn({
  headingId,
  title,
  itemKeys,
  tone,
}: {
  headingId: string;
  title: string;
  itemKeys: readonly TranslationKey[];
  tone: "included" | "excluded";
}) {
  const { t } = useTranslation();
  const isIncluded = tone === "included";

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-2 px-4 py-3.5"
    >
      <h2 id={headingId} className="text-sm font-medium text-foreground">
        {title}
      </h2>
      <ul className="m-0 flex flex-col gap-1.5">
        {itemKeys.map((key) => (
          <li
            key={key}
            className={cn(
              "flex items-center gap-2 text-sm",
              isIncluded ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {isIncluded ? (
              <Check
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            ) : (
              <Minus
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            )}
            <span>{t(key)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

// Renders one borderless key-value specification row inside the redaction/limits definition list.
function SpecRow({
  label,
  value,
  tabular = false,
}: {
  label: string;
  value: ReactNode;
  tabular?: boolean;
}) {
  return (
    <div className="grid grid-cols-1 gap-1 py-2 first:pt-0.5 last:pb-0.5 sm:grid-cols-[6rem_minmax(0,1fr)] sm:items-baseline sm:gap-4">
      <dt className="text-sm font-medium text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          "m-0 text-sm leading-relaxed text-muted-foreground",
          tabular && "tabular-nums",
        )}
      >
        {value}
      </dd>
    </div>
  );
}

// Renders export-saved confirmation with path, size, optional truncation notice, and issue-report action.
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
              {t("diagnostics.reportIssueAction")}
            </Button>
          ) : undefined
        }
        className="rounded-xl px-3.5 py-2.5"
      >
        <span
          title={result.filePath ?? undefined}
          className="break-all font-mono text-sm"
        >
          {result.filePath
            ? t("diagnostics.exportSavedDetail", {
                path: truncatePathMiddle(result.filePath, 52),
                size: formatByteSize(result.bytesWritten),
              })
            : t("diagnostics.exportSavedGeneric", {
                size: formatByteSize(result.bytesWritten),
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
          title={t("diagnostics.truncatedTitle", {
            limit: DIAGNOSTIC_LIMIT_LABEL,
          })}
          description={t("diagnostics.truncatedDescription", {
            omitted: result.omittedEvents,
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
        className="rounded-xl px-3.5 py-2.5 text-muted-foreground"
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

// Pure header displaying the diagnostic bundle title and concise single-line description.
export function DiagnosticBundleDialogHeader() {
  const { t } = useTranslation();

  return (
    <AppDialogHeader className="shrink-0 gap-1 border-b border-border px-5 pt-4 pb-3.5 pr-12">
      <AppDialogTitle>{t("diagnostics.dialogTitle")}</AppDialogTitle>
      <AppDialogDescription>
        {t("diagnostics.dialogDescription")}
      </AppDialogDescription>
    </AppDialogHeader>
  );
}

// Pure presentational body presenting export feedback, split included/excluded scope, and redaction specs.
export function DiagnosticBundleDialogBody({
  state,
  onReportIssue,
}: {
  state: DiagnosticBundleDialogState;
  onReportIssue?: () => void;
}) {
  const { t } = useTranslation();
  const includedHeadingId = useId();
  const excludedHeadingId = useId();

  return (
    <AppDialogBody className="flex flex-col gap-3.5 px-5 py-3.5 [scrollbar-gutter:auto]">
      <DiagnosticBundleExportFeedback
        exportPhase={state.exportPhase}
        onReportIssue={onReportIssue}
      />

      <div className="grid grid-cols-1 divide-y divide-border-subtle rounded-xl border border-border bg-surface dark:bg-background/45 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
        <ScopeInventoryColumn
          headingId={includedHeadingId}
          title={t("diagnostics.includedListTitle")}
          itemKeys={INCLUDED_ITEM_KEYS}
          tone="included"
        />
        <ScopeInventoryColumn
          headingId={excludedHeadingId}
          title={t("diagnostics.excludedListTitle")}
          itemKeys={EXCLUDED_ITEM_KEYS}
          tone="excluded"
        />
      </div>

      <section aria-label={t("diagnostics.privacyTitle")}>
        <dl className="m-0 divide-y divide-border-subtle">
          <SpecRow
            label={t("diagnostics.specSecretsLabel")}
            value={t("diagnostics.specSecretsValue")}
          />
          <SpecRow
            label={t("diagnostics.specPathsLabel")}
            value={
              <Trans
                i18nKey="diagnostics.specPathsValue"
                components={{
                  home: <code className="font-mono text-foreground">~</code>,
                  workspace: (
                    <code className="font-mono text-foreground">
                      {"<workspace-N>"}
                    </code>
                  ),
                }}
              />
            }
          />
          <SpecRow
            label={t("diagnostics.specSizeLimitLabel")}
            value={t("diagnostics.specSizeLimitValue", {
              limit: DIAGNOSTIC_LIMIT_LABEL,
            })}
            tabular
          />
        </dl>
      </section>
    </AppDialogBody>
  );
}

// Pure footer pairing the quiet offline note with Close and primary Export actions.
export function DiagnosticBundleDialogFooter({
  exporting,
  onClose,
  onConfirmExport,
}: {
  exporting: boolean;
  onClose: () => void;
  onConfirmExport: () => void;
}) {
  const { t } = useTranslation();

  return (
    <AppDialogFooter
      flush={false}
      className="shrink-0 flex-row flex-wrap items-center justify-between gap-3 sm:justify-between"
    >
      <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
        <Lock aria-hidden="true" className="size-3.5 shrink-0" />
        <span>{t("diagnostics.offlineFooterNote")}</span>
      </span>
      <div className="ml-auto flex shrink-0 items-center gap-2">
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
      </div>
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
        className="flex max-h-[85dvh] max-w-xl flex-col gap-0 overflow-hidden p-0"
      >
        <DiagnosticBundleDialogHeader />

        <DiagnosticBundleDialogBody
          state={dialogState}
          onReportIssue={() => openBugReport()}
        />

        <DiagnosticBundleDialogFooter
          exporting={exporting}
          onClose={() => setDiagnosticBundleOpen(false)}
          onConfirmExport={() => void controller.confirmExport()}
        />
      </AppDialogContent>
    </Dialog>
  );
}
