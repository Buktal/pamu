/**
 * TitleBar Help dropdown menu aggregating documentation, GitHub feedback links,
 * offline diagnostics export, update checks, local log folder access, and the About dialog.
 */

import type { DesktopUpdateStatus } from "@pamu/contracts";
import {
  BookOpen,
  Bug,
  FileArchive,
  FolderOpen,
  HelpCircle,
  Info,
  Lightbulb,
  RefreshCw,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useUpdaterStore } from "@/features/settings/updater/updaterStore";
import {
  PAMU_DISCUSSIONS_IDEAS_URL,
  PAMU_INSTALL_GUIDE_URL,
} from "@/lib/feedbackLinks";
import {
  appToast,
  openBugReport,
  useDialogStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";

export type HelpMenuUpdateAction =
  "open-update-dialog" | "check-and-open-about" | "open-about-only";

export interface TitleBarHelpMenuProps {
  hasLogDir: boolean;
  onOpenInstallGuide: () => void;
  onReportBug: () => void;
  onOpenFeatureIdeas: () => void;
  onExportDiagnosticBundle: () => void;
  onCheckForUpdates: () => void;
  onOpenLogDir: () => void;
  onOpenAbout: () => void;
  side?: "top" | "bottom";
  triggerSize?: "icon-md" | "icon-lg";
  triggerClassName?: string;
  testId?: string;
}

export interface TitleBarHelpMenuTriggerOptions {
  side?: "top" | "bottom";
  triggerSize?: "icon-md" | "icon-lg";
  triggerClassName?: string;
  testId?: string;
}

// Determines how the Help menu's "Check for Updates" entry reacts to the current updater status.
export function resolveHelpMenuUpdateAction(
  status: DesktopUpdateStatus,
): HelpMenuUpdateAction {
  if (
    status === "available" ||
    status === "downloading" ||
    status === "downloaded" ||
    status === "preparing" ||
    status === "installing"
  ) {
    return "open-update-dialog";
  }
  if (status === "checking" || status === "disabled") {
    return "open-about-only";
  }
  return "check-and-open-about";
}

// Pure grouped dropdown menu items shared between TitleBarHelpMenuView and static-markup tests.
export function TitleBarHelpMenuItems({
  hasLogDir,
  onOpenInstallGuide,
  onReportBug,
  onOpenFeatureIdeas,
  onExportDiagnosticBundle,
  onCheckForUpdates,
  onOpenLogDir,
  onOpenAbout,
}: TitleBarHelpMenuProps) {
  const { t } = useTranslation();

  return (
    <>
      <DropdownMenuGroup>
        <AppDropdownMenuItem
          data-testid="help-menu-install-guide"
          onClick={onOpenInstallGuide}
          className="gap-2 px-2 py-1.5"
        >
          <BookOpen className="size-3.5 text-muted-foreground" />
          <span>{t("titlebar.helpMenuGuide")}</span>
        </AppDropdownMenuItem>
        <AppDropdownMenuItem
          data-testid="help-menu-report-bug"
          onClick={onReportBug}
          className="gap-2 px-2 py-1.5"
        >
          <Bug className="size-3.5 text-muted-foreground" />
          <span>{t("titlebar.helpMenuReportBug")}</span>
        </AppDropdownMenuItem>
        <AppDropdownMenuItem
          data-testid="help-menu-feature-ideas"
          onClick={onOpenFeatureIdeas}
          className="gap-2 px-2 py-1.5"
        >
          <Lightbulb className="size-3.5 text-muted-foreground" />
          <span>{t("titlebar.helpMenuFeatureIdeas")}</span>
        </AppDropdownMenuItem>
      </DropdownMenuGroup>

      <DropdownMenuSeparator />

      <DropdownMenuGroup>
        <AppDropdownMenuItem
          data-testid="help-menu-export-diagnostics"
          onClick={onExportDiagnosticBundle}
          className="gap-2 px-2 py-1.5"
        >
          <FileArchive className="size-3.5 text-muted-foreground" />
          <span>{t("titlebar.helpMenuExportDiagnostics")}</span>
        </AppDropdownMenuItem>
        <AppDropdownMenuItem
          data-testid="help-menu-open-log-dir"
          disabled={!hasLogDir}
          onClick={onOpenLogDir}
          className="gap-2 px-2 py-1.5"
        >
          <FolderOpen className="size-3.5 text-muted-foreground" />
          <span>{t("titlebar.helpMenuOpenLogDir")}</span>
        </AppDropdownMenuItem>
      </DropdownMenuGroup>

      <DropdownMenuSeparator />

      <DropdownMenuGroup>
        <AppDropdownMenuItem
          data-testid="help-menu-check-updates"
          onClick={onCheckForUpdates}
          className="gap-2 px-2 py-1.5"
        >
          <RefreshCw className="size-3.5 text-muted-foreground" />
          <span>{t("titlebar.helpMenuCheckUpdates")}</span>
        </AppDropdownMenuItem>
        <AppDropdownMenuItem
          data-testid="help-menu-about"
          onClick={onOpenAbout}
          className="gap-2 px-2 py-1.5"
        >
          <Info className="size-3.5 text-muted-foreground" />
          <span>{t("titlebar.helpMenuAbout")}</span>
        </AppDropdownMenuItem>
      </DropdownMenuGroup>
    </>
  );
}

// Pure presentational Help dropdown menu exported for SSR static-markup tests and TitleBarHelpMenu.
export function TitleBarHelpMenuView(props: TitleBarHelpMenuProps) {
  const { t } = useTranslation();
  const {
    side = "bottom",
    triggerSize = "icon-md",
    triggerClassName,
    testId = "titlebar-help-menu-trigger",
  } = props;

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  data-testid={testId}
                  variant="ghost"
                  size={triggerSize}
                  aria-label={t("titlebar.help")}
                  className={
                    triggerClassName ??
                    "text-foreground hover:bg-hover hover:text-foreground"
                  }
                />
              }
            />
          }
        >
          <HelpCircle />
        </TooltipTrigger>
        <AppTooltipContent side={side}>
          <span className="text-sm">{t("titlebar.help")}</span>
        </AppTooltipContent>
      </Tooltip>

      <AppDropdownMenuContent
        align="end"
        side={side}
        sideOffset={side === "top" ? 6 : 4}
        className="min-w-52 w-max"
      >
        <TitleBarHelpMenuItems {...props} />
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}

// Store-connected Help dropdown mounted in the sidebar footer or Home TitleBar utility cluster.
export function TitleBarHelpMenu({
  side,
  triggerSize,
  triggerClassName,
  testId,
}: TitleBarHelpMenuTriggerOptions = {}) {
  const hostInfo = useSettingsStore((state) => state.hostInfo);
  const setAboutOpen = useDialogStore((state) => state.setAboutOpen);
  const setDiagnosticBundleOpen = useDialogStore(
    (state) => state.setDiagnosticBundleOpen,
  );
  const setSettingsSection = useNavigationStore(
    (state) => state.setSettingsSection,
  );
  const openLogDir = useSettingsStore((state) => state.openLogDir);
  const updateState = useUpdaterStore((state) => state.state);
  const checkForUpdates = useUpdaterStore((state) => state.checkForUpdates);
  const setUpdateDialogOpen = useUpdaterStore((state) => state.setDialogOpen);

  const handleCheckForUpdates = () => {
    const action = resolveHelpMenuUpdateAction(updateState.status);
    if (action === "open-update-dialog") {
      setUpdateDialogOpen(true);
      return;
    }
    setSettingsSection("about");
    if (action === "check-and-open-about") {
      void checkForUpdates();
    }
  };

  return (
    <TitleBarHelpMenuView
      hasLogDir={Boolean(hostInfo.logDir)}
      side={side}
      triggerSize={triggerSize}
      triggerClassName={triggerClassName}
      testId={testId}
      onOpenInstallGuide={() =>
        void openExternalUrl(PAMU_INSTALL_GUIDE_URL).catch((error) => {
          appToast.errorFromUnknown(error, "errors.openExternalUrlFailed");
        })
      }
      onReportBug={() => openBugReport()}
      onOpenFeatureIdeas={() =>
        void openExternalUrl(PAMU_DISCUSSIONS_IDEAS_URL).catch((error) => {
          appToast.errorFromUnknown(error, "errors.openExternalUrlFailed");
        })
      }
      onExportDiagnosticBundle={() => setDiagnosticBundleOpen(true)}
      onCheckForUpdates={handleCheckForUpdates}
      onOpenLogDir={() => void openLogDir()}
      onOpenAbout={() => setAboutOpen(true)}
    />
  );
}
