/**
 * Top-of-canvas storage quota notice banner for 85% warning and 100% read-only enforcement.
 * Warning is non-blocking and dismissible; Exceeded stays persistent with cleanup and export shortcuts.
 */

import type { Thread } from "@pamu/contracts";
import { AlertCircle, AlertTriangle, ArrowRight, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { ThreadExportMenu } from "@/features/threads";
import { useNavigationStore } from "@/state";
import { computeStorageUsagePercent, formatStorageBytes } from "./storageUtils";
import { useStorageQuota } from "./useStorageQuota";

interface StorageQuotaBannerProps {
  activeThread: Thread | null;
}

// Displays a gentle 85% warning banner or persistent 100% read-only banner across the main workspace canvas.
export function StorageQuotaBanner({ activeThread }: StorageQuotaBannerProps) {
  const { t } = useTranslation();
  const activeView = useNavigationStore((state) => state.activeView);
  const settingsSection = useNavigationStore((state) => state.settingsSection);
  const openArchiveSettings = useNavigationStore(
    (state) => state.openArchiveSettings,
  );
  const { status } = useStorageQuota();
  const [warningDismissed, setWarningDismissed] = useState(false);

  const level = status?.level ?? "normal";

  // Reset warning dismissal whenever usage drops back to normal or escalates to exceeded.
  useEffect(() => {
    if (level !== "warning") {
      setWarningDismissed(false);
    }
  }, [level]);

  // Avoid duplicating the full StorageQuotaCard already visible on Settings -> Archive Management.
  if (activeView === "settings" && settingsSection === "archive") {
    return null;
  }
  if (!status || level === "normal") {
    return null;
  }
  if (level === "warning" && warningDismissed) {
    return null;
  }

  const isExceeded = status.readOnly || level === "exceeded";
  const percent = computeStorageUsagePercent(status).toFixed(1);
  const used = formatStorageBytes(status.usedBytes);
  const limit = formatStorageBytes(status.limitBytes);

  return (
    <div
      data-testid="storage-quota-banner"
      data-quota-level={level}
      className="shrink-0 px-6 pt-2.5"
    >
      <StatusAlert
        tone={isExceeded ? "destructive" : "warning"}
        role={isExceeded ? "alert" : "status"}
        icon={isExceeded ? <AlertCircle /> : <AlertTriangle />}
        title={
          isExceeded
            ? t("storage.bannerExceededTitle")
            : t("storage.bannerWarningTitle", { percent })
        }
        description={
          isExceeded
            ? t("storage.bannerExceededDescription", { used, limit })
            : t("storage.bannerWarningDescription", { used, limit })
        }
        className="mx-auto w-full max-w-4xl items-center rounded-xl px-4 py-2.5"
        action={
          <>
            {isExceeded && activeThread && (
              <ThreadExportMenu
                thread={activeThread}
                label={t("export.exportCurrentSession")}
                buttonVariant="outline"
                testId="quota-banner-export"
              />
            )}

            <Button
              type="button"
              data-testid="quota-banner-cleanup"
              size="sm"
              variant="secondary"
              onClick={openArchiveSettings}
              className="gap-1.5"
            >
              <span>{t("storage.goToCleanupAction")}</span>
              <ArrowRight />
            </Button>

            {!isExceeded && (
              <Button
                type="button"
                data-testid="quota-banner-dismiss"
                variant="ghost"
                size="icon-xs"
                aria-label={t("errors.dismiss")}
                onClick={() => setWarningDismissed(true)}
                className="text-warning-surface-foreground hover:text-warning-surface-foreground"
              >
                <X />
              </Button>
            )}
          </>
        }
      />
    </div>
  );
}
