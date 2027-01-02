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
import { OutboundProxySettingRow } from "./OutboundProxySettingRow";
import { TerminalShellSettingRow } from "./TerminalShellSettingRow";
import { WorktreesDirectorySettingRow } from "./WorktreesDirectorySettingRow";

// Renders the tray-on-close row, disabling the toggle with an explicit notice when no tray host is available.
export function CloseToTraySettingRow(props: {
  closeToTray: boolean;
  trayAvailable: boolean;
  highlighted: boolean;
  onToggle: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <SettingsRow
      testId="close-to-tray-setting-row"
      label={t("settings.general.closeToTray.label")}
      description={t(
        props.trayAvailable
          ? "settings.general.closeToTray.description"
          : "settings.general.closeToTray.unavailableDescription",
      )}
      controlWidth="auto"
      highlighted={props.highlighted}
      control={
        <ToggleSwitch
          checked={props.trayAvailable && props.closeToTray}
          disabled={!props.trayAvailable}
          onCheckedChange={props.onToggle}
          ariaLabel={t("settings.general.closeToTray.label")}
          testId="close-to-tray-toggle"
        />
      }
    />
  );
}

// Renders the General settings section (language, default terminal, proxy, tray, worktrees).
export function GeneralSettingsSection() {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const language = useSettingsStore((state) => state.settings.language);
  const closeToTray = useSettingsStore((state) => state.settings.closeToTray);
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const trayAvailable = useSettingsStore(
    (state) => state.hostInfo.trayAvailable,
  );
  const setLanguage = useSettingsStore((state) => state.setLanguage);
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
        </SettingsCard>

        <SettingsCard>
          <OutboundProxySettingRow />
        </SettingsCard>

        {platform !== "macos" && (
          <SettingsCard>
            <CloseToTraySettingRow
              closeToTray={closeToTray}
              trayAvailable={trayAvailable}
              highlighted={matchesSettingsRowSearch(settingsSearch, [
                t("settings.general.closeToTray.label"),
                "tray",
                "托盘",
              ])}
              onToggle={(checked) => void setCloseToTray(checked)}
            />
          </SettingsCard>
        )}

        <SettingsCard>
          <WorktreesDirectorySettingRow />
        </SettingsCard>
      </div>
    </>
  );
}
