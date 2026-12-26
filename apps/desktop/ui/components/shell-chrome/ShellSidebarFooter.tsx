/**
 * Renders the shared sidebar footer across Workspace and Settings modes.
 * Keeps the local workbench label, theme toggle, and Settings trigger
 * at fixed coordinates so switching views never duplicates the brand logo or shifts footer icons.
 */

import type { ThemePreference } from "@pamu/contracts";
import { cn } from "cn";
import { Monitor, Moon, Settings, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  ShortcutTooltipContent,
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
  const settingsLabel = settingsActive
    ? t("settings.backToWorkspace")
    : t("sidebar.settings");
  const settingsShortcut = formatShortcutLabel(
    getShortcutSpec(settingsActive ? "close-view" : "open-settings"),
    platform,
  );
  const isMac = platform === "macos";
  const themeTooltip = `${t("sidebar.quickTheme")} · ${t(THEME_MODE_LABEL_KEY[theme])}`;

  return (
    <div
      data-testid="shell-sidebar-footer"
      className="flex items-center justify-between gap-2 pt-2 pr-2.5 pb-4 pl-3.5"
    >
      <div className="flex min-w-0 items-center px-2.5">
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
                aria-label={settingsLabel}
                aria-current={settingsActive ? "page" : undefined}
                data-active={settingsActive ? "true" : undefined}
                onClick={onOpenSettings}
                className={cn(
                  "text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
                  settingsActive &&
                    "bg-selected text-foreground hover:bg-secondary-hover",
                )}
              />
            }
          >
            <Settings />
          </TooltipTrigger>
          <AppTooltipContent side="top">
            <ShortcutTooltipContent
              label={settingsLabel}
              shortcut={settingsShortcut}
              isMac={isMac}
            />
          </AppTooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}
