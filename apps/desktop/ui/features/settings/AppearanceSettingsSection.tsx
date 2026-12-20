/**
 * Appearance settings section: theme selector, independent controlled UI/code font size inputs
 * (12–20px, commit on Enter/blur, revert on Escape, clamp out-of-range values), and native page zoom controls.
 */

import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_UI_FONT_SIZE,
  DEFAULT_UI_ZOOM_PERCENT,
  MAX_CODE_FONT_SIZE,
  MAX_UI_FONT_SIZE,
  MAX_UI_ZOOM_PERCENT,
  MIN_CODE_FONT_SIZE,
  MIN_UI_FONT_SIZE,
  MIN_UI_ZOOM_PERCENT,
  type ThemePreference,
} from "@pamu/contracts";
import { clamp } from "es-toolkit";
import {
  Check,
  ChevronDown,
  Minus,
  Monitor,
  Moon,
  Plus,
  RotateCcw,
  Sun,
} from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ShortcutKbd } from "@/components/FormField";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import {
  SettingsCard,
  SettingsPageHeader,
  SettingsRow,
  SettingsSectionGroup,
} from "@/components/SettingsLayout";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import type { TranslationKey } from "@/i18n";
import {
  formatShortcutKeys,
  getShortcutSpec,
  isImeComposing,
} from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";

const THEME_OPTIONS: readonly {
  value: ThemePreference;
  labelKey: TranslationKey;
  icon: typeof Monitor;
}[] = [
  { value: "system", labelKey: "settings.themeSystem", icon: Monitor },
  { value: "dark", labelKey: "settings.themeDark", icon: Moon },
  { value: "light", labelKey: "settings.themeLight", icon: Sun },
];

const ZOOM_IN_SPEC = getShortcutSpec("zoom-in");
const ZOOM_OUT_SPEC = getShortcutSpec("zoom-out");
const ZOOM_RESET_SPEC = getShortcutSpec("zoom-reset");

// Parses and clamps a numeric font-size input draft, returning null when non-numeric.
export function parseClampedFontSizeDraft(
  raw: string,
  min: number,
  max: number,
): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return Math.round(clamp(parsed, min, max));
}

export interface FontSizeNumberControlProps {
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  ariaLabel: string;
  testIdPrefix: string;
  onCommit: (next: number) => unknown;
}

// Controlled numeric font-size input that commits clamped values on blur/Enter and reverts on Escape.
export function FontSizeNumberControl({
  value,
  min,
  max,
  defaultValue,
  ariaLabel,
  testIdPrefix,
  onCommit,
}: FontSizeNumberControlProps) {
  const { t } = useTranslation();
  const inputId = useId();
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const commitDraft = () => {
    const parsed = parseClampedFontSizeDraft(draft, min, max);
    if (parsed === null) {
      setDraft(String(value));
      return;
    }
    setDraft(String(parsed));
    if (parsed !== value) {
      void onCommit(parsed);
    }
  };

  return (
    <div className="flex items-center gap-1.5">
      <div className="relative w-28">
        <Input
          id={inputId}
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={1}
          aria-label={ariaLabel}
          data-testid={`${testIdPrefix}-input`}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commitDraft}
          onKeyDown={(event) => {
            if (isImeComposing(event.nativeEvent)) return;
            if (event.key === "Enter") {
              event.preventDefault();
              commitDraft();
            } else if (event.key === "Escape") {
              event.preventDefault();
              setDraft(String(value));
            }
          }}
          className="h-8 w-full rounded-lg border-input-border bg-input pr-8 text-right font-mono text-base tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        />
        <span className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-base text-subtle-foreground">
          px
        </span>
      </div>
      {value !== defaultValue && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid={`${testIdPrefix}-reset`}
          onClick={() => void onCommit(defaultValue)}
          className="text-muted-foreground hover:text-foreground"
        >
          <RotateCcw className="size-3" />
          <span>{t("settings.fontSizeResetAction")}</span>
        </Button>
      )}
    </div>
  );
}

// Renders Appearance settings: theme dropdown, dual-track UI/code font sizes, and native page zoom.
export function AppearanceSettingsSection() {
  const { t } = useTranslation();
  const settings = useSettingsStore((state) => state.settings);
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const setTheme = useSettingsStore((state) => state.setTheme);
  const setUiFontSize = useSettingsStore((state) => state.setUiFontSize);
  const setCodeFontSize = useSettingsStore((state) => state.setCodeFontSize);
  const adjustUiZoom = useSettingsStore((state) => state.adjustUiZoom);
  const resetUiZoom = useSettingsStore((state) => state.resetUiZoom);

  const activeTheme =
    THEME_OPTIONS.find((item) => item.value === settings.theme) ??
    THEME_OPTIONS[0];
  const ActiveThemeIcon = activeTheme?.icon ?? Monitor;

  const zoomShortcuts = [
    formatShortcutKeys(ZOOM_OUT_SPEC, platform).join("+"),
    formatShortcutKeys(ZOOM_IN_SPEC, platform).join("+"),
    formatShortcutKeys(ZOOM_RESET_SPEC, platform).join("+"),
  ];

  return (
    <>
      <SettingsPageHeader
        title={t("settings.appearanceTitle")}
        description={t("settings.appearanceDescription")}
      />

      <SettingsSectionGroup
        title={t("settings.appearanceInterfaceTitle")}
        description={t("settings.appearanceInterfaceDescription")}
      >
        <SettingsCard>
          <SettingsRow
            label={t("settings.themeLabel")}
            description={t("settings.themeHint")}
            controlWidth="wide"
            control={
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      aria-label={t("settings.themeLabel")}
                      className="h-8 w-full max-w-[260px] justify-between gap-2 rounded-lg border-input-border bg-input px-3 text-base font-normal hover:border-border-hover"
                    />
                  }
                >
                  <span className="inline-flex items-center gap-2">
                    <ActiveThemeIcon className="size-4 text-muted-foreground" />
                    <span>{activeTheme ? t(activeTheme.labelKey) : ""}</span>
                  </span>
                  <ChevronDown className="size-4 text-subtle-foreground" />
                </DropdownMenuTrigger>

                <AppDropdownMenuContent
                  align="end"
                  side="bottom"
                  sideOffset={6}
                  className="w-[260px] rounded-lg p-1"
                >
                  <DropdownMenuGroup>
                    {THEME_OPTIONS.map((option) => {
                      const OptionIcon = option.icon;
                      return (
                        <AppDropdownMenuItem
                          key={option.value}
                          onClick={() => void setTheme(option.value)}
                          className="flex items-center justify-between gap-2 rounded-md px-2.5 py-2"
                        >
                          <span className="inline-flex items-center gap-2">
                            <OptionIcon className="size-4 text-muted-foreground" />
                            <span>{t(option.labelKey)}</span>
                          </span>
                          {option.value === settings.theme && (
                            <Check className="size-4 shrink-0 text-foreground" />
                          )}
                        </AppDropdownMenuItem>
                      );
                    })}
                  </DropdownMenuGroup>
                </AppDropdownMenuContent>
              </DropdownMenu>
            }
          />

          <SettingsRow
            testId="ui-font-size-setting-row"
            label={t("settings.uiFontSizeLabel")}
            description={t("settings.uiFontSizeHint")}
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
            description={
              <span className="flex flex-wrap items-center gap-1.5">
                <span>{t("settings.uiZoomHint")}</span>
                <span className="inline-flex items-center gap-1">
                  {zoomShortcuts.map((combo) => (
                    <ShortcutKbd key={combo}>{combo}</ShortcutKbd>
                  ))}
                </span>
              </span>
            }
            controlWidth="wide"
            control={
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label={t("settings.uiZoomDecreaseAria")}
                  data-testid="ui-zoom-decrease-button"
                  disabled={settings.uiZoomPercent <= MIN_UI_ZOOM_PERCENT}
                  onClick={() => void adjustUiZoom(-10)}
                >
                  <Minus />
                </Button>
                <span
                  data-testid="ui-zoom-value"
                  className="min-w-14 text-center font-mono text-base text-foreground tabular-nums"
                >
                  {settings.uiZoomPercent}%
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label={t("settings.uiZoomIncreaseAria")}
                  data-testid="ui-zoom-increase-button"
                  disabled={settings.uiZoomPercent >= MAX_UI_ZOOM_PERCENT}
                  onClick={() => void adjustUiZoom(10)}
                >
                  <Plus />
                </Button>
                {settings.uiZoomPercent !== DEFAULT_UI_ZOOM_PERCENT && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="ui-zoom-reset-button"
                    onClick={() => void resetUiZoom()}
                  >
                    <RotateCcw data-icon="inline-start" />
                    {t("settings.uiZoomReset")}
                  </Button>
                )}
              </div>
            }
          />
        </SettingsCard>
      </SettingsSectionGroup>

      <SettingsSectionGroup
        title={t("settings.appearanceCodeTitle")}
        description={t("settings.appearanceCodeDescription")}
      >
        <SettingsCard>
          <SettingsRow
            testId="code-font-size-setting-row"
            label={t("settings.codeFontSizeLabel")}
            description={t("settings.codeFontSizeHint")}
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
        </SettingsCard>
      </SettingsSectionGroup>
    </>
  );
}
