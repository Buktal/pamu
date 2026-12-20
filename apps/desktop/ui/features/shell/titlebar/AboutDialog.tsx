/**
 * Renders the compact About and Diagnostics dialog reachable from the title bar Help menu or macOS menu.
 * Follows DESIGN.md's registered rounded-2xl exception for top-level dialog shells.
 */

import type { HostInfo } from "@pamu/contracts";
import { Bug, FileArchive, FolderOpen, Settings } from "lucide-react";
import { useTranslation } from "react-i18next";
import { BrandBadge } from "@/components/BrandMark";
import { Button } from "@/components/Button";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { Dialog, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Separator } from "@/components/ui/separator";
import { VersionCopyButton } from "@/components/VersionCopyButton";
import { openBugReport } from "@/features/shell/diagnostics/bugReportAction";
import { useDialogStore, useNavigationStore, useSettingsStore } from "@/state";

// Renders the footer action row inside AboutDialogBody (Open Log Directory, Export Bundle, Go to Settings).
function AboutDialogFooterActions({
  hasLogDir,
  onOpenLogDir,
  onExportDiagnosticBundle,
  onGoToSettings,
}: {
  hasLogDir: boolean;
  onOpenLogDir: () => void;
  onExportDiagnosticBundle: () => void;
  onGoToSettings: () => void;
}) {
  const { t } = useTranslation();

  return (
    <DialogFooter className="gap-2">
      <Button
        type="button"
        variant="outline"
        disabled={!hasLogDir}
        onClick={onOpenLogDir}
      >
        <FolderOpen data-icon="inline-start" />
        {t("settings.openLogDir")}
      </Button>
      <Button
        type="button"
        variant="outline"
        data-testid="about-dialog-export-diagnostic-bundle-button"
        onClick={onExportDiagnosticBundle}
      >
        <FileArchive data-icon="inline-start" />
        {t("about.exportDiagnosticBundle")}
      </Button>
      <Button type="button" onClick={onGoToSettings}>
        <Settings data-icon="inline-start" />
        {t("about.goToSettings")}
      </Button>
    </DialogFooter>
  );
}

// Pure dialog body shared between AboutDialog and static-markup tests.
export function AboutDialogBody({
  hostInfo,
  onOpenLogDir,
  onExportDiagnosticBundle,
  onReportBug,
  onGoToSettings,
}: {
  hostInfo: HostInfo;
  onOpenLogDir: () => void;
  onExportDiagnosticBundle: () => void;
  onReportBug: () => void;
  onGoToSettings: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <DialogHeader>
        <AppDialogTitle className="flex items-center gap-2.5">
          <BrandBadge className="size-6" />
          <span>{t("about.title")}</span>
        </AppDialogTitle>
        <AppDialogDescription>{t("about.description")}</AppDialogDescription>
      </DialogHeader>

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

        <div className="flex flex-col gap-1">
          <span className="text-sm text-muted-foreground">
            {t("settings.logDirLabel")}
          </span>
          <span
            title={hostInfo.logDir ?? undefined}
            className="truncate font-mono text-sm text-foreground"
          >
            {hostInfo.logDir ?? t("settings.logDirUnavailable")}
          </span>
        </div>

        <Separator />

        <div className="flex items-center justify-between gap-4">
          <span className="text-sm text-muted-foreground">
            {t("settings.feedbackLabel")}
          </span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="about-dialog-report-bug-button"
            onClick={onReportBug}
          >
            <Bug data-icon="inline-start" />
            {t("about.reportBugAction")}
          </Button>
        </div>
      </div>

      <AboutDialogFooterActions
        hasLogDir={Boolean(hostInfo.logDir)}
        onOpenLogDir={onOpenLogDir}
        onExportDiagnosticBundle={onExportDiagnosticBundle}
        onGoToSettings={onGoToSettings}
      />
    </>
  );
}

// Modal presenting version info, feedback access, and direct access to the local diagnostic log directory.
export function AboutDialog() {
  const open = useDialogStore((state) => state.aboutOpen);
  const setAboutOpen = useDialogStore((state) => state.setAboutOpen);
  const setDiagnosticBundleOpen = useDialogStore(
    (state) => state.setDiagnosticBundleOpen,
  );
  const setActiveView = useNavigationStore((state) => state.setActiveView);
  const hostInfo = useSettingsStore((state) => state.hostInfo);
  const openLogDir = useSettingsStore((state) => state.openLogDir);

  return (
    <Dialog open={open} onOpenChange={setAboutOpen}>
      <AppDialogContent className="sm:max-w-md">
        <AboutDialogBody
          hostInfo={hostInfo}
          onOpenLogDir={() => void openLogDir()}
          onExportDiagnosticBundle={() => {
            setAboutOpen(false);
            setDiagnosticBundleOpen(true);
          }}
          onReportBug={() => openBugReport()}
          onGoToSettings={() => {
            setAboutOpen(false);
            setActiveView("settings");
          }}
        />
      </AppDialogContent>
    </Dialog>
  );
}
