/**
 * Model & Reasoning Effort Popover rendered from the composer toolbar.
 * Built with `Popover` (never `DropdownMenu`) so the inline search filter and discrete effort slider
 * stay interactive, hydrates cached per-instance quota windows on demand without background polling,
 * and registers `Mod+M` (open/toggle) and `Mod+T` (cycle effort) with IME composition protection.
 */

import type {
  ModelInfo,
  ProviderAccentColor,
  ProviderCatalogSnapshot,
  ProviderKind,
  ProviderLaunchSpec,
} from "@pamu/contracts";
import { cn } from "cn";
import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/agent-avatar";
import { Pressable } from "@/components/Button";
import { RollingTriggerLabel } from "@/components/motion";
import {
  AppPopoverContent,
  AppTooltipContent,
  ShortcutTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import {
  formatShortcutLabel,
  getShortcutSpec,
  useShortcut,
} from "@/lib/shortcuts";
import { useProviderRuntimeQuotaMap, useSettingsStore } from "@/state";
import { ModelPickerContent } from "./ModelPickerContent";
import type { ProviderInstanceSwitchControl } from "./ModelPickerSections";
import {
  effortLevelLabelKey,
  findSelectedCatalogModel,
  getNextReasoningEffort,
  resolveEffectiveReasoningEffort,
} from "./modelCatalogUtils";
import {
  findHighUsageQuotaWindow,
  type HighQuotaUsageMatch,
} from "./quotaSwitcherModel";
import { useProviderCatalog } from "./useProviderCatalog";

export { ModelPickerContent };

export interface ModelPickerPopoverProps {
  providerSettings: ProviderLaunchSpec;
  providerLabel: string;
  providerDotClass?: string;
  workspacePath: string | null;
  modelId: string | null;
  reasoningEffort: string | null;
  disabled?: boolean;
  shortcutEnabled?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onChange: (next: {
    modelId: string | null;
    reasoningEffort: string | null;
  }) => void;
  onOpenProviderSettings?: () => void;
  onCatalogChange?: (snapshot: ProviderCatalogSnapshot) => void;
  providerSwitcher?: ProviderInstanceSwitchControl;
  /** Disables model/effort selection when the active provider has no catalog while still allowing provider switching. */
  modelCatalogDisabled?: boolean;
  /** Preferred popover placement relative to the composer trigger. */
  side?: "top" | "bottom";
}

// Cycles reasoning effort synchronously when the selected model is loaded, or lazily loads the catalog once on demand.
export function cycleReasoningEffortOnDemand(params: {
  selectedModel: ModelInfo | null;
  modelId: string | null;
  reasoningEffort: string | null;
  workspacePath: string | null;
  disabled: boolean;
  catalogFetchedAt: number | null;
  inFlightRef: { current: boolean };
  mountedRef: { current: boolean };
  getLatestState: () => {
    modelId: string | null;
    reasoningEffort: string | null;
    disabled: boolean;
    onChange: ModelPickerPopoverProps["onChange"];
  };
  ensureLoaded: () => Promise<ProviderCatalogSnapshot>;
}): boolean {
  const {
    selectedModel,
    modelId,
    reasoningEffort,
    workspacePath,
    disabled,
    catalogFetchedAt,
    inFlightRef,
    mountedRef,
    getLatestState,
    ensureLoaded,
  } = params;
  if (selectedModel !== null) {
    const nextEffort = getNextReasoningEffort(selectedModel, reasoningEffort);
    if (!nextEffort) return false;
    getLatestState().onChange({ modelId, reasoningEffort: nextEffort });
    return true;
  }
  if (
    disabled ||
    !modelId?.trim() ||
    !workspacePath?.trim() ||
    catalogFetchedAt !== null ||
    inFlightRef.current
  ) {
    return false;
  }
  inFlightRef.current = true;
  void ensureLoaded()
    .then((loaded) => {
      const latest = getLatestState();
      if (!mountedRef.current || latest.disabled) return;
      const resolvedModel = findSelectedCatalogModel(
        loaded.models,
        latest.modelId,
      );
      const nextEffort = getNextReasoningEffort(
        resolvedModel,
        latest.reasoningEffort,
      );
      if (nextEffort) {
        latest.onChange({
          modelId: latest.modelId,
          reasoningEffort: nextEffort,
        });
      }
    })
    .finally(() => {
      inFlightRef.current = false;
    });
  return true;
}

// Renders the composer toolbar trigger button with AgentAvatar, optional >=90% dot, model/effort labels, and tooltip.
function ModelPickerTriggerButton({
  triggerRef,
  isOpen,
  disabled,
  modelId,
  activeEffort,
  triggerLabel,
  triggerTitle,
  activeEffortLabel,
  accentColor,
  providerKind,
  activeHighUsage,
  pickerShortcutLabel,
  isMac,
}: {
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  isOpen: boolean;
  disabled: boolean;
  modelId: string | null;
  activeEffort: string | null;
  triggerLabel: string;
  triggerTitle: string;
  activeEffortLabel: string | null;
  accentColor?: ProviderAccentColor | null;
  providerKind?: ProviderKind;
  activeHighUsage: HighQuotaUsageMatch | null;
  pickerShortcutLabel: string;
  isMac: boolean;
}) {
  const { t } = useTranslation();
  return (
    <Tooltip disabled={isOpen}>
      <TooltipTrigger
        render={
          <PopoverTrigger
            disabled={disabled}
            render={
              <Pressable
                ref={triggerRef}
                type="button"
                disabled={disabled}
                data-testid="model-picker-trigger"
                data-model-id={modelId ?? "default"}
                data-reasoning-effort={activeEffort ?? ""}
                data-composer-collapse-priority="3"
                data-composer-model-control=""
                aria-label={`${t("composer.modelPickerTriggerLabel")}: ${triggerTitle}`}
                className="group/model inline-flex h-7 max-w-52 shrink-0 items-center justify-center gap-1 rounded-lg pr-1.5 pl-2 text-base text-muted-foreground transition-colors hover:bg-hover hover:text-foreground data-popup-open:bg-hover data-popup-open:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 data-[composer-compact=true]:w-7 data-[composer-compact=true]:justify-center data-[composer-compact=true]:gap-0 data-[composer-compact=true]:px-0"
              />
            }
          >
            <AgentAvatar
              color={accentColor}
              providerKind={providerKind}
              motionPaused
              className="size-4 shrink-0"
            />
            {activeHighUsage && (
              <span
                aria-hidden="true"
                data-testid="model-picker-high-quota-dot"
                className={cn(
                  "size-1.5 shrink-0 rounded-full group-data-[composer-compact=true]/model:hidden",
                  activeHighUsage.usedPercent >= 100
                    ? "bg-destructive"
                    : "bg-warning",
                )}
              />
            )}
            <RollingTriggerLabel
              labelKey={modelId ?? "default"}
              label={triggerLabel}
              className="font-normal text-foreground group-data-[composer-compact=true]/model:hidden"
            />
            {activeEffortLabel && (
              <span
                data-testid="model-picker-trigger-effort"
                data-composer-collapse-priority="1"
                className="shrink-0 whitespace-nowrap text-base text-muted-foreground data-[composer-compact=true]:hidden group-data-[composer-compact=true]/model:hidden"
              >
                <RollingTriggerLabel
                  labelKey={`${modelId ?? "default"}:${activeEffort ?? ""}`}
                  label={activeEffortLabel}
                />
              </span>
            )}
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground group-data-[composer-compact=true]/model:hidden" />
          </PopoverTrigger>
        }
      />
      <AppTooltipContent side="top">
        <ShortcutTooltipContent
          label={t("composer.modelPickerTriggerLabel")}
          shortcut={pickerShortcutLabel}
          isMac={isMac}
        />
      </AppTooltipContent>
    </Tooltip>
  );
}

// Composer bottom-right model & reasoning effort Popover with on-demand catalog fetching and Mod+M / Mod+T shortcuts.
export function ModelPickerPopover({
  providerSettings,
  providerLabel,
  providerDotClass,
  workspacePath,
  modelId,
  reasoningEffort,
  disabled = false,
  shortcutEnabled = true,
  open: controlledOpen,
  onOpenChange,
  onChange,
  onOpenProviderSettings,
  onCatalogChange,
  providerSwitcher,
  modelCatalogDisabled = false,
  side = "top",
}: ModelPickerPopoverProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const instanceKey =
    providerSettings.instanceId?.trim() || providerSettings.provider;
  const instanceConfig = useSettingsStore(
    (state) => state.settings.providerInstances[instanceKey],
  );
  const [internalOpen, setInternalOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const isOpen = controlledOpen ?? internalOpen;

  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) {
        setInternalOpen(next);
      }
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );

  // Hydrates cached per-instance quota windows from the shared local runtime-status store (zero polling).
  const cachedQuotaByInstance = useProviderRuntimeQuotaMap({
    enabled: Boolean(providerSwitcher),
  });
  const hydratedProviderSwitcher = useMemo<
    ProviderInstanceSwitchControl | undefined
  >(() => {
    if (!providerSwitcher) return undefined;
    return {
      ...providerSwitcher,
      options: providerSwitcher.options.map((option) =>
        option.quotaWindows !== undefined
          ? option
          : cachedQuotaByInstance[option.instanceId]
            ? {
                ...option,
                quotaWindows: cachedQuotaByInstance[option.instanceId],
              }
            : option,
      ),
    };
  }, [cachedQuotaByInstance, providerSwitcher]);

  const activeQuotaWindows =
    hydratedProviderSwitcher?.options.find(
      (opt) => opt.instanceId === hydratedProviderSwitcher.currentInstanceId,
    )?.quotaWindows ?? cachedQuotaByInstance[instanceKey];
  const activeHighUsage = useMemo(
    () => findHighUsageQuotaWindow(activeQuotaWindows),
    [activeQuotaWindows],
  );

  // Strictly on demand: fetch catalog only when supported and the popover opens, refreshes, or Mod+T needs metadata.
  const { snapshot, isLoading, isRefreshing, refresh, ensureLoaded } =
    useProviderCatalog({
      settings: providerSettings,
      workspacePath,
      enabled: isOpen && !modelCatalogDisabled,
    });

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const ensureLoadedInFlightRef = useRef(false);
  const latestShortcutStateRef = useRef({
    modelId,
    reasoningEffort,
    disabled,
    onChange,
  });
  latestShortcutStateRef.current = {
    modelId,
    reasoningEffort,
    disabled,
    onChange,
  };

  useEffect(() => {
    onCatalogChange?.(snapshot);
  }, [onCatalogChange, snapshot]);

  const selectedModel = useMemo(
    () => findSelectedCatalogModel(snapshot.models, modelId),
    [modelId, snapshot.models],
  );
  const activeEffort = useMemo(() => {
    if (selectedModel !== null) {
      return resolveEffectiveReasoningEffort(selectedModel, reasoningEffort);
    }
    return reasoningEffort?.trim() || null;
  }, [reasoningEffort, selectedModel]);
  const activeEffortLabel = useMemo(() => {
    if (!activeEffort) return null;
    const key = effortLevelLabelKey(activeEffort);
    return key ? t(key) : activeEffort;
  }, [activeEffort, t]);

  const shortcutOverrides = useSettingsStore(
    (state) => state.settings.shortcutOverrides,
  );
  const pickerShortcutLabel = useMemo(
    () =>
      formatShortcutLabel(
        getShortcutSpec("open-model-picker"),
        platform,
        shortcutOverrides,
      ),
    [platform, shortcutOverrides],
  );
  const effortShortcutLabel = useMemo(
    () =>
      formatShortcutLabel(
        getShortcutSpec("cycle-reasoning-effort"),
        platform,
        shortcutOverrides,
      ),
    [platform, shortcutOverrides],
  );
  const isMac = platform === "macos";

  // Registers scoped Mod+M (toggle picker) and Mod+T (cycle reasoning effort) via `appShortcutRegistry`.
  useShortcut(
    "open-model-picker",
    () => {
      setOpen(!isOpen);
      return true;
    },
    {
      scope: "composer",
      enabled: shortcutEnabled && !disabled,
      allowWhenModalOpen: false,
      containerRef: triggerRef,
    },
  );
  useShortcut(
    "cycle-reasoning-effort",
    () =>
      cycleReasoningEffortOnDemand({
        selectedModel,
        modelId,
        reasoningEffort,
        workspacePath,
        disabled,
        catalogFetchedAt: snapshot.fetchedAt,
        inFlightRef: ensureLoadedInFlightRef,
        mountedRef,
        getLatestState: () => latestShortcutStateRef.current,
        ensureLoaded,
      }),
    {
      scope: "composer",
      enabled: shortcutEnabled && !disabled && !modelCatalogDisabled,
      allowWhenModalOpen: false,
      containerRef: triggerRef,
    },
  );

  const triggerLabel =
    selectedModel?.displayName ??
    modelId ??
    t("composer.modelPickerDefaultTrigger");
  const triggerTitle = activeEffortLabel
    ? `${triggerLabel} · ${activeEffortLabel}`
    : triggerLabel;

  return (
    <Popover open={isOpen} onOpenChange={setOpen}>
      <ModelPickerTriggerButton
        triggerRef={triggerRef}
        isOpen={isOpen}
        disabled={disabled}
        modelId={modelId}
        activeEffort={activeEffort}
        triggerLabel={triggerLabel}
        triggerTitle={triggerTitle}
        activeEffortLabel={activeEffortLabel}
        accentColor={instanceConfig?.accentColor}
        providerKind={instanceConfig?.providerKind ?? providerSettings.provider}
        activeHighUsage={activeHighUsage}
        pickerShortcutLabel={pickerShortcutLabel}
        isMac={isMac}
      />

      <AppPopoverContent
        align="end"
        side={side}
        sideOffset={4}
        data-testid="model-picker-popover"
        className="w-auto rounded-lg bg-menu p-0 shadow-md"
      >
        <ModelPickerContent
          key={`${providerSettings.instanceId ?? providerSettings.provider}:${modelCatalogDisabled ? "disabled" : "enabled"}`}
          providerLabel={providerLabel}
          providerAccentColor={instanceConfig?.accentColor ?? null}
          providerKind={
            instanceConfig?.providerKind ?? providerSettings.provider
          }
          providerDotClass={providerDotClass}
          modelCatalogDisabled={modelCatalogDisabled}
          hiddenModels={instanceConfig?.hiddenModels}
          favoriteModels={instanceConfig?.favoriteModels}
          snapshot={snapshot}
          isLoading={isLoading}
          isRefreshing={isRefreshing}
          modelId={modelId}
          reasoningEffort={reasoningEffort}
          effortShortcutLabel={effortShortcutLabel}
          onSelectModel={(nextModelId, nextEffort) => {
            onChange({ modelId: nextModelId, reasoningEffort: nextEffort });
            setOpen(false);
          }}
          onSelectEffort={(nextEffort) => {
            onChange({ modelId, reasoningEffort: nextEffort });
          }}
          onRefresh={() => void refresh()}
          onOpenProviderSettings={
            onOpenProviderSettings
              ? () => {
                  setOpen(false);
                  onOpenProviderSettings();
                }
              : undefined
          }
          providerSwitcher={hydratedProviderSwitcher}
        />
      </AppPopoverContent>
    </Popover>
  );
}
