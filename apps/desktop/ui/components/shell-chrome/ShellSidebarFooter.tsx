/**
 * Renders the shared sidebar footer across Workspace and Settings modes.
 * Keeps the local workbench indicator (non-brand icon), theme toggle, and Settings trigger
 * at fixed coordinates so switching views never duplicates the brand logo or shifts footer icons.
 */

import type { ThemePreference } from "@pamu/contracts";
import { cn } from "cn";
import { Laptop, Monitor, Moon, Settings, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ShortcutKbd } from "@/components/FormField";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import type { TranslationKey } from "@/i18n";
import { formatShortcutLabel, getShortcutSpec } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";

export interface ShellSidebarFooterProps {
  theme: ThemePreference;
  onCycleTheme: () => void;
  settingsActive: boolean;
  onOpenSettings: () => void;
}

const THEME_MODE_LABEL_KEY: Record<ThemePreference, TranslationKey> = {
  system: "settings.themeSystem",
  light: "settings.themeLight",
  dark: "settings.themeDark",
};

// Selects the icon representing the currently active theme preference.
function ThemeIcon({ theme }: { theme: ThemePreference }) {
  if (theme === "light") return <Sun />;
  if (theme === "dark") return <Moon />;
  return <Monitor />;
}

// Shared footer strip pinned to the bottom of both the workspace sidebar and settings navigation rail.
export function ShellSidebarFooter({
  theme,
  onCycleTheme,
  settingsActive,
  onOpenSettings,
}: ShellSidebarFooterProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const settingsShortcut = formatShortcutLabel(
    getShortcutSpec("open-settings"),
    platform,
  );
  const themeTooltip = `${t("sidebar.quickTheme")} · ${t(THEME_MODE_LABEL_KEY[theme])}`;

  return (
    <div
      data-testid="shell-sidebar-footer"
      className="flex items-center justify-between gap-2 pt-2 pr-3 pb-4 pl-2"
    >
      <div className="flex min-w-0 items-center gap-2 px-2.5">
        <Laptop
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
        />
        <span className="truncate text-base font-medium text-sidebar-foreground">
          {t("sidebar.localLabel")}
        </span>
      </div>

      <div className="flex items-center gap-1.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                data-testid="sidebar-theme-toggle"
                aria-label={t("sidebar.quickTheme")}
                onClick={onCycleTheme}
                className="text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              />
            }
          >
            <ThemeIcon theme={theme} />
          </TooltipTrigger>
          <AppTooltipContent side="top">
            <span className="text-sm">{themeTooltip}</span>
          </AppTooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                data-testid="sidebar-settings-button"
                aria-label={t("sidebar.settings")}
                aria-current={settingsActive ? "page" : undefined}
                data-active={settingsActive ? "true" : undefined}
                onClick={() => {
                  if (!settingsActive) onOpenSettings();
                }}
                className={cn(
                  "text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
                  settingsActive &&
                    "bg-selected text-foreground hover:bg-selected",
                )}
              />
            }
          >
            <Settings />
          </TooltipTrigger>
          <AppTooltipContent side="top">
            <span className="flex items-center gap-2 text-sm">
              <span>{t("sidebar.settings")}</span>
              <ShortcutKbd className="text-xs">{settingsShortcut}</ShortcutKbd>
            </span>
          </AppTooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}
