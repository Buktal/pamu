/**
 * Settings -> General page: language and tray preferences, network proxy, and the three
 * path-style defaults (external editor, terminal shell, worktree copy folder), all flat and visible.
 */

import type { LanguagePreference } from "@pamu/contracts";
import { useTranslation } from "react-i18next";
import { SegmentedControl } from "@/components/SegmentedControl";
import {
  matchesSettingsRowSearch,
  SettingsCard,
  SettingsPageHeader,
  SettingsRow,
} from "@/components/SettingsLayout";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { useNavigationStore, useSettingsStore } from "@/state";
import { ExternalEditorSettingRow } from "./ExternalEditorSettingRow";
import { OutboundProxySettingRow } from "./OutboundProxySettingRow";
import { TerminalShellSettingRow } from "./TerminalShellSettingRow";
import { WorktreesDirectorySettingRow } from "./WorktreesDirectorySettingRow";

// Renders the General settings section (language, tray, proxy, editor, terminal shell, worktrees).
export function GeneralSettingsSection() {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const language = useSettingsStore((state) => state.settings.language);
  const closeToTray = useSettingsStore((state) => state.settings.closeToTray);
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const setLanguage = useSettingsStore((state) => state.setLanguage);
  const setCloseToTray = useSettingsStore((state) => state.setCloseToTray);

  const languageOptions: { value: LanguagePreference; label: string }[] = [
    { value: "system", label: t("settings.languageSystem") },
    { value: "zh-cn", label: t("settings.languageZh") },
    { value: "en-us", label: t("settings.languageEn") },
  ];

  return (
    <>
      <SettingsPageHeader
        title={t("settings.generalTitle")}
        description={t("settings.generalDescription")}
      />

      <div className="flex flex-col gap-6">
        <section className="flex flex-col gap-2">
          <h2 className="px-1 text-base font-medium text-foreground">
            {t("settings.general.sectionGeneralHeading")}
          </h2>
          <SettingsCard>
            <SettingsRow
              label={t("settings.languageLabel")}
              controlWidth="auto"
              highlighted={matchesSettingsRowSearch(settingsSearch, [
                t("settings.languageLabel"),
                "language",
                "locale",
                "语言",
              ])}
              control={
                <SegmentedControl
                  value={language}
                  onValueChange={(next) => void setLanguage(next)}
                  options={languageOptions}
                  ariaLabel={t("settings.languageLabel")}
                  testId="language-setting-control"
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

            <OutboundProxySettingRow />
          </SettingsCard>
        </section>

        <section className="flex flex-col gap-2">
          <h2 className="px-1 text-base font-medium text-foreground">
            {t("settings.general.sectionToolsHeading")}
          </h2>
          <SettingsCard>
            <ExternalEditorSettingRow />
            <TerminalShellSettingRow />
            <WorktreesDirectorySettingRow />
          </SettingsCard>
        </section>
      </div>
    </>
  );
}
