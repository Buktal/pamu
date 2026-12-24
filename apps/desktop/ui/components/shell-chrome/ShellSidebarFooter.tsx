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
import { AppTooltipContent } from "@/components/Overlays";
import { Tooltip, TooltipTrigger } from "@/components/ui/tooltip";

export interface ShellSidebarFooterProps {
  theme: ThemePreference;
  onCycleTheme: () => void;
  settingsActive: boolean;
  onOpenSettings: () => void;
}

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

  return (
    <div
      data-testid="shell-sidebar-footer"
      className="flex items-center justify-between gap-2 px-4 pt-2 pb-4 pr-3"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <span
          aria-hidden="true"
          className="flex size-6 shrink-0 items-center justify-center text-muted-foreground"
        >
          <Laptop className="size-4" />
        </span>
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
            <span className="text-sm">{t("sidebar.quickTheme")}</span>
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
                disabled={settingsActive}
                onClick={onOpenSettings}
                className={cn(
                  "text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
                  settingsActive &&
                    "bg-selected text-foreground disabled:opacity-100",
                )}
              />
            }
          >
            <Settings />
          </TooltipTrigger>
          <AppTooltipContent side="top">
            <span className="text-sm">{t("sidebar.settings")}</span>
          </AppTooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}
