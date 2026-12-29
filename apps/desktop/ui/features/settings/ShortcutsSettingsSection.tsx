/**
 * Settings -> Keyboard shortcuts read-only reference page.
 * Renders a calm single-column stack of two cards (Global, Chat & input) with quiet
 * in-card header strips, subtle row hover feedback, separated alternative keys, and tactile keycaps.
 */

import { Fragment, useId } from "react";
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
  separator?: "/";
}

interface ShortcutGroupCardProps {
  title: string;
  rows: readonly ShortcutDisplayRow[];
}

// Renders one grouped read-only shortcut card with a lifted surface header strip.
function ShortcutGroupCard({ title, rows }: ShortcutGroupCardProps) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="min-w-0">
      <SettingsCard divided={false}>
        <div className="border-b border-border bg-surface px-4 py-2.5">
          <h3
            id={headingId}
            className="text-sm font-medium text-muted-foreground"
          >
            {title}
          </h3>
        </div>
        <div className="divide-y divide-border">
          {rows.map((row) => (
            <div
              key={row.id}
              data-testid={`shortcut-row-${row.id}`}
              className="flex min-h-10 items-center justify-between gap-4 px-4 py-2.5 transition-colors hover:bg-hover"
            >
              <span className="min-w-0 text-base text-foreground">
                {row.label}
              </span>
              <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
                {row.keys.map((keyLabel, index) => (
                  <Fragment key={`${row.id}-${keyLabel}`}>
                    {row.separator && index > 0 && (
                      <span
                        aria-hidden="true"
                        className="px-0.5 text-xs text-subtle-foreground select-none"
                      >
                        {row.separator}
                      </span>
                    )}
                    <ShortcutKbd className="h-6 min-w-6 rounded-md px-1.5">
                      {keyLabel}
                    </ShortcutKbd>
                  </Fragment>
                ))}
              </span>
            </div>
          ))}
        </div>
      </SettingsCard>
    </section>
  );
}

// Renders read-only shortcuts split into balanced Global and Chat & input cards.
export function ShortcutsSettingsSection() {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const modKey = platform === "macos" ? "⌘" : "Ctrl";
  const shiftKey = platform === "macos" ? "⇧" : "Shift";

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

  const globalRows = scopedRows("global");
  const chatAndInputRows: ShortcutDisplayRow[] = [
    ...scopedRows("thread"),
    ...scopedRows("composer"),
    {
      id: "composer-send",
      label: t("settings.shortcutComposerSend"),
      keys: ["Enter"],
    },
    {
      id: "composer-newline",
      label: t("settings.shortcutComposerNewline"),
      keys: [shiftKey, "Enter"],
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
      separator: "/",
    },
    {
      id: "terminal-link-open",
      label: t("settings.shortcutTerminalLinkOpen"),
      keys: [
        platform === "macos" ? "⌥" : "Alt",
        t("settings.shortcutClickKey"),
      ],
    },
  ];

  return (
    <>
      <SettingsPageHeader title={t("settings.shortcutsTitle")} />

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
        <ShortcutGroupCard
          title={t("settings.shortcutsGroupGlobal")}
          rows={globalRows}
        />
        <ShortcutGroupCard
          title={t("settings.shortcutsGroupChatInput")}
          rows={chatAndInputRows}
        />
      </div>
    </>
  );
}
