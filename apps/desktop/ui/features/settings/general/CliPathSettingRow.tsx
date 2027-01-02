/**
 * Renders the admin-free user-level `pamu` CLI `PATH` registration row inside Settings -> General.
 * Follows DESIGN.md: flat single row, outline CTA (preserving one primary button per screen),
 * zero healthy-state diagnostic dumps, and inline warnings strictly for external `pamu` conflicts,
 * missing Unix shell `PATH` entries, or actionable errors.
 */

import type { CliPathStatus } from "@pamu/contracts";
import { cn } from "cn";
import { AlertTriangle, Check, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  matchesSettingsRowSearch,
  SettingsRow,
} from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { useCopyFeedback } from "@/lib/clipboard";
import { useNavigationStore } from "@/state";
import { type CliPathActionNotice, useCliPathSetting } from "./cliPathSetting";

export interface CliPathSettingRowViewProps {
  status: CliPathStatus | null;
  loading: boolean;
  busy: boolean;
  notice: CliPathActionNotice;
  error: string | null;
  highlighted?: boolean;
  onInstall: () => Promise<void>;
  onUninstall: () => Promise<void>;
  onRetry: () => void;
}

// Pure presentational row for user-level `pamu` CLI `PATH` setup inside Settings -> General.
export function CliPathSettingRowView({
  status,
  loading,
  busy,
  notice,
  error,
  highlighted = false,
  onInstall,
  onUninstall,
  onRetry,
}: CliPathSettingRowViewProps) {
  const { t } = useTranslation();
  const [hintCopied, copyHint] = useCopyFeedback();

  const conflictPath = status?.conflictPath ?? null;
  const shellHint =
    status && status.state !== "not_installed" && !status.onPath
      ? status.shellPathHint
      : null;
  const showExtras =
    conflictPath !== null ||
    shellHint !== null ||
    error !== null ||
    notice !== null;

  const control =
    status?.state === "installed_external" ? (
      <span
        data-testid="cli-path-external-label"
        className="text-sm text-muted-foreground"
      >
        {t("settings.general.cliPath.externalLabel")}
      </span>
    ) : status?.state === "installed_managed" ? (
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="cli-path-uninstall-button"
        disabled={busy || loading}
        onClick={() => void onUninstall()}
      >
        {busy && <AppSpinner data-icon="inline-start" />}
        {t("settings.general.cliPath.uninstallAction")}
      </Button>
    ) : (
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="cli-path-install-button"
        disabled={busy || loading}
        onClick={() => void onInstall()}
      >
        {busy && <AppSpinner data-icon="inline-start" />}
        {t("settings.general.cliPath.installAction")}
      </Button>
    );

  return (
    <div
      data-testid="settings-cli-path-row"
      data-highlighted={highlighted ? "true" : undefined}
      className={cn("transition-colors", highlighted && "bg-selected")}
    >
      <SettingsRow
        label={t("settings.general.cliPath.label")}
        description={t("settings.general.cliPath.description")}
        controlWidth="auto"
        control={control}
      />

      {showExtras && (
        <div className="flex flex-col gap-2 px-4 pb-3">
          {conflictPath !== null && (
            <StatusAlert
              tone="warning"
              density="compact"
              data-testid="cli-path-conflict-alert"
              icon={<AlertTriangle />}
              title={t("settings.general.cliPath.conflictTitle")}
              description={t("settings.general.cliPath.conflictDescription", {
                path: conflictPath,
              })}
            />
          )}

          {conflictPath === null && shellHint !== null && (
            <StatusAlert
              tone="warning"
              density="compact"
              data-testid="cli-path-shell-hint-alert"
              icon={<AlertTriangle />}
              title={t("settings.general.cliPath.shellHintTitle")}
              description={
                <span className="flex flex-col gap-1.5">
                  <span>
                    {t("settings.general.cliPath.shellHintDescription")}
                  </span>
                  <code className="block overflow-x-auto rounded-md bg-surface-recessed px-2.5 py-1.5 font-mono text-xs text-foreground select-text">
                    {shellHint}
                  </code>
                </span>
              }
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="cli-path-copy-hint-button"
                  onClick={() => void copyHint(shellHint)}
                >
                  {hintCopied ? (
                    <Check data-icon="inline-start" className="text-success" />
                  ) : (
                    <Copy data-icon="inline-start" />
                  )}
                  {hintCopied
                    ? t("settings.general.cliPath.copiedAction")
                    : t("settings.general.cliPath.copyHintAction")}
                </Button>
              }
            />
          )}

          {error !== null && (
            <StatusAlert
              tone="destructive"
              density="compact"
              data-testid="cli-path-error-alert"
              icon={<AlertTriangle />}
              description={error}
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onRetry}
                >
                  {t("common.retry")}
                </Button>
              }
            />
          )}

          {notice !== null && error === null && (
            <p
              data-testid="cli-path-notice"
              role="status"
              className="inline-flex items-center gap-1.5 text-sm text-success-surface-foreground"
            >
              <Check className="size-3.5 shrink-0" />
              <span>
                {notice === "installed"
                  ? t("settings.general.cliPath.installedNotice")
                  : t("settings.general.cliPath.uninstalledNotice")}
              </span>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// Stateful Settings -> General row binding `useCliPathSetting` and settings search highlighting.
export function CliPathSettingRow() {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const controller = useCliPathSetting();

  return (
    <CliPathSettingRowView
      status={controller.status}
      loading={controller.loading}
      busy={controller.busy}
      notice={controller.notice}
      error={controller.error}
      highlighted={matchesSettingsRowSearch(settingsSearch, [
        t("settings.general.cliPath.label"),
        "cli",
        "path",
        "pamu",
        "command line",
        "terminal",
        "命令行",
        "环境变量",
        "终端",
      ])}
      onInstall={controller.onInstall}
      onUninstall={controller.onUninstall}
      onRetry={controller.onRetry}
    />
  );
}
