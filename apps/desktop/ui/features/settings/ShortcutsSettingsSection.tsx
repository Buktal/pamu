/**
 * Settings -> Keyboard shortcuts page: grouped by scope (`Global` / `Chat` / `Composer & terminal`)
 * using platform-conventional key labels (hiding `Ctrl+Q` on Windows and listing everyday hints).
 */

import { useTranslation } from "react-i18next";
import { ShortcutKbd } from "@/components/FormField";
import { SettingsCard, SettingsPageHeader } from "@/components/SettingsLayout";
import {
  APP_SHORTCUTS,
  formatShortcutKeys,
  type ShortcutScope,
} from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";

interface ShortcutDisplayRow {
  id: string;
  label: string;
  keys: readonly string[];
}

// Renders shortcuts grouped by Global, Chat, and Composer & terminal scopes.
export function ShortcutsSettingsSection() {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const modKey = platform === "macos" ? "⌘" : "Ctrl";

  const scopedRows = (scope: ShortcutScope): ShortcutDisplayRow[] =>
    APP_SHORTCUTS.filter(
      (spec) =>
        spec.scope === scope &&
        !(spec.id === "quit-app" && platform === "windows"),
    ).map((spec) => ({
      id: spec.id,
      label: t(spec.labelKey),
      keys: formatShortcutKeys(spec, platform),
    }));

  const groups: { id: string; title: string; rows: ShortcutDisplayRow[] }[] = [
    {
      id: "global",
      title: t("settings.shortcutsGroupGlobal"),
      rows: scopedRows("global"),
    },
    {
      id: "thread",
      title: t("settings.shortcutsGroupThread"),
      rows: scopedRows("thread"),
    },
    {
      id: "composer",
      title: t("settings.shortcutsGroupComposer"),
      rows: [
        ...scopedRows("composer"),
        {
          id: "composer-send",
          label: t("settings.shortcutComposerSend"),
          keys: ["Enter", "Shift+Enter"],
        },
        {
          id: "composer-send-mod",
          label: t("settings.shortcutComposerSendAlt"),
          keys: [modKey, "Enter"],
        },
        {
          id: "composer-triggers",
          label: t("settings.shortcutComposerTriggers"),
          keys: ["@", "$", "/"],
        },
        {
          id: "composer-history",
          label: t("settings.shortcutComposerHistory"),
          keys: ["↑", "↓"],
        },
        {
          id: "terminal-link-open",
          label: t("settings.shortcutTerminalLinkOpen"),
          keys: [platform === "macos" ? "⌥" : "Alt", "Click"],
        },
      ],
    },
  ];

  return (
    <>
      <SettingsPageHeader
        title={t("settings.shortcutsTitle")}
        description={t("settings.shortcutsDescription")}
      />

      <div className="flex flex-col gap-6">
        {groups.map((group) => (
          <section key={group.id} className="flex flex-col gap-2">
            <h2 className="px-1 text-base font-medium text-foreground">
              {group.title}
            </h2>
            <SettingsCard>
              {group.rows.map((row) => (
                <div
                  key={row.id}
                  data-testid={`shortcut-row-${row.id}`}
                  className="flex items-center justify-between gap-4 px-4 py-2.5"
                >
                  <span className="text-base text-foreground">{row.label}</span>
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    {row.keys.map((keyLabel) => (
                      <ShortcutKbd key={`${row.id}-${keyLabel}`}>
                        {keyLabel}
                      </ShortcutKbd>
                    ))}
                  </div>
                </div>
              ))}
            </SettingsCard>
          </section>
        ))}
      </div>
    </>
  );
}
