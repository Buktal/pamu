/**
 * Reusable Provider instance switcher shared by Settings -> Extensions views (MCP servers, Skills, and Rules).
 * Lets users inspect provider-native MCPs and slash-command skills across all configured instances via `AppSelect`.
 */
import type { ProviderInstanceConfig } from "@pamu/contracts";
import { cn } from "cn";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { AppSelect, type AppSelectOption } from "@/components/FormField";
import { resolveAccentDotClass } from "@/lib/providerDescriptors";

export interface ExtensionsProviderSelectorProps {
  instances?: readonly ProviderInstanceConfig[];
  selectedInstanceId?: string | null;
  defaultInstanceId?: string | null;
  onSelectInstance?: (instanceId: string) => void;
}

// AppSelect switcher choosing the active Provider instance scoped for native extensions inspection.
export function ExtensionsProviderSelector({
  instances,
  selectedInstanceId,
  defaultInstanceId = null,
  onSelectInstance,
}: ExtensionsProviderSelectorProps) {
  const { t } = useTranslation();

  const options = useMemo<AppSelectOption<string>[]>(
    () =>
      (instances ?? []).map((inst) => ({
        value: inst.id,
        testId: `extensions-provider-option-${inst.id}`,
        icon: (
          <span
            className={cn(
              "size-2 shrink-0 rounded-full",
              resolveAccentDotClass(inst.accentColor, inst.providerKind),
            )}
          />
        ),
        label:
          defaultInstanceId === inst.id ? (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <span className="truncate">{inst.displayName}</span>
              <span className="shrink-0 text-xs text-subtle-foreground">
                ({t("extensions.providerSelectorDefaultBadge")})
              </span>
            </span>
          ) : (
            inst.displayName
          ),
      })),
    [defaultInstanceId, instances, t],
  );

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
    <AppSelect
      value={active.id}
      onValueChange={onSelectInstance}
      options={options}
      ariaLabel={t("extensions.providerSelectorLabel")}
      align="start"
      testId="extensions-provider-selector"
      triggerClassName="w-48"
      popupClassName="min-w-52"
    />
  );
}
