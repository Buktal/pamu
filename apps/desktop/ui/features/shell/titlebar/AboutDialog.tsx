/**
 * Renders the compact About dialog reachable from the title bar Help menu or macOS menu.
 * Surfaces version copy, update check/status, release notes/feedback links, and a jump to Settings -> About.
 */

import {
  DEFAULT_RELEASES_PAGE_URL,
  type DesktopUpdateState,
  type HostInfo,
} from "@pamu/contracts";
import { Bug, ExternalLink, RefreshCw, Settings } from "lucide-react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { BrandBadge } from "@/components/shell-chrome";
import { Dialog } from "@/components/ui/dialog";
import { Separator } from "@/components/ui/separator";
import { VersionCopyButton } from "@/components/VersionCopyButton";
import {
  resolveTargetUpdateVersion,
  useUpdaterStore,
} from "@/features/settings/updater";
import {
  appToast,
  openBugReport,
  useDialogStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";

// Renders the concise update status label and primary action trigger inside AboutDialogBody.
function AboutUpdateActionRow({
  updateState,
  actionPending,
  onCheckForUpdates,
  onOpenUpdateDialog,
}: {
  updateState: DesktopUpdateState;
  actionPending: boolean;
  onCheckForUpdates: () => void;
  onOpenUpdateDialog: () => void;
}) {
  const { t } = useTranslation();
  const targetVersion = resolveTargetUpdateVersion(updateState);
  const hasActiveUpdate =
    updateState.status === "available" ||
    updateState.status === "downloading" ||
    updateState.status === "downloaded";
  const checking = updateState.status === "checking" || actionPending;

  return (
    <div className="flex items-center justify-between gap-4">
      <span className="text-sm text-muted-foreground">
        {t("about.updatesLabel")}
      </span>
      <div className="flex items-center gap-2">
        {updateState.status === "up-to-date" && (
          <span className="text-sm text-subtle-foreground">
            {t("about.upToDate")}
          </span>
        )}
        {updateState.status === "error" && (
          <span className="text-sm text-destructive-surface-foreground">
            {t("about.updateCheckFailed")}
          </span>
        )}
        {hasActiveUpdate && targetVersion ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="about-dialog-view-update-button"
            onClick={onOpenUpdateDialog}
          >
            {t("about.viewUpdateAction", { version: targetVersion })}
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={checking || updateState.status === "disabled"}
            data-testid="about-dialog-check-updates-button"
            onClick={onCheckForUpdates}
          >
            {checking ? (
              <AppSpinner data-icon="inline-start" />
            ) : (
              <RefreshCw data-icon="inline-start" />
            )}
            {checking ? t("about.checkingUpdates") : t("about.checkForUpdates")}
          </Button>
        )}
      </div>
    </div>
  );
}

// Pure dialog body shared between AboutDialog and static-markup tests.
export function AboutDialogBody({
  hostInfo,
  updateState,
  actionPending = false,
  onCheckForUpdates,
  onOpenUpdateDialog,
  onOpenReleases,
  onReportBug,
  onClose,
  onMoreSettings,
}: {
  hostInfo: HostInfo;
  updateState: DesktopUpdateState;
  actionPending?: boolean;
  onCheckForUpdates: () => void;
  onOpenUpdateDialog: () => void;
  onOpenReleases: () => void;
  onReportBug: () => void;
  onClose: () => void;
  onMoreSettings: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <AppDialogHeader>
        <AppDialogTitle className="flex items-center gap-2.5">
          <BrandBadge className="size-6" />
          <span>{t("about.title")}</span>
        </AppDialogTitle>
        <AppDialogDescription>{t("about.description")}</AppDialogDescription>
      </AppDialogHeader>

      <div className="flex flex-col gap-3 py-1">
        <div className="flex items-center justify-between gap-4">
          <span className="text-sm text-muted-foreground">
            {t("settings.versionLabel")}
          </span>
          <VersionCopyButton
            version={hostInfo.version}
            testId="about-dialog-copy-version-button"
          />
        </div>

        <Separator />

        <AboutUpdateActionRow
          updateState={updateState}
          actionPending={actionPending}
          onCheckForUpdates={onCheckForUpdates}
          onOpenUpdateDialog={onOpenUpdateDialog}
        />

        <Separator />

        <div className="flex items-center justify-between gap-4">
          <span className="text-sm text-muted-foreground">
            {t("about.linksLabel")}
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="about-dialog-releases-button"
              onClick={onOpenReleases}
            >
              <ExternalLink data-icon="inline-start" />
              {t("about.releasesAction")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="about-dialog-report-bug-button"
              onClick={onReportBug}
            >
              <Bug data-icon="inline-start" />
              {t("about.reportBugAction")}
            </Button>
          </div>
        </div>
      </div>

      <AppDialogFooter className="gap-2 sm:justify-between">
        <Button type="button" variant="outline" onClick={onClose}>
          {t("about.close")}
        </Button>
        <Button
          type="button"
          variant="outline"
          data-testid="about-dialog-more-settings-button"
          onClick={onMoreSettings}
        >
          <Settings data-icon="inline-start" />
          {t("about.moreSettings")}
        </Button>
      </AppDialogFooter>
    </>
  );
}

// Slim modal presenting version info, update checks, release/feedback links, and Settings -> About navigation.
export function AboutDialog() {
  const open = useDialogStore((state) => state.aboutOpen);
  const setAboutOpen = useDialogStore((state) => state.setAboutOpen);
  const setSettingsSection = useNavigationStore(
    (state) => state.setSettingsSection,
  );
  const hostInfo = useSettingsStore((state) => state.hostInfo);
  const updateState = useUpdaterStore((state) => state.state);
  const actionPending = useUpdaterStore((state) => state.actionPending);
  const checkForUpdates = useUpdaterStore((state) => state.checkForUpdates);
  const setUpdateDialogOpen = useUpdaterStore((state) => state.setDialogOpen);

  return (
    <Dialog open={open} onOpenChange={setAboutOpen}>
      <AppDialogContent className="sm:max-w-md">
        <AboutDialogBody
          hostInfo={hostInfo}
          updateState={updateState}
          actionPending={actionPending}
          onCheckForUpdates={() => void checkForUpdates()}
          onOpenUpdateDialog={() => {
            setAboutOpen(false);
            setUpdateDialogOpen(true);
          }}
          onOpenReleases={() =>
            void openExternalUrl(DEFAULT_RELEASES_PAGE_URL).catch((error) => {
              appToast.errorFromUnknown(error, "errors.openDocsFailed");
            })
          }
          onReportBug={() => openBugReport()}
          onClose={() => setAboutOpen(false)}
          onMoreSettings={() => {
            setAboutOpen(false);
            setSettingsSection("about");
          }}
        />
      </AppDialogContent>
    </Dialog>
  );
}
