/**
 * Reusable Provider instance switcher shared by Settings -> Extensions (Rules & Skills and External MCP).
 * Lets users inspect provider-native MCPs and slash-command skills across all configured instances.
 */
import type { ProviderInstanceConfig } from "@pamu/contracts";
import { cn } from "cn";
import { Check, ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { resolveAccentDotClass } from "@/lib/providerDescriptors";

export interface ExtensionsProviderSelectorProps {
  instances?: readonly ProviderInstanceConfig[];
  selectedInstanceId?: string | null;
  defaultInstanceId?: string | null;
  onSelectInstance?: (instanceId: string) => void;
}

// Dropdown selector switching the active Provider instance scoped for native extensions inspection.
export function ExtensionsProviderSelector({
  instances,
  selectedInstanceId,
  defaultInstanceId = null,
  onSelectInstance,
}: ExtensionsProviderSelectorProps) {
  const { t } = useTranslation();
  if (
    !instances ||
    instances.length === 0 ||
    !selectedInstanceId ||
    !onSelectInstance
  ) {
    return null;
  }
  const active =
    instances.find((inst) => inst.id === selectedInstanceId) ??
    instances[0] ??
    null;
  if (!active) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={t("extensions.providerSelectorLabel")}
            data-testid="extensions-provider-selector"
            className="h-8 gap-2 bg-surface px-3 font-normal"
          />
        }
      >
        <span
          className={cn(
            "size-2 shrink-0 rounded-full",
            resolveAccentDotClass(active.accentColor, active.providerKind),
          )}
        />
        <span className="max-w-44 truncate">{active.displayName}</span>
        <ChevronDown className="size-3.5 text-subtle-foreground" />
      </DropdownMenuTrigger>
      <AppDropdownMenuContent
        align="start"
        side="bottom"
        sideOffset={6}
        className="w-60 rounded-lg p-1.5"
      >
        <DropdownMenuGroup>
          {instances.map((inst) => (
            <AppDropdownMenuItem
              key={inst.id}
              data-testid={`extensions-provider-option-${inst.id}`}
              onClick={() => onSelectInstance(inst.id)}
              className="flex items-center justify-between gap-2 rounded-md px-2.5 py-2"
            >
              <span className="inline-flex min-w-0 items-center gap-2">
                <span
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    resolveAccentDotClass(inst.accentColor, inst.providerKind),
                  )}
                />
                <span className="truncate">{inst.displayName}</span>
                {defaultInstanceId === inst.id && (
                  <span className="shrink-0 rounded-sm bg-surface px-1 py-0.5 text-xs text-muted-foreground">
                    {t("extensions.providerSelectorDefaultBadge")}
                  </span>
                )}
              </span>
              {selectedInstanceId === inst.id && (
                <Check className="size-3.5 shrink-0 text-foreground" />
              )}
            </AppDropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}
