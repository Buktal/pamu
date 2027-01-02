/**
 * Settings -> General page: single-topic cards ordered by usage frequency and domain:
 * language, default terminal, network proxy, desktop tray behavior,
 * and worktree storage directory.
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
import { CliPathSettingRow } from "./CliPathSettingRow";
import { OutboundProxyCaCertRow } from "./OutboundProxyCaCertRow";
import { OutboundProxySettingRow } from "./OutboundProxySettingRow";
import { TerminalShellSettingRow } from "./TerminalShellSettingRow";
import { WorktreesDirectorySettingRow } from "./WorktreesDirectorySettingRow";

// Renders the General settings section (language, default terminal, proxy, startup & tray, worktrees).
export function GeneralSettingsSection() {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const language = useSettingsStore((state) => state.settings.language);
  const launchAtLogin = useSettingsStore(
    (state) => state.settings.launchAtLogin,
  );
  const startMinimizedToTray = useSettingsStore(
    (state) => state.settings.startMinimizedToTray,
  );
  const closeToTray = useSettingsStore((state) => state.settings.closeToTray);
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const setLanguage = useSettingsStore((state) => state.setLanguage);
  const setLaunchAtLogin = useSettingsStore((state) => state.setLaunchAtLogin);
  const setStartMinimizedToTray = useSettingsStore(
    (state) => state.setStartMinimizedToTray,
  );
  const setCloseToTray = useSettingsStore((state) => state.setCloseToTray);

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
          <CliPathSettingRow />
        </SettingsCard>

        <SettingsCard>
          <OutboundProxySettingRow />
          <OutboundProxyCaCertRow />
        </SettingsCard>

        <SettingsCard>
          <SettingsRow
            testId="launch-at-login-setting-row"
            label={t("settings.general.launchAtLogin.label")}
            description={t("settings.general.launchAtLogin.description")}
            controlWidth="auto"
            highlighted={matchesSettingsRowSearch(settingsSearch, [
              t("settings.general.launchAtLogin.label"),
              "autostart",
              "launch at login",
              "startup",
              "开机",
              "自启",
            ])}
            control={
              <ToggleSwitch
                checked={launchAtLogin}
                onCheckedChange={(checked) => void setLaunchAtLogin(checked)}
                ariaLabel={t("settings.general.launchAtLogin.label")}
                testId="launch-at-login-toggle"
              />
            }
          />

          <SettingsRow
            testId="start-minimized-to-tray-setting-row"
            label={t("settings.general.startMinimizedToTray.label")}
            description={t("settings.general.startMinimizedToTray.description")}
            controlWidth="auto"
            highlighted={matchesSettingsRowSearch(settingsSearch, [
              t("settings.general.startMinimizedToTray.label"),
              "autostart",
              "minimized",
              "tray",
              "托盘",
              "最小化",
              "静默",
            ])}
            control={
              <ToggleSwitch
                checked={startMinimizedToTray}
                onCheckedChange={(checked) =>
                  void setStartMinimizedToTray(checked)
                }
                ariaLabel={t("settings.general.startMinimizedToTray.label")}
                testId="start-minimized-to-tray-toggle"
              />
            }
          />

          {platform !== "macos" && (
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
          )}
        </SettingsCard>

        <SettingsCard>
          <WorktreesDirectorySettingRow />
        </SettingsCard>
      </div>
    </>
  );
}
