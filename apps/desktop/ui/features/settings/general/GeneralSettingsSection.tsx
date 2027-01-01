/**
 * Settings -> General page: single-topic cards ordered by usage frequency and domain:
 * language, default terminal, network proxy, desktop tray behavior,
 * worktree storage directory, and update preferences.
 */

import type { LanguagePreference } from "@pamu/contracts";
import { useTranslation } from "react-i18next";
import { AppSelect } from "@/components/FormField";
import {
  matchesSettingsRowSearch,
  SettingsCard,
  SettingsPageHeader,
  SettingsRow,
} from "@/components/SettingsLayout";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { useNavigationStore, useSettingsStore } from "@/state";
import { OutboundProxySettingRow } from "./OutboundProxySettingRow";
import { TerminalShellSettingRow } from "./TerminalShellSettingRow";
import { WorktreesDirectorySettingRow } from "./WorktreesDirectorySettingRow";

// Renders the General settings section (language, default terminal, proxy, tray, worktrees, updates).
export function GeneralSettingsSection() {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const language = useSettingsStore((state) => state.settings.language);
  const closeToTray = useSettingsStore((state) => state.settings.closeToTray);
  const autoCheckUpdates = useSettingsStore(
    (state) => state.settings.autoCheckUpdates,
  );
  const autoDownloadUpdates = useSettingsStore(
    (state) => state.settings.autoDownloadUpdates,
  );
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const setLanguage = useSettingsStore((state) => state.setLanguage);
  const setCloseToTray = useSettingsStore((state) => state.setCloseToTray);
  const setAutoCheckUpdates = useSettingsStore(
    (state) => state.setAutoCheckUpdates,
  );
  const setAutoDownloadUpdates = useSettingsStore(
    (state) => state.setAutoDownloadUpdates,
  );

  const languageOptions: { value: LanguagePreference; label: string }[] = [
    { value: "system", label: t("settings.languageSystem") },
    { value: "zh-cn", label: t("settings.languageZh") },
    { value: "en-us", label: t("settings.languageEn") },
  ];

  return (
    <>
      <SettingsPageHeader title={t("settings.generalTitle")} />

      <div className="flex flex-col gap-4">
        <SettingsCard>
          <SettingsRow
            label={t("settings.languageLabel")}
            description={t("settings.languageDescription")}
            highlighted={matchesSettingsRowSearch(settingsSearch, [
              t("settings.languageLabel"),
              "language",
              "locale",
              "语言",
            ])}
            control={
              <AppSelect
                value={language}
                onValueChange={(next) => void setLanguage(next)}
                options={languageOptions}
                ariaLabel={t("settings.languageLabel")}
                testId="language-setting-control"
              />
            }
          />
        </SettingsCard>

        <SettingsCard>
          <TerminalShellSettingRow />
        </SettingsCard>

        <SettingsCard>
          <OutboundProxySettingRow />
        </SettingsCard>

        {platform !== "macos" && (
          <SettingsCard>
            <SettingsRow
              testId="close-to-tray-setting-row"
              label={t("settings.general.closeToTray.label")}
              description={t("settings.general.closeToTray.description")}
              controlWidth="auto"
              highlighted={matchesSettingsRowSearch(settingsSearch, [
                t("settings.general.closeToTray.label"),
                "tray",
                "托盘",
              ])}
              control={
                <ToggleSwitch
                  checked={closeToTray}
                  onCheckedChange={(checked) => void setCloseToTray(checked)}
                  ariaLabel={t("settings.general.closeToTray.label")}
                  testId="close-to-tray-toggle"
                />
              }
            />
          </SettingsCard>
        )}

        <SettingsCard>
          <WorktreesDirectorySettingRow />
        </SettingsCard>

        <SettingsCard
          title={t("settings.updatesSectionTitle")}
          testId="general-updates-card"
        >
          <SettingsRow
            label={t("settings.autoCheckUpdatesLabel")}
            description={t("settings.autoCheckUpdatesHint")}
            controlWidth="auto"
            highlighted={matchesSettingsRowSearch(settingsSearch, [
              t("settings.autoCheckUpdatesLabel"),
              "update",
              "updates",
              "auto-update",
              "更新",
              "自动检查",
              "自动更新",
            ])}
            control={
              <ToggleSwitch
                testId="auto-check-updates-switch"
                ariaLabel={t("settings.autoCheckUpdatesLabel")}
                checked={autoCheckUpdates}
                onCheckedChange={(enabled) => void setAutoCheckUpdates(enabled)}
              />
            }
          />
          <SettingsRow
            label={t("settings.autoDownloadUpdatesLabel")}
            description={t("settings.autoDownloadUpdatesHint")}
            controlWidth="auto"
            highlighted={matchesSettingsRowSearch(settingsSearch, [
              t("settings.autoDownloadUpdatesLabel"),
              "update",
              "updates",
              "download",
              "自动下载",
              "更新",
            ])}
            control={
              <ToggleSwitch
                testId="auto-download-updates-switch"
                ariaLabel={t("settings.autoDownloadUpdatesLabel")}
                checked={autoCheckUpdates && autoDownloadUpdates}
                disabled={!autoCheckUpdates}
                onCheckedChange={(enabled) =>
                  void setAutoDownloadUpdates(enabled)
                }
              />
            }
          />
        </SettingsCard>
      </div>
    </>
  );
}
