/**
 * Model & Reasoning Effort Popover rendered from the composer toolbar.
 * Built with `Popover` (never `DropdownMenu`) so the inline search filter and discrete effort slider
 * stay interactive, supports on-demand catalog fetching via React Query with explicit Refresh + Retry,
 * and registers `Mod+M` (open/toggle) and `Mod+T` (cycle effort) with IME composition protection.
 */

import type {
  ModelInfo,
  ProviderCatalogSnapshot,
  ProviderSettings,
} from "@pamu/contracts";
import { ChevronDown, Cpu } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { RollingTriggerLabel } from "@/components/motion";
import { AppPopoverContent } from "@/components/Overlays";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import {
  formatShortcutKeys,
  getShortcutSpec,
  useShortcut,
} from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";
import {
  ModelOptionList,
  ModelPickerErrorBanner,
  ModelPickerHeader,
  ModelPickerInstanceList,
  ModelPickerSearchBar,
  type ProviderInstanceSwitchControl,
  ReasoningEffortSlider,
} from "./ModelPickerSections";
import {
  effortLevelLabelKey,
  filterCatalogModels,
  findSelectedCatalogModel,
  getNextReasoningEffort,
  matchesDefaultModelOption,
  resolveEffectiveReasoningEffort,
} from "./modelCatalogUtils";
import { useProviderCatalog } from "./useProviderCatalog";

export interface ModelPickerContentProps {
  providerLabel: string;
  providerDotClass?: string;
  snapshot: ProviderCatalogSnapshot;
  isLoading: boolean;
  isRefreshing: boolean;
  modelId: string | null;
  reasoningEffort: string | null;
  effortShortcutLabel: string;
  onSelectModel: (
    nextModelId: string | null,
    nextEffort: string | null,
  ) => void;
  onSelectEffort: (nextEffort: string) => void;
  onRefresh: () => void;
  onOpenProviderSettings?: () => void;
  providerSwitcher?: ProviderInstanceSwitchControl;
  initialView?: "models" | "instances";
  modelCatalogDisabled?: boolean;
}

// Renders the interactive popover interior composing header, search, error banner, option list, and effort slider.
export function ModelPickerContent({
  providerLabel,
  providerDotClass = "bg-success",
  snapshot,
  isLoading,
  isRefreshing,
  modelId,
  reasoningEffort,
  effortShortcutLabel,
  onSelectModel,
  onSelectEffort,
  onRefresh,
  onOpenProviderSettings,
  providerSwitcher,
  initialView = "models",
  modelCatalogDisabled = false,
}: ModelPickerContentProps) {
  const { t } = useTranslation();
  const [searchQuery, setSearchQuery] = useState("");
  const [requestedView, setRequestedView] = useState<"models" | "instances">(
    modelCatalogDisabled && providerSwitcher ? "instances" : initialView,
  );
  // Clamps the active view so capability or provider updates never strand the popover on a disabled view.
  const activeView: "models" | "instances" =
    modelCatalogDisabled && providerSwitcher
      ? "instances"
      : !providerSwitcher
        ? "models"
        : requestedView;
  const setActiveView = setRequestedView;
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const [submenuSide, setSubmenuSide] = useState<"left" | "right">("right");
  const submenuCloseTimerRef = useRef<number | null>(null);
  const contentRootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      if (submenuCloseTimerRef.current !== null) {
        window.clearTimeout(submenuCloseTimerRef.current);
      }
    };
  }, []);

  const cancelSubmenuClose = useCallback(() => {
    if (submenuCloseTimerRef.current !== null) {
      window.clearTimeout(submenuCloseTimerRef.current);
      submenuCloseTimerRef.current = null;
    }
  }, []);

  const scheduleSubmenuClose = useCallback(() => {
    cancelSubmenuClose();
    submenuCloseTimerRef.current = window.setTimeout(() => {
      setSubmenuOpen(false);
    }, 140);
  }, [cancelSubmenuClose]);

  const handleHeaderHoverOpenSubmenu = useCallback(() => {
    if (
      !providerSwitcher ||
      providerSwitcher.disabled ||
      providerSwitcher.options.length === 0
    ) {
      return;
    }
    if (typeof window === "undefined") return;
    const rect = contentRootRef.current?.getBoundingClientRect();
    if (!rect) return;
    const submenuWidth = 248;
    const rightSpace = window.innerWidth - rect.right;
    const leftSpace = rect.left;
    if (rightSpace >= submenuWidth + 12) {
      cancelSubmenuClose();
      setSubmenuSide("right");
      setSubmenuOpen(true);
    } else if (leftSpace >= submenuWidth + 12) {
      cancelSubmenuClose();
      setSubmenuSide("left");
      setSubmenuOpen(true);
    }
  }, [cancelSubmenuClose, providerSwitcher]);

  const defaultTitle = t("composer.modelPickerDefaultTitle");
  const filteredModels = useMemo(
    () => filterCatalogModels(snapshot.models, searchQuery),
    [searchQuery, snapshot.models],
  );
  const showDefaultOption = useMemo(
    () => matchesDefaultModelOption(searchQuery, defaultTitle),
    [defaultTitle, searchQuery],
  );

  const selectedModel = useMemo(
    () => findSelectedCatalogModel(snapshot.models, modelId),
    [modelId, snapshot.models],
  );
  const effortLevels = selectedModel?.effortLevels ?? [];
  const activeEffort = useMemo(
    () => resolveEffectiveReasoningEffort(selectedModel, reasoningEffort),
    [reasoningEffort, selectedModel],
  );
  const activeEffortIndex = activeEffort
    ? Math.max(0, effortLevels.indexOf(activeEffort))
    : 0;
  const activeEffortLabel = activeEffort
    ? (() => {
        const key = effortLevelLabelKey(activeEffort);
        return key ? t(key) : activeEffort;
      })()
    : "—";

  const busy = isLoading || isRefreshing;

  // Selects a model and normalizes its effective reasoning effort when switching models.
  const handleChooseModel = (candidate: ModelInfo | null) => {
    if (!candidate) {
      onSelectModel(null, null);
      return;
    }
    onSelectModel(
      candidate.id,
      resolveEffectiveReasoningEffort(candidate, reasoningEffort),
    );
  };

  if (activeView === "instances" && providerSwitcher) {
    return (
      <div
        ref={contentRootRef}
        data-testid="model-picker-content"
        className="flex w-72 flex-col overflow-hidden"
      >
        <ModelPickerInstanceList
          switcher={providerSwitcher}
          compactSubmenu={modelCatalogDisabled}
          onBack={() => setActiveView("models")}
          onOpenProviderSettings={onOpenProviderSettings}
        />
      </div>
    );
  }

  return (
    <div
      ref={contentRootRef}
      data-testid="model-picker-content"
      className="relative flex w-72 flex-col"
    >
      <ModelPickerHeader
        providerLabel={providerLabel}
        providerDotClass={providerDotClass}
        busy={busy}
        onRefresh={onRefresh}
        onOpenProviderSettings={onOpenProviderSettings}
        canSwitchProvider={Boolean(
          providerSwitcher && providerSwitcher.options.length > 0,
        )}
        switchDisabled={Boolean(providerSwitcher?.disabled)}
        switchDisabledReason={providerSwitcher?.disabledReason ?? null}
        onProviderSwitcherMouseEnter={handleHeaderHoverOpenSubmenu}
        onProviderSwitcherMouseLeave={scheduleSubmenuClose}
        onOpenProviderSwitcher={
          providerSwitcher
            ? () => {
                setSubmenuOpen(false);
                setActiveView("instances");
              }
            : undefined
        }
      />

      {submenuOpen && providerSwitcher && (
        <div
          role="menu"
          data-testid="model-picker-provider-submenu"
          onMouseEnter={cancelSubmenuClose}
          onMouseLeave={scheduleSubmenuClose}
          className={
            submenuSide === "right"
              ? "absolute top-0 left-full z-30 pl-1.5"
              : "absolute top-0 right-full z-30 pr-1.5"
          }
        >
          <div className="w-60 overflow-hidden rounded-xl border border-border bg-popover shadow-composer-soft">
            <ModelPickerInstanceList
              switcher={providerSwitcher}
              compactSubmenu
              onBack={() => setSubmenuOpen(false)}
              onOpenProviderSettings={onOpenProviderSettings}
            />
          </div>
        </div>
      )}

      <ModelPickerSearchBar
        searchQuery={searchQuery}
        searchInputRef={searchInputRef}
        listRef={listRef}
        onSearchChange={setSearchQuery}
      />

      {snapshot.error && (
        <ModelPickerErrorBanner
          error={snapshot.error}
          busy={busy}
          onRetry={onRefresh}
        />
      )}

      <ModelOptionList
        listRef={listRef}
        defaultTitle={defaultTitle}
        showDefaultOption={showDefaultOption}
        filteredModels={filteredModels}
        totalModelCount={snapshot.models.length}
        modelId={modelId}
        isLoading={isLoading}
        onChooseModel={handleChooseModel}
      />

      {effortLevels.length >= 2 && (
        <ReasoningEffortSlider
          effortLevels={effortLevels}
          activeEffort={activeEffort}
          activeEffortIndex={activeEffortIndex}
          activeEffortLabel={activeEffortLabel}
          effortShortcutLabel={effortShortcutLabel}
          disabled={busy}
          onSelectEffort={onSelectEffort}
        />
      )}
    </div>
  );
}

export interface ModelPickerPopoverProps {
  providerSettings: ProviderSettings;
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
}: ModelPickerPopoverProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const [internalOpen, setInternalOpen] = useState(false);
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

  const effortShortcutLabel = useMemo(
    () =>
      formatShortcutKeys(
        getShortcutSpec("cycle-reasoning-effort"),
        platform,
      ).join(platform === "macos" ? "" : "+"),
    [platform],
  );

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
      <PopoverTrigger
        disabled={disabled}
        render={
          <Pressable
            type="button"
            disabled={disabled}
            data-testid="model-picker-trigger"
            data-model-id={modelId ?? "default"}
            data-reasoning-effort={activeEffort ?? ""}
            data-composer-collapse-priority="3"
            data-composer-model-control=""
            aria-label={`${t("composer.modelPickerTriggerLabel")}: ${triggerTitle}`}
            title={triggerTitle}
            className="group/model inline-flex h-7 max-w-52 shrink-0 items-center gap-1.5 rounded-md px-2 text-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 data-[composer-compact=true]:w-7 data-[composer-compact=true]:justify-center data-[composer-compact=true]:gap-0 data-[composer-compact=true]:px-0"
          />
        }
      >
        <Cpu
          aria-hidden="true"
          className="hidden size-3.5 shrink-0 text-foreground group-data-[composer-compact=true]/model:inline-block"
        />
        <RollingTriggerLabel
          labelKey={modelId ?? "default"}
          label={triggerLabel}
          className="font-medium text-foreground group-data-[composer-compact=true]/model:hidden"
        />
        {activeEffortLabel && (
          <span
            data-testid="model-picker-trigger-effort"
            data-composer-collapse-priority="1"
            className="shrink-0 whitespace-nowrap text-xs text-muted-foreground data-[composer-compact=true]:hidden group-data-[composer-compact=true]/model:hidden"
          >
            <RollingTriggerLabel
              labelKey={`${modelId ?? "default"}:${activeEffort ?? ""}`}
              label={activeEffortLabel}
            />
          </span>
        )}
        <ChevronDown className="size-3 shrink-0 text-subtle-foreground group-data-[composer-compact=true]/model:hidden" />
      </PopoverTrigger>

      <AppPopoverContent
        align="end"
        side="top"
        sideOffset={6}
        data-testid="model-picker-popover"
        className="w-auto p-0 shadow-composer-soft"
      >
        <ModelPickerContent
          key={`${providerSettings.instanceId ?? providerSettings.provider}:${modelCatalogDisabled ? "disabled" : "enabled"}`}
          providerLabel={providerLabel}
          providerDotClass={providerDotClass}
          modelCatalogDisabled={modelCatalogDisabled}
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
          providerSwitcher={
            providerSwitcher
              ? {
                  ...providerSwitcher,
                  onSelectInstance: (option) => {
                    providerSwitcher.onSelectInstance(option);
                    setOpen(false);
                  },
                }
              : undefined
          }
        />
      </AppPopoverContent>
    </Popover>
  );
}
