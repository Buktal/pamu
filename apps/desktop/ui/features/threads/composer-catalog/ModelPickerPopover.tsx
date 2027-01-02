/**
 * Model & Reasoning Effort Popover rendered from the composer toolbar.
 * Built with `Popover` (never `DropdownMenu`) so the inline search filter and discrete effort slider
 * stay interactive, supports on-demand catalog fetching via React Query with explicit Refresh + Retry,
 * and registers `Mod+M` (open/toggle) and `Mod+T` (cycle effort) with IME composition protection.
 */

import type {
  ModelInfo,
  ProviderAccentColor,
  ProviderCatalogSnapshot,
  ProviderKind,
  ProviderLaunchSpec,
} from "@pamu/contracts";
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
import type { TranslationKey } from "@/i18n";
import {
  formatShortcutLabel,
  getShortcutSpec,
  isImeComposing,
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
  applyInstanceModelPreferences,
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
  providerAccentColor?: ProviderAccentColor | null;
  providerKind?: ProviderKind;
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
  hiddenModels?: readonly string[];
  favoriteModels?: readonly string[];
}

// Checks whether a pointer coordinate stays inside the submenu trigger, panel, or connecting hover corridor.
function isPointInSubmenuCorridor(
  x: number,
  y: number,
  triggerRect: DOMRect,
  submenuRect: DOMRect,
  submenuSide: "left" | "right",
): boolean {
  const isPointInRect = (rect: DOMRect, pad = 4): boolean =>
    x >= rect.left - pad &&
    x <= rect.right + pad &&
    y >= rect.top - pad &&
    y <= rect.bottom + pad;
  if (isPointInRect(triggerRect) || isPointInRect(submenuRect)) {
    return true;
  }
  const corridorLeft = Math.min(triggerRect.right, submenuRect.left) - 4;
  const corridorRight = Math.max(triggerRect.left, submenuRect.right) + 4;
  const corridorTop = Math.min(triggerRect.top, submenuRect.top) - 6;
  const corridorBottom = Math.max(triggerRect.bottom, submenuRect.bottom) + 6;
  const inHorizontalBridge =
    submenuSide === "right"
      ? x >= triggerRect.left && x <= submenuRect.right
      : x >= submenuRect.left && x <= triggerRect.right;
  return (
    inHorizontalBridge &&
    x >= corridorLeft &&
    x <= corridorRight &&
    y >= corridorTop &&
    y <= corridorBottom
  );
}

// Resolves the discrete reasoning effort label and index for the selected model.
function resolveModelPickerEffortView(
  selectedModel: ModelInfo | null,
  reasoningEffort: string | null,
  t: (key: TranslationKey) => string,
) {
  const effortLevels = selectedModel?.effortLevels ?? [];
  const activeEffort = resolveEffectiveReasoningEffort(
    selectedModel,
    reasoningEffort,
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
  return { effortLevels, activeEffort, activeEffortIndex, activeEffortLabel };
}

// Renders the floating cascading provider-instance submenu anchored beside the picker popover.
function ModelPickerProviderSubmenu({
  submenuRef,
  submenuSide,
  ariaLabel,
  switcher,
  onClose,
  onOpenProviderSettings,
}: {
  submenuRef: React.RefObject<HTMLDivElement | null>;
  submenuSide: "left" | "right";
  ariaLabel: string;
  switcher: ProviderInstanceSwitchControl;
  onClose: () => void;
  onOpenProviderSettings?: () => void;
}) {
  return (
    <div
      ref={submenuRef}
      role="dialog"
      aria-label={ariaLabel}
      data-testid="model-picker-provider-submenu"
      className={
        submenuSide === "right"
          ? "absolute top-0 left-full z-30 pl-1.5"
          : "absolute top-0 right-full z-30 pr-1.5"
      }
    >
      <div className="max-h-[min(20rem,calc(100dvh-2rem))] w-60 overflow-y-auto rounded-lg border border-border bg-menu p-1 shadow-md">
        <ModelPickerInstanceList
          switcher={switcher}
          compactSubmenu
          onBack={onClose}
          onOpenProviderSettings={onOpenProviderSettings}
        />
      </div>
    </div>
  );
}

// Returns whether a capture-phase keydown should close the provider submenu without breaking IME composition.
function shouldCloseSubmenuOnEscape(
  submenuOpen: boolean,
  event: React.KeyboardEvent<HTMLDivElement>,
): boolean {
  return (
    submenuOpen && event.key === "Escape" && !isImeComposing(event.nativeEvent)
  );
}

// Renders the interactive popover interior composing header, search, error banner, option list, and effort slider.
export function ModelPickerContent({
  providerLabel,
  providerAccentColor = null,
  providerKind,
  providerDotClass = "bg-subtle-foreground",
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
  hiddenModels,
  favoriteModels,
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
  const contentRootRef = useRef<HTMLDivElement | null>(null);
  const providerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const submenuRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  // Keeps the cascading provider submenu open while pointer moves within trigger, submenu, or connecting corridor.
  useEffect(() => {
    if (!submenuOpen || typeof window === "undefined") return;
    const handlePointerMove = (event: PointerEvent) => {
      const triggerRect = providerTriggerRef.current?.getBoundingClientRect();
      const submenuRect = submenuRef.current?.getBoundingClientRect();
      if (!triggerRect || !submenuRect) return;
      if (
        isPointInSubmenuCorridor(
          event.clientX,
          event.clientY,
          triggerRect,
          submenuRect,
          submenuSide,
        )
      ) {
        return;
      }
      setSubmenuOpen(false);
    };
    window.addEventListener("pointermove", handlePointerMove, {
      passive: true,
    });
    return () => window.removeEventListener("pointermove", handlePointerMove);
  }, [submenuOpen, submenuSide]);

  // Handles Escape inside the popover capture phase so closing the submenu preserves the outer picker.
  const handleContentKeyDownCapture = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (!shouldCloseSubmenuOnEscape(submenuOpen, event)) return;
      event.preventDefault();
      event.stopPropagation();
      setSubmenuOpen(false);
      providerTriggerRef.current?.focus();
    },
    [submenuOpen],
  );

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
      setSubmenuSide("right");
      setSubmenuOpen(true);
    } else if (leftSpace >= submenuWidth + 12) {
      setSubmenuSide("left");
      setSubmenuOpen(true);
    }
  }, [providerSwitcher]);

  const defaultTitle = t("composer.modelPickerDefaultTitle");
  const preferredCatalog = useMemo(
    () =>
      applyInstanceModelPreferences(snapshot.models, {
        hiddenModels,
        favoriteModels,
        activeModelId: modelId,
      }),
    [favoriteModels, hiddenModels, modelId, snapshot.models],
  );
  const filteredModels = useMemo(
    () => filterCatalogModels(preferredCatalog.models, searchQuery),
    [preferredCatalog.models, searchQuery],
  );
  const showDefaultOption = useMemo(
    () => matchesDefaultModelOption(searchQuery, defaultTitle),
    [defaultTitle, searchQuery],
  );

  const selectedModel = useMemo(
    () => findSelectedCatalogModel(snapshot.models, modelId),
    [modelId, snapshot.models],
  );
  const { effortLevels, activeEffort, activeEffortIndex, activeEffortLabel } =
    useMemo(
      () => resolveModelPickerEffortView(selectedModel, reasoningEffort, t),
      [reasoningEffort, selectedModel, t],
    );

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

  const inlineProviderSwitcher = useMemo<
    ProviderInstanceSwitchControl | undefined
  >(
    () =>
      providerSwitcher
        ? {
            ...providerSwitcher,
            onSelectInstance: (option) => {
              // Keep the popover open on the newly selected agent so users can pick a model/effort immediately.
              setSubmenuOpen(false);
              setSearchQuery("");
              setActiveView("models");
              providerSwitcher.onSelectInstance(option);
            },
          }
        : undefined,
    [providerSwitcher],
  );

  if (activeView === "instances" && inlineProviderSwitcher) {
    return (
      <div
        ref={contentRootRef}
        data-testid="model-picker-content"
        onKeyDownCapture={handleContentKeyDownCapture}
        className="flex w-72 flex-col overflow-hidden rounded-lg p-1"
      >
        <ModelPickerInstanceList
          switcher={inlineProviderSwitcher}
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
      onKeyDownCapture={handleContentKeyDownCapture}
      className="relative flex w-72 flex-col rounded-lg p-1"
    >
      <ModelPickerHeader
        providerLabel={providerLabel}
        providerAccentColor={providerAccentColor}
        providerKind={providerKind}
        providerDotClass={providerDotClass}
        busy={busy}
        onRefresh={onRefresh}
        onOpenProviderSettings={onOpenProviderSettings}
        canSwitchProvider={Boolean(
          inlineProviderSwitcher && inlineProviderSwitcher.options.length > 0,
        )}
        submenuOpen={submenuOpen}
        switchDisabled={Boolean(inlineProviderSwitcher?.disabled)}
        switchDisabledReason={inlineProviderSwitcher?.disabledReason ?? null}
        providerSwitcherTriggerRef={providerTriggerRef}
        onProviderSwitcherMouseEnter={handleHeaderHoverOpenSubmenu}
        onOpenProviderSwitcher={
          inlineProviderSwitcher
            ? () => {
                setSubmenuOpen(false);
                setActiveView("instances");
              }
            : undefined
        }
      />

      {submenuOpen && inlineProviderSwitcher && (
        <ModelPickerProviderSubmenu
          submenuRef={submenuRef}
          submenuSide={submenuSide}
          ariaLabel={t("providerSwitch.switchProviderHeading")}
          switcher={inlineProviderSwitcher}
          onClose={() => setSubmenuOpen(false)}
          onOpenProviderSettings={onOpenProviderSettings}
        />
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
        favoriteIds={preferredCatalog.favoriteIds}
        totalModelCount={preferredCatalog.models.length}
        modelId={modelId}
        isLoading={isLoading}
        onChooseModel={handleChooseModel}
      />

      {effortLevels.length >= 2 && (
        <>
          <hr className="-mx-1 my-1 h-px shrink-0 border-0 bg-border-subtle" />
          <ReasoningEffortSlider
            effortLevels={effortLevels}
            activeEffort={activeEffort}
            activeEffortIndex={activeEffortIndex}
            activeEffortLabel={activeEffortLabel}
            effortShortcutLabel={effortShortcutLabel}
            disabled={busy}
            onSelectEffort={onSelectEffort}
          />
        </>
      )}
    </div>
  );
}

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
                color={instanceConfig?.accentColor}
                providerKind={
                  instanceConfig?.providerKind ?? providerSettings.provider
                }
                motionPaused
                className="size-4 shrink-0"
              />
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
          providerSwitcher={providerSwitcher}
        />
      </AppPopoverContent>
    </Popover>
  );
}
