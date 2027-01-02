/**
 * Settings -> Appearance page: three flat single-topic cards (UI display: theme, UI font family,
 * UI font size, window zoom; code display: code font family, code font size, global default code
 * word wrap, and dual Light/Dark Shiki previews; terminal display: independent terminal font family
 * and terminal font size) with zero collapsibles or cross-domain grouping.
 */

import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_TERMINAL_FONT_SIZE,
  DEFAULT_UI_FONT_SIZE,
  MAX_CODE_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MAX_UI_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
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
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { useNavigationStore, useSettingsStore } from "@/state";
import { CodeThemePreviewPair } from "./CodeThemePreview";
import { FontFamilyTextControl } from "./FontFamilyTextControl";
import { FontSizeNumberControl } from "./FontSizeNumberControl";
import { UiZoomControl, ZoomShortcutHint } from "./UiZoomControl";

// Renders the flat UI display card: theme, UI font family, UI font size, and whole-window zoom.
function UiDisplayCard({ settingsSearch }: { settingsSearch: string }) {
  const { t } = useTranslation();
  const theme = useSettingsStore((state) => state.settings.theme);
  const uiFontFamily = useSettingsStore((state) => state.settings.uiFontFamily);
  const uiFontSize = useSettingsStore((state) => state.settings.uiFontSize);
  const setTheme = useSettingsStore((state) => state.setTheme);
  const setUiFontFamily = useSettingsStore((state) => state.setUiFontFamily);
  const setUiFontSize = useSettingsStore((state) => state.setUiFontSize);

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
    <SettingsCard testId="ui-display-settings-card">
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
            value={theme}
            onValueChange={(next) => void setTheme(next)}
            options={themeOptions}
            ariaLabel={t("settings.themeLabel")}
            testId="theme-setting-control"
          />
        }
      />

      <SettingsRow
        testId="ui-font-family-setting-row"
        label={t("settings.uiFontFamilyLabel")}
        description={t("settings.uiFontFamilyHint")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("settings.uiFontFamilyLabel"),
          "font",
          "font family",
          "ui font",
          "字体",
          "界面字体",
        ])}
        control={
          <FontFamilyTextControl
            value={uiFontFamily}
            placeholder={t("settings.uiFontFamilyPlaceholder")}
            ariaLabel={t("settings.uiFontFamilyLabel")}
            testIdPrefix="ui-font-family"
            onCommit={setUiFontFamily}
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
            value={uiFontSize}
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
  );
}

// Renders the flat code & diff display card: code font family, size, default word wrap, and dual Shiki preview.
function CodeDisplayCard({ settingsSearch }: { settingsSearch: string }) {
  const { t } = useTranslation();
  const codeFontFamily = useSettingsStore(
    (state) => state.settings.codeFontFamily,
  );
  const codeFontSize = useSettingsStore((state) => state.settings.codeFontSize);
  const codeWordWrap = useSettingsStore((state) => state.settings.codeWordWrap);
  const setCodeFontFamily = useSettingsStore(
    (state) => state.setCodeFontFamily,
  );
  const setCodeFontSize = useSettingsStore((state) => state.setCodeFontSize);
  const setCodeWordWrap = useSettingsStore((state) => state.setCodeWordWrap);

  return (
    <SettingsCard testId="code-display-settings-card">
      <SettingsRow
        testId="code-font-family-setting-row"
        label={t("settings.codeFontFamilyLabel")}
        description={t("settings.codeFontFamilyHint")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("settings.codeFontFamilyLabel"),
          "font",
          "font family",
          "code font",
          "monospace",
          "字体",
          "代码字体",
        ])}
        control={
          <FontFamilyTextControl
            value={codeFontFamily}
            placeholder={t("settings.codeFontFamilyPlaceholder")}
            ariaLabel={t("settings.codeFontFamilyLabel")}
            testIdPrefix="code-font-family"
            onCommit={setCodeFontFamily}
          />
        }
      />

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
            value={codeFontSize}
            min={MIN_CODE_FONT_SIZE}
            max={MAX_CODE_FONT_SIZE}
            defaultValue={DEFAULT_CODE_FONT_SIZE}
            ariaLabel={t("settings.codeFontSizeLabel")}
            testIdPrefix="code-font-size"
            onCommit={setCodeFontSize}
          />
        }
      />

      <SettingsRow
        testId="code-word-wrap-setting-row"
        label={t("settings.codeWordWrapLabel")}
        description={t("settings.codeWordWrapHint")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("settings.codeWordWrapLabel"),
          "wrap",
          "word wrap",
          "line wrap",
          "自动换行",
          "换行",
        ])}
        control={
          <ToggleSwitch
            checked={codeWordWrap}
            onCheckedChange={(checked) => void setCodeWordWrap(checked)}
            ariaLabel={t("settings.codeWordWrapLabel")}
            testId="code-word-wrap-toggle"
          />
        }
      />

      <div className="p-4">
        <CodeThemePreviewPair />
      </div>
    </SettingsCard>
  );
}

// Renders the flat integrated terminal display card: independent terminal font family and font size.
function TerminalDisplayCard({ settingsSearch }: { settingsSearch: string }) {
  const { t } = useTranslation();
  const terminalFontFamily = useSettingsStore(
    (state) => state.settings.terminalFontFamily,
  );
  const terminalFontSize = useSettingsStore(
    (state) => state.settings.terminalFontSize,
  );
  const setTerminalFontFamily = useSettingsStore(
    (state) => state.setTerminalFontFamily,
  );
  const setTerminalFontSize = useSettingsStore(
    (state) => state.setTerminalFontSize,
  );

  return (
    <SettingsCard testId="terminal-display-settings-card">
      <SettingsRow
        testId="terminal-font-family-setting-row"
        label={t("settings.terminalFontFamilyLabel")}
        description={t("settings.terminalFontFamilyHint")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("settings.terminalFontFamilyLabel"),
          "terminal",
          "font",
          "nerd font",
          "终端字体",
          "终端",
          "字体",
        ])}
        control={
          <FontFamilyTextControl
            value={terminalFontFamily}
            placeholder={t("settings.terminalFontFamilyPlaceholder")}
            ariaLabel={t("settings.terminalFontFamilyLabel")}
            testIdPrefix="terminal-font-family"
            onCommit={setTerminalFontFamily}
          />
        }
      />

      <SettingsRow
        testId="terminal-font-size-setting-row"
        label={t("settings.terminalFontSizeLabel")}
        description={t("settings.terminalFontSizeHint")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("settings.terminalFontSizeLabel"),
          "terminal",
          "font size",
          "终端字号",
          "终端",
          "字号",
        ])}
        control={
          <FontSizeNumberControl
            value={terminalFontSize}
            min={MIN_TERMINAL_FONT_SIZE}
            max={MAX_TERMINAL_FONT_SIZE}
            defaultValue={DEFAULT_TERMINAL_FONT_SIZE}
            ariaLabel={t("settings.terminalFontSizeLabel")}
            testIdPrefix="terminal-font-size"
            onCommit={setTerminalFontSize}
          />
        }
      />
    </SettingsCard>
  );
}

// Renders flat Appearance settings split strictly into UI, code/diff, and integrated terminal cards.
export function AppearanceSettingsSection() {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);

  return (
    <>
      <SettingsPageHeader title={t("settings.appearanceTitle")} />

      <div className="flex flex-col gap-4">
        <UiDisplayCard settingsSearch={settingsSearch} />
        <CodeDisplayCard settingsSearch={settingsSearch} />
        <TerminalDisplayCard settingsSearch={settingsSearch} />
      </div>
    </>
  );
}
