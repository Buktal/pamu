/**
 * Settings -> Keyboard shortcuts page: a flat, read-only list of global shortcuts
 * rendered with platform-specific key labels.
 */

import { useTranslation } from "react-i18next";
import { ShortcutKbd } from "@/components/FormField";
import { SettingsCard, SettingsPageHeader } from "@/components/SettingsLayout";
import { APP_SHORTCUTS, formatShortcutKeys } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";

// Renders every registered app shortcut as one label/keys row.
export function ShortcutsSettingsSection() {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);

  return (
    <>
      <SettingsPageHeader
        title={t("settings.shortcutsTitle")}
        description={t("settings.shortcutsDescription")}
      />

      <SettingsCard>
        {APP_SHORTCUTS.map((spec) => (
          <div
            key={spec.id}
            className="flex items-center justify-between gap-4 px-4 py-2.5"
          >
            <span className="text-base text-foreground">
              {t(spec.labelKey)}
            </span>
            <div className="flex items-center gap-1">
              {formatShortcutKeys(spec, platform).map((key) => (
                <ShortcutKbd key={key}>{key}</ShortcutKbd>
              ))}
            </div>
          </div>
        ))}
      </SettingsCard>
    </>
  );
}
