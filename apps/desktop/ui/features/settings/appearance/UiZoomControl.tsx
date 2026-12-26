/**
 * Compact window-zoom dropdown (`80%–150%`) and inline shortcut hints for Settings -> Appearance.
 * Aligned to the right-hand `w-28` typography column with a ghost Reset action when modified.
 */

import { DEFAULT_UI_ZOOM_PERCENT } from "@pamu/contracts";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppSelect,
  type AppSelectOption,
  ShortcutKbd,
} from "@/components/FormField";
import { formatShortcutKeys, getShortcutSpec } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";

const BASE_ZOOM_PRESETS = [80, 90, 100, 110, 120, 130, 140, 150] as const;
const ZOOM_SHORTCUT_SPECS = [
  getShortcutSpec("zoom-out"),
  getShortcutSpec("zoom-in"),
  getShortcutSpec("zoom-reset"),
] as const;

// Builds sorted zoom dropdown options while preserving any off-grid persisted percentage.
export function buildZoomOptions(
  currentZoom: number,
): AppSelectOption<string>[] {
  const values = new Set<number>(BASE_ZOOM_PRESETS);
  values.add(currentZoom);
  return [...values]
    .sort((a, b) => a - b)
    .map((pct) => ({ value: String(pct), label: `${pct}%`, mono: true }));
}

// Renders slash-separated platform shortcut hints for window zoom inside the row description.
export function ZoomShortcutHint({ text }: { text: string }) {
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const items = ZOOM_SHORTCUT_SPECS.map((spec) => ({
    id: spec.id,
    keys: formatShortcutKeys(spec, platform),
  }));
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span>{text}</span>
      <span className="inline-flex flex-wrap items-center gap-1.5">
        {items.map((item, index) => (
          <span key={item.id} className="inline-flex items-center gap-1.5">
            {index > 0 && (
              <span aria-hidden="true" className="text-subtle-foreground">
                /
              </span>
            )}
            <span className="inline-flex items-center gap-0.5">
              {item.keys.map((keyLabel) => (
                <ShortcutKbd key={`${item.id}-${keyLabel}`}>
                  {keyLabel}
                </ShortcutKbd>
              ))}
            </span>
          </span>
        ))}
      </span>
    </span>
  );
}

// Renders the native window zoom dropdown with inline Reset when zoom differs from 100%.
export function UiZoomControl() {
  const { t } = useTranslation();
  const zoom = useSettingsStore((state) => state.settings.uiZoomPercent);
  const setUiZoomPercent = useSettingsStore((state) => state.setUiZoomPercent);
  const resetUiZoom = useSettingsStore((state) => state.resetUiZoom);

  return (
    <div className="flex items-center justify-end gap-2">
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
      <AppSelect
        value={String(zoom)}
        onValueChange={(next) => void setUiZoomPercent(Number(next))}
        options={buildZoomOptions(zoom)}
        ariaLabel={t("settings.uiZoomLabel")}
        triggerClassName="w-28"
        testId="ui-zoom-control"
      />
    </div>
  );
}
