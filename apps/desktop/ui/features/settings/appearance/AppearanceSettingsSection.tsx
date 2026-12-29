/**
 * Settings -> Appearance page: two calm single-topic cards (UI display: theme, UI font size,
 * window zoom; code display: code font size) paired with side-by-side Light/Dark Shiki previews.
 */

import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_UI_FONT_SIZE,
  MAX_CODE_FONT_SIZE,
  MAX_UI_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_UI_FONT_SIZE,
  type ThemePreference,
} from "@pamu/contracts";
import { Monitor, Moon, Sun } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AppSelect } from "@/components/FormField";
import {
  matchesSettingsRowSearch,
  SettingsCard,
  SettingsPageHeader,
  SettingsRow,
} from "@/components/SettingsLayout";
import { useNavigationStore, useSettingsStore } from "@/state";
import { CodeThemePreviewPair } from "./CodeThemePreview";
import { FontSizeNumberControl } from "./FontSizeNumberControl";
import { UiZoomControl, ZoomShortcutHint } from "./UiZoomControl";

// Renders Appearance settings grouped by UI display, code display, and dual Shiki previews.
export function AppearanceSettingsSection() {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const settings = useSettingsStore((state) => state.settings);
  const setTheme = useSettingsStore((state) => state.setTheme);
  const setUiFontSize = useSettingsStore((state) => state.setUiFontSize);
  const setCodeFontSize = useSettingsStore((state) => state.setCodeFontSize);

  const themeOptions: {
    value: ThemePreference;
    label: string;
    icon: ReactNode;
  }[] = [
    {
      value: "system",
      label: t("settings.themeSystem"),
      icon: <Monitor className="size-3.5" />,
    },
    {
      value: "light",
      label: t("settings.themeLight"),
      icon: <Sun className="size-3.5" />,
    },
    {
      value: "dark",
      label: t("settings.themeDark"),
      icon: <Moon className="size-3.5" />,
    },
  ];

  return (
    <>
      <SettingsPageHeader title={t("settings.appearanceTitle")} />

      <div className="flex flex-col gap-4">
        <SettingsCard>
          <SettingsRow
            testId="theme-setting-row"
            label={t("settings.themeLabel")}
            description={t("settings.themeDescription")}
            highlighted={matchesSettingsRowSearch(settingsSearch, [
              t("settings.themeLabel"),
              "theme",
              "dark",
              "light",
              "主题",
              "深色",
              "浅色",
            ])}
            control={
              <AppSelect
                value={settings.theme}
                onValueChange={(next) => void setTheme(next)}
                options={themeOptions}
                ariaLabel={t("settings.themeLabel")}
                testId="theme-setting-control"
              />
            }
          />

          <SettingsRow
            testId="ui-font-size-setting-row"
            label={t("settings.uiFontSizeLabel")}
            description={t("settings.uiFontSizeHint")}
            controlWidth="auto"
            highlighted={matchesSettingsRowSearch(settingsSearch, [
              t("settings.uiFontSizeLabel"),
              "font",
              "font size",
              "字号",
              "字体",
            ])}
            control={
              <FontSizeNumberControl
                value={settings.uiFontSize}
                min={MIN_UI_FONT_SIZE}
                max={MAX_UI_FONT_SIZE}
                defaultValue={DEFAULT_UI_FONT_SIZE}
                ariaLabel={t("settings.uiFontSizeLabel")}
                testIdPrefix="ui-font-size"
                onCommit={setUiFontSize}
              />
            }
          />

          <SettingsRow
            testId="ui-zoom-setting-row"
            label={t("settings.uiZoomLabel")}
            controlWidth="auto"
            highlighted={matchesSettingsRowSearch(settingsSearch, [
              t("settings.uiZoomLabel"),
              "zoom",
              "scale",
              "缩放",
            ])}
            description={<ZoomShortcutHint text={t("settings.uiZoomHint")} />}
            control={<UiZoomControl />}
          />
        </SettingsCard>

        <SettingsCard>
          <SettingsRow
            testId="code-font-size-setting-row"
            label={t("settings.codeFontSizeLabel")}
            description={t("settings.codeFontSizeHint")}
            controlWidth="auto"
            highlighted={matchesSettingsRowSearch(settingsSearch, [
              t("settings.codeFontSizeLabel"),
              "font",
              "font size",
              "code",
              "字号",
              "字体",
              "代码字号",
            ])}
            control={
              <FontSizeNumberControl
                value={settings.codeFontSize}
                min={MIN_CODE_FONT_SIZE}
                max={MAX_CODE_FONT_SIZE}
                defaultValue={DEFAULT_CODE_FONT_SIZE}
                ariaLabel={t("settings.codeFontSizeLabel")}
                testIdPrefix="code-font-size"
                onCommit={setCodeFontSize}
              />
            }
          />
          <div className="p-4">
            <CodeThemePreviewPair />
          </div>
        </SettingsCard>
      </div>
    </>
  );
}
