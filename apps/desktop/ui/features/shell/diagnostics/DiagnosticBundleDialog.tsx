/**
 * Offline Diagnostic Bundle export modal dialog.
 * Focuses each step on one primary job: pre-export scope & privacy clarity (one recessed
 * primary inventory block paired with open exclusions and a concise redaction note), then
 * a dedicated post-export saved view with copyable file path and issue-reporting actions.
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
  Lock,
  type LucideIcon,
  Minus,
  Monitor,
  Plug,
  ScrollText,
  SlidersHorizontal,
} from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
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

interface IncludedScopeItem {
  key: TranslationKey;
  icon: LucideIcon;
}

const INCLUDED_ITEMS: readonly IncludedScopeItem[] = [
  { key: "diagnostics.includedLogs", icon: ScrollText },
  { key: "diagnostics.includedEnvironment", icon: Monitor },
  { key: "diagnostics.includedConfig", icon: SlidersHorizontal },
  { key: "diagnostics.includedMcpAndManifest", icon: Plug },
];

const EXCLUDED_ITEM_KEYS: readonly TranslationKey[] = [
  "diagnostics.excludedCredentials",
  "diagnostics.excludedChatHistory",
  "diagnostics.excludedWorkspaceSource",
  "diagnostics.excludedTerminalOutput",
];

// Renders the primary recessed inventory block showing what the diagnostic archive contains.
function IncludedScopeSection({ headingId }: { headingId: string }) {
  const { t } = useTranslation();

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-3 rounded-lg bg-surface-recessed px-4 py-3.5"
    >
      <div className="flex items-baseline justify-between gap-3">
        <h2 id={headingId} className="text-sm font-medium text-foreground">
          {t("diagnostics.includedListTitle")}
        </h2>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {t("diagnostics.sizeCapLabel", { limit: DIAGNOSTIC_LIMIT_LABEL })}
        </span>
      </div>
      <ul className="m-0 grid grid-cols-1 gap-x-6 gap-y-2.5 min-[440px]:grid-cols-2">
        {INCLUDED_ITEMS.map(({ key, icon: Icon }) => (
          <li
            key={key}
            className="flex items-center gap-2 text-sm text-foreground"
          >
            <Icon
              aria-hidden="true"
              className="size-4 shrink-0 text-muted-foreground"
            />
            <span>{t(key)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

// Renders the secondary open privacy section: excluded stores plus concise automatic redaction note.
function PrivacyScopeSection({ headingId }: { headingId: string }) {
  const { t } = useTranslation();

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3 px-0.5">
      <div className="flex flex-col gap-2">
        <h2 id={headingId} className="text-sm font-medium text-foreground">
          {t("diagnostics.excludedListTitle")}
        </h2>
        <ul className="m-0 grid grid-cols-2 gap-x-6 gap-y-1.5">
          {EXCLUDED_ITEM_KEYS.map((key) => (
            <li
              key={key}
              className="flex items-center gap-2 text-sm text-muted-foreground"
            >
              <Minus
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              <span>{t(key)}</span>
            </li>
          ))}
        </ul>
      </div>

      <p className="m-0 border-t border-border-subtle pt-3 text-sm leading-relaxed text-muted-foreground">
        <Trans
          i18nKey="diagnostics.redactionNote"
          values={{ limit: DIAGNOSTIC_LIMIT_LABEL }}
          components={{
            home: <code className="font-mono text-foreground">~</code>,
            workspace: (
              <code className="font-mono text-foreground">
                {"<workspace-N>"}
              </code>
            ),
          }}
        />
      </p>
    </section>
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
    <AppDialogHeader flush className="shrink-0 gap-1">
      <AppDialogTitle>{t("diagnostics.dialogTitle")}</AppDialogTitle>
      <AppDialogDescription>
        {saved
          ? t("diagnostics.savedDescription")
          : t("diagnostics.dialogDescription")}
      </AppDialogDescription>
    </AppDialogHeader>
  );
}

// Pure presentational body presenting either the pre-export scope/privacy view or the saved result view.
export function DiagnosticBundleDialogBody({
  state,
}: {
  state: DiagnosticBundleDialogState;
}) {
  const { t } = useTranslation();
  const includedHeadingId = useId();
  const excludedHeadingId = useId();

  if (state.exportPhase.kind === "saved") {
    return (
      <AppDialogBody className="flex flex-col px-5 py-4 [scrollbar-gutter:auto]">
        <DiagnosticBundleSavedView result={state.exportPhase.result} />
      </AppDialogBody>
    );
  }

  return (
    <AppDialogBody className="flex flex-col gap-5 px-5 py-4 [scrollbar-gutter:auto]">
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

      <IncludedScopeSection headingId={includedHeadingId} />
      <PrivacyScopeSection headingId={excludedHeadingId} />
    </AppDialogBody>
  );
}

// Pure footer pairing the quiet offline note with context-appropriate pre-export or saved actions.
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
    <AppDialogFooter
      flush={false}
      className="shrink-0 flex-row flex-wrap items-center justify-between gap-3 sm:justify-between"
    >
      <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
        <Lock aria-hidden="true" className="size-3.5 shrink-0" />
        <span>{t("diagnostics.offlineFooterNote")}</span>
      </span>

      <div className="ml-auto flex shrink-0 items-center gap-2">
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
            <Button
              type="button"
              disabled={exporting}
              onClick={onConfirmExport}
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
          </>
        )}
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
        className="flex max-h-[85dvh] max-w-lg flex-col gap-0 overflow-hidden p-0"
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
