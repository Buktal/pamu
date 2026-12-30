/**
 * Top-level React render error boundary fallback keeping the desktop window calm and recoverable
 * when an unexpected rendering exception occurs inside the workbench tree.
 */
import type { DiagnosticBundleExportResult } from "@pamu/contracts";
import {
  AlertCircle,
  AlertTriangle,
  Bug,
  Check,
  CheckCircle2,
  Copy,
  FileArchive,
  RotateCcw,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FallbackProps } from "react-error-boundary";
import { useTranslation } from "react-i18next";
import { exportDiagnosticBundle } from "@/agent/shell";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { WindowControls } from "@/components/shell-chrome";
import { extractErrorMessage } from "@/i18n";
import { useCopyFeedback } from "@/lib/clipboard";
import { truncatePathMiddle } from "@/lib/executionRoot";
import { formatByteSize } from "@/lib/format";
import { openBugReport } from "@/state";

type AppErrorExportPhase =
  | { kind: "idle" }
  | { kind: "exporting" }
  | { kind: "saved"; result: DiagnosticBundleExportResult }
  | { kind: "cancelled" }
  | { kind: "error"; message: string };

// Formats a caught render boundary error value into plain-text diagnostics suitable for clipboard copy.
export function formatRenderErrorDetails(error: unknown): string {
  if (error instanceof Error) {
    if (error.stack && error.stack.trim().length > 0) {
      return error.stack;
    }
    return error.message ? `${error.name}: ${error.message}` : error.name;
  }
  if (typeof error === "string") {
    return error;
  }
  try {
    const serialized = JSON.stringify(error, null, 2);
    if (serialized) return serialized;
  } catch {
    // Fall through to String() for circular or non-serializable values.
  }
  return String(error);
}

// Renders inline feedback after triggering a direct offline diagnostic bundle export from the crash fallback.
function AppErrorExportFeedback({
  exportPhase,
}: {
  exportPhase: AppErrorExportPhase;
}) {
  const { t } = useTranslation();

  if (exportPhase.kind === "saved") {
    const { result } = exportPhase;
    return (
      <StatusAlert
        tone="success"
        role="status"
        density="compact"
        data-testid="app-error-export-saved"
        icon={<CheckCircle2 />}
        title={t("diagnostics.exportSavedTitle")}
      >
        <span
          title={result.filePath ?? undefined}
          className="break-all font-mono text-xs"
        >
          {result.filePath
            ? t("diagnostics.exportSavedDetail", {
                path: truncatePathMiddle(result.filePath, 48),
                size: formatByteSize(result.bytesWritten),
              })
            : t("diagnostics.exportSavedGeneric", {
                size: formatByteSize(result.bytesWritten),
              })}
        </span>
      </StatusAlert>
    );
  }

  if (exportPhase.kind === "cancelled") {
    return (
      <p
        role="status"
        data-testid="app-error-export-cancelled"
        className="m-0 text-xs text-muted-foreground"
      >
        {t("diagnostics.exportCancelledNotice")}
      </p>
    );
  }

  if (exportPhase.kind === "error") {
    return (
      <StatusAlert
        tone="destructive"
        role="alert"
        density="compact"
        data-testid="app-error-export-error"
        icon={<AlertCircle />}
        title={t("diagnostics.exportFailedTitle")}
        description={
          exportPhase.message || t("diagnostics.exportFailedFallback")
        }
      />
    );
  }

  return null;
}

// Renders a semantic-token recovery surface when the root React tree throws during render.
export function AppErrorFallback({ error, resetErrorBoundary }: FallbackProps) {
  const { t } = useTranslation();
  const [copied, copyText] = useCopyFeedback();
  const [exportPhase, setExportPhase] = useState<AppErrorExportPhase>({
    kind: "idle",
  });
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isExporting = exportPhase.kind === "exporting";

  // Copies the caught render error details to the clipboard without relying on ShellDialogsHost.
  const handleCopyErrorDetails = () => {
    void copyText(formatRenderErrorDetails(error));
  };

  // Exports a redacted diagnostic bundle directly via the desktop host command.
  const handleExportDiagnostics = async () => {
    if (exportPhase.kind === "exporting") return;
    setExportPhase({ kind: "exporting" });
    try {
      const result = await exportDiagnosticBundle();
      if (!mountedRef.current) return;
      setExportPhase(
        result.saved ? { kind: "saved", result } : { kind: "cancelled" },
      );
    } catch (exportError) {
      if (!mountedRef.current) return;
      setExportPhase({
        kind: "error",
        message: extractErrorMessage(exportError) ?? "",
      });
    }
  };

  return (
    <main
      data-testid="app-error-boundary-fallback"
      className="relative flex min-h-screen w-full items-center justify-center bg-sidebar p-6 text-foreground"
    >
      <div
        data-tauri-drag-region
        className="absolute inset-x-0 top-0 flex h-12 items-center justify-end px-3"
      >
        <div data-tauri-drag-region className="h-full flex-1" />
        <WindowControls />
      </div>

      <section className="flex w-full max-w-lg flex-col gap-5 rounded-xl border border-border-subtle bg-card p-6">
        <div className="flex items-center gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-destructive-surface text-destructive-surface-foreground">
            <AlertTriangle className="size-4" aria-hidden="true" />
          </div>
          <h1 className="text-xl font-semibold text-foreground">
            {t("renderError.title")}
          </h1>
        </div>

        <p className="m-0 text-base leading-relaxed text-muted-foreground">
          {t("renderError.description")}
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="app-error-copy-details-button"
            onClick={handleCopyErrorDetails}
            className="gap-1.5"
          >
            {copied ? <Check className="text-success" /> : <Copy />}
            <span>
              {copied
                ? t("renderError.errorDetailsCopied")
                : t("renderError.copyErrorDetails")}
            </span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="app-error-export-diagnostics-button"
            disabled={isExporting}
            onClick={() => void handleExportDiagnostics()}
            className="gap-1.5"
          >
            {isExporting ? (
              <AppSpinner data-icon="inline-start" />
            ) : (
              <FileArchive />
            )}
            <span>
              {isExporting
                ? t("diagnostics.savingAction")
                : t("renderError.exportDiagnostics")}
            </span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="app-error-report-issue-button"
            onClick={() => openBugReport()}
            className="gap-1.5 text-muted-foreground hover:text-foreground"
          >
            <Bug />
            <span>{t("renderError.reportIssue")}</span>
          </Button>
        </div>

        <AppErrorExportFeedback exportPhase={exportPhase} />

        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => window.location.reload()}
          >
            {t("renderError.reloadWindow")}
          </Button>
          <Button
            type="button"
            onClick={() => {
              resetErrorBoundary();
            }}
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            {t("renderError.retry")}
          </Button>
        </div>
      </section>
    </main>
  );
}
