/**
 * Persistent top-of-canvas alert banner surfaced whenever runtime SQLite writes encounter
 * physical disk exhaustion (`SQLITE_FULL` / `ENOSPC`), distinct from Pamu's 1 GiB history quota.
 */
import { AlertOctagon, ArrowRight, Download, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { exportDatabaseSnapshot } from "@/agent/shell";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { extractErrorMessage } from "@/i18n";
import { useNavigationStore } from "@/state";
import { formatStorageBytes } from "./storageUtils";
import { useRuntimeDiskFull } from "./useRuntimeDiskFull";

// Renders a non-dismissible physical disk-full degradation banner with snapshot export and retry controls.
export function RuntimeDiskFullBanner() {
  const { t } = useTranslation();
  const openDataBackupSettings = useNavigationStore(
    (state) => state.openDataBackupSettings,
  );
  const { status, isDiskFull, isRetrying, retryCheck } = useRuntimeDiskFull();
  const [exporting, setExporting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  if (!isDiskFull || !status) {
    return null;
  }

  const handleRetry = async () => {
    setFeedback(null);
    try {
      const next = await retryCheck();
      if (next.diskFull) {
        setFeedback(t("diskFull.stillFullNotice"));
      }
    } catch {
      setFeedback(t("diskFull.stillFullNotice"));
    }
  };

  const handleExport = async () => {
    setExporting(true);
    setFeedback(null);
    try {
      const result = await exportDatabaseSnapshot();
      if (result.saved) {
        setFeedback(
          t("dataBackup.snapshotExportedNotice", {
            size: formatStorageBytes(result.bytesWritten),
          }),
        );
      }
    } catch (error) {
      setFeedback(extractErrorMessage(error));
    } finally {
      setExporting(false);
    }
  };

  const availableText =
    status.availableBytes !== null
      ? t("diskFull.bannerAvailableMeta", {
          available: formatStorageBytes(status.availableBytes),
        })
      : null;

  return (
    <div
      data-testid="runtime-disk-full-banner"
      className="shrink-0 px-6 pt-2.5"
    >
      <StatusAlert
        tone="destructive"
        role="alert"
        icon={<AlertOctagon />}
        title={t("diskFull.bannerTitle")}
        description={
          <span className="flex flex-col gap-0.5">
            <span>{status.message ?? t("diskFull.bannerDescription")}</span>
            {availableText && (
              <span className="font-mono text-ui-xs tabular-nums">
                {availableText}
              </span>
            )}
            {feedback && <span className="text-ui-xs">{feedback}</span>}
          </span>
        }
        className="mx-auto w-full max-w-4xl items-center rounded-xl px-4 py-2.5"
        action={
          <>
            <Button
              type="button"
              data-testid="disk-full-export-snapshot"
              size="sm"
              variant="outline"
              disabled={exporting}
              onClick={() => void handleExport()}
            >
              <Download data-icon="inline-start" />
              {t("diskFull.exportSnapshot")}
            </Button>
            <Button
              type="button"
              data-testid="disk-full-open-data-backup"
              size="sm"
              variant="secondary"
              onClick={openDataBackupSettings}
            >
              <span>{t("diskFull.goToDataBackup")}</span>
              <ArrowRight data-icon="inline-end" />
            </Button>
            <Button
              type="button"
              data-testid="disk-full-retry-check"
              size="sm"
              variant="secondary"
              disabled={isRetrying}
              onClick={() => void handleRetry()}
            >
              <RefreshCw data-icon="inline-start" />
              {isRetrying ? t("diskFull.retrying") : t("diskFull.retryCheck")}
            </Button>
          </>
        }
      />
    </div>
  );
}
