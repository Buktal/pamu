/**
 * Renders the shared sidebar footer across Workspace and Settings modes.
 * Keeps the theme dropdown selector and Settings trigger at fixed right-aligned coordinates
 * so switching views never duplicates the brand logo or shifts footer icons.
 */

import type { ThemePreference } from "@pamu/contracts";
import { cn } from "cn";
import { Monitor, Moon, Settings, Sun } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuRadioItem,
  AppTooltipContent,
  ShortcutTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { TranslationKey } from "@/i18n";
import { formatShortcutLabel, getShortcutSpec } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";

export interface ShellSidebarFooterProps {
  theme: ThemePreference;
  onSelectTheme: (theme: ThemePreference) => void;
  settingsActive: boolean;
  onOpenSettings: () => void;
  leadingSlot?: ReactNode;
}

const THEME_OPTIONS: readonly {
  value: ThemePreference;
  labelKey: TranslationKey;
}[] = [
  { value: "system", labelKey: "settings.themeSystem" },
  { value: "light", labelKey: "settings.themeLight" },
  { value: "dark", labelKey: "settings.themeDark" },
];

// Selects the icon representing the currently active theme preference.
function ThemeIcon({ theme }: { theme: ThemePreference }) {
  if (theme === "light") return <Sun />;
  if (theme === "dark") return <Moon />;
  return <Monitor />;
}

// Shared footer strip pinned to the bottom of both the workspace sidebar and settings navigation rail.
export function ShellSidebarFooter({
  theme,
  onSelectTheme,
  settingsActive,
  onOpenSettings,
  leadingSlot,
}: ShellSidebarFooterProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const shortcutOverrides = useSettingsStore(
    (state) => state.settings.shortcutOverrides,
  );
  const settingsLabel = settingsActive
    ? t("settings.backToWorkspace")
    : t("sidebar.settings");
  const settingsShortcut = formatShortcutLabel(
    getShortcutSpec(settingsActive ? "close-view" : "open-settings"),
    platform,
    shortcutOverrides,
  );
  const isMac = platform === "macos";

  return (
    <div
      data-testid="shell-sidebar-footer"
      className="flex items-center justify-end gap-1.5 pt-2 pr-2.5 pb-4 pl-3.5"
    >
      {leadingSlot}
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger
            render={
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-lg"
                    data-testid="sidebar-theme-toggle"
                    aria-label={t("sidebar.quickTheme")}
                    className="text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                  />
                }
              >
                <ThemeIcon theme={theme} />
              </DropdownMenuTrigger>
            }
          />
          <AppTooltipContent side="top">
            <span className="text-sm">{t("sidebar.quickTheme")}</span>
          </AppTooltipContent>
        </Tooltip>
        <AppDropdownMenuContent side="top" align="end" sideOffset={6}>
          <DropdownMenuRadioGroup
            value={theme}
            onValueChange={(next) => {
              if (next === "system" || next === "light" || next === "dark") {
                onSelectTheme(next);
              }
            }}
          >
            {THEME_OPTIONS.map((option) => (
              <AppDropdownMenuRadioItem
                key={option.value}
                value={option.value}
                className="gap-2"
              >
                <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-3.5">
                  <ThemeIcon theme={option.value} />
                </span>
                <span>{t(option.labelKey)}</span>
              </AppDropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </AppDropdownMenuContent>
      </DropdownMenu>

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
                  "bg-selected text-foreground hover:bg-selected",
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
  );
}
