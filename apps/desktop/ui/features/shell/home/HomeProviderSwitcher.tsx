/**
 * Renders the Home composer trailing provider instance switcher dropdown dynamically driven
 * by all enabled Provider Instances (5 built-ins + multi-account + generic ACP).
 * Displays clean driver name for a single default instance, or custom displayName + semantic accent dot when multiple share a driver.
 */
import { Check, ChevronDown, Settings } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import type { ProviderInstanceState } from "@/features/providers";
import {
  readinessBadgeSpec,
  resolveAccentDotClass,
  resolveInstanceSwitcherLabel,
} from "@/features/providers";
import { cn } from "@/lib/utils";

export interface HomeProviderSwitcherProps {
  instances: readonly ProviderInstanceState[];
  activeInstance: ProviderInstanceState;
  activeLabel: string;
  showActiveAccentDot: boolean;
  onSelectInstance: (instanceId: string) => void;
  onManageProviders: (instanceId: string) => void;
}

// Renders the dynamic multi-instance switcher trigger and dropdown menu for the Home composer toolbar.
export function HomeProviderSwitcher({
  instances,
  activeInstance,
  activeLabel,
  showActiveAccentDot,
  onSelectInstance,
  onManageProviders,
}: HomeProviderSwitcherProps) {
  const { t } = useTranslation();
  const activeBadge = readinessBadgeSpec(activeInstance.readiness.kind);
  const visibleConfigs = instances.map((entry) => entry.instance);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="home-provider-switcher"
            data-active-instance-id={activeInstance.instance.id}
            data-composer-collapse-priority="2"
            data-composer-provider-control=""
            aria-label={`${t("home.switchProviderLabel")}: ${activeLabel}`}
            title={activeLabel}
            className="group/provider shrink-0 gap-1.5 rounded-md px-2 font-normal text-muted-foreground data-[composer-compact=true]:w-7 data-[composer-compact=true]:justify-center data-[composer-compact=true]:gap-0 data-[composer-compact=true]:px-0"
          />
        }
      >
        {activeInstance.isProbing ? (
          <Spinner className="size-3 shrink-0" />
        ) : (
          <span
            data-testid="home-provider-switcher-dot"
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              showActiveAccentDot
                ? resolveAccentDotClass(
                    activeInstance.instance.accentColor,
                    activeInstance.instance.driver,
                  )
                : activeBadge.dotClass,
            )}
          />
        )}
        <span className="max-w-36 truncate whitespace-nowrap text-foreground group-data-[composer-compact=true]/provider:hidden">
          {activeLabel}
        </span>
        {activeInstance.readiness.kind !== "ready" && (
          <span className="whitespace-nowrap text-ui-xs text-muted-foreground group-data-[composer-compact=true]/provider:hidden">
            · {t(activeBadge.labelKey)}
          </span>
        )}
        <ChevronDown className="size-3 shrink-0 text-subtle-foreground group-data-[composer-compact=true]/provider:hidden" />
      </DropdownMenuTrigger>

      <AppDropdownMenuContent
        align="end"
        side="top"
        sideOffset={6}
        className="w-64 rounded-xl p-1.5"
      >
        <DropdownMenuGroup>
          {instances.map((entry) => {
            const entryBadge = readinessBadgeSpec(entry.readiness.kind);
            const isSelected = entry.instance.id === activeInstance.instance.id;
            const driverShortName = t(entry.meta.shortNameKey);
            const display = resolveInstanceSwitcherLabel(
              entry.instance,
              visibleConfigs,
              driverShortName,
            );
            return (
              <AppDropdownMenuItem
                key={entry.instance.id}
                data-testid={`home-provider-option-${entry.instance.id}`}
                onClick={() => onSelectInstance(entry.instance.id)}
                className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2"
              >
                <div className="flex min-w-0 items-center gap-2">
                  {entry.isProbing ? (
                    <Spinner className="size-3 shrink-0" />
                  ) : (
                    <span
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        display.showAccentDot
                          ? resolveAccentDotClass(
                              entry.instance.accentColor,
                              entry.instance.driver,
                            )
                          : entryBadge.dotClass,
                      )}
                    />
                  )}
                  <div className="flex min-w-0 flex-col">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">
                        {display.label}
                      </span>
                      {display.showDriverTag && (
                        <span className="shrink-0 rounded-sm bg-surface px-1 py-0.5 text-ui-xs text-muted-foreground">
                          {driverShortName}
                        </span>
                      )}
                    </div>
                    <span className="truncate text-ui-xs text-muted-foreground">
                      {t(entryBadge.labelKey)}
                    </span>
                  </div>
                </div>
                {isSelected && (
                  <Check className="size-3.5 shrink-0 text-foreground" />
                )}
              </AppDropdownMenuItem>
            );
          })}
        </DropdownMenuGroup>

        <DropdownMenuSeparator className="my-1 bg-border-subtle" />

        <DropdownMenuGroup>
          <AppDropdownMenuItem
            onClick={() => onManageProviders(activeInstance.instance.id)}
            className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-ui-sm text-muted-foreground"
          >
            <Settings className="size-3.5" />
            <span>{t("home.manageProviders")}</span>
          </AppDropdownMenuItem>
        </DropdownMenuGroup>
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}
