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
import { Minus, Monitor, Moon, Plus, Sun } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ShortcutKbd } from "@/components/FormField";
import { SegmentedControl } from "@/components/SegmentedControl";
import {
  SettingsCard,
  SettingsPageHeader,
  SettingsRow,
} from "@/components/SettingsLayout";
import { Input } from "@/components/ui/input";
import {
  formatShortcutKeys,
  getShortcutSpec,
  isImeComposing,
} from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";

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
      {value !== defaultValue && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={`${testIdPrefix}-reset`}
          onClick={() => void onCommit(defaultValue)}
          className="text-muted-foreground"
        >
          {t("settings.fontSizeResetAction")}
        </Button>
      )}
      <div className="relative w-24">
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
    </div>
  );
}

// Renders the native zoom stepper with an inline reset when zoom differs from 100%.
function UiZoomControl() {
  const { t } = useTranslation();
  const zoom = useSettingsStore((state) => state.settings.uiZoomPercent);
  const adjustUiZoom = useSettingsStore((state) => state.adjustUiZoom);
  const resetUiZoom = useSettingsStore((state) => state.resetUiZoom);

  return (
    <div className="flex items-center gap-1.5">
      {zoom !== DEFAULT_UI_ZOOM_PERCENT && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="ui-zoom-reset-button"
          onClick={() => void resetUiZoom()}
          className="text-muted-foreground"
        >
          {t("settings.uiZoomReset")}
        </Button>
      )}
      <Button
        type="button"
        variant="outline"
        size="icon-lg"
        aria-label={t("settings.uiZoomDecreaseAria")}
        data-testid="ui-zoom-decrease-button"
        disabled={zoom <= MIN_UI_ZOOM_PERCENT}
        onClick={() => void adjustUiZoom(-10)}
      >
        <Minus />
      </Button>
      <span
        data-testid="ui-zoom-value"
        className="min-w-14 text-center font-mono text-base text-foreground tabular-nums"
      >
        {zoom}%
      </span>
      <Button
        type="button"
        variant="outline"
        size="icon-lg"
        aria-label={t("settings.uiZoomIncreaseAria")}
        data-testid="ui-zoom-increase-button"
        disabled={zoom >= MAX_UI_ZOOM_PERCENT}
        onClick={() => void adjustUiZoom(10)}
      >
        <Plus />
      </Button>
    </div>
  );
}

// Renders Appearance settings as one flat card: theme, UI/code font sizes, and native page zoom.
export function AppearanceSettingsSection() {
  const { t } = useTranslation();
  const settings = useSettingsStore((state) => state.settings);
  const platform = useSettingsStore((state) => state.hostInfo.platform);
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
  const zoomShortcuts = [ZOOM_OUT_SPEC, ZOOM_IN_SPEC, ZOOM_RESET_SPEC].map(
    (spec) => formatShortcutKeys(spec, platform).join("+"),
  );

  return (
    <>
      <SettingsPageHeader
        title={t("settings.appearanceTitle")}
        description={t("settings.appearanceDescription")}
      />

      <SettingsCard>
        <SettingsRow
          testId="theme-setting-row"
          label={t("settings.themeLabel")}
          controlWidth="auto"
          control={
            <SegmentedControl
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
          testId="code-font-size-setting-row"
          label={t("settings.codeFontSizeLabel")}
          description={t("settings.codeFontSizeHint")}
          controlWidth="auto"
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

        <SettingsRow
          testId="ui-zoom-setting-row"
          label={t("settings.uiZoomLabel")}
          description={
            <span className="flex flex-wrap items-center gap-1.5">
              <span>{t("settings.uiZoomHint")}</span>
              {zoomShortcuts.map((combo) => (
                <ShortcutKbd key={combo}>{combo}</ShortcutKbd>
              ))}
            </span>
          }
          controlWidth="auto"
          control={<UiZoomControl />}
        />
      </SettingsCard>
    </>
  );
}
