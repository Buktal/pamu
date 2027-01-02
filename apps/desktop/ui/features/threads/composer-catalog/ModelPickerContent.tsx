/**
 * Interactive body of the unified Model & Provider Instance picker popover.
 * Extracted from `ModelPickerPopover.tsx` to keep file and component sizes bounded while
 * composing the header, cascading provider submenu, high-quota hint, search bar, model list,
 * and discrete reasoning effort slider.
 */

import type {
  ModelInfo,
  ProviderAccentColor,
  ProviderCatalogSnapshot,
  ProviderKind,
} from "@pamu/contracts";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TranslationKey } from "@/i18n";
import { HighQuotaSwitchHint } from "./ModelPickerQuota";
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
  matchesDefaultModelOption,
  resolveEffectiveReasoningEffort,
} from "./modelCatalogUtils";
import { findHighUsageQuotaWindow } from "./quotaSwitcherModel";
import { useModelPickerSubmenu } from "./useModelPickerSubmenu";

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
  nowMs?: number;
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
  nowMs,
  onClose,
  onOpenProviderSettings,
}: {
  submenuRef: React.RefObject<HTMLDivElement | null>;
  submenuSide: "left" | "right";
  ariaLabel: string;
  switcher: ProviderInstanceSwitchControl;
  nowMs?: number;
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
      <div className="max-h-[min(20rem,calc(100dvh-2rem))] w-64 overflow-y-auto rounded-lg border border-border bg-menu p-1 shadow-md">
        <ModelPickerInstanceList
          switcher={switcher}
          compactSubmenu
          hideHighQuotaHint
          nowMs={nowMs}
          onBack={onClose}
          onOpenProviderSettings={onOpenProviderSettings}
        />
      </div>
    </div>
  );
}

// Renders the model search, error banner, option list, and discrete effort slider body.
function ModelPickerModelsBody({
  searchQuery,
  searchInputRef,
  listRef,
  snapshotError,
  busy,
  defaultTitle,
  showDefaultOption,
  filteredModels,
  favoriteIds,
  totalModelCount,
  modelId,
  isLoading,
  effortLevels,
  activeEffort,
  activeEffortIndex,
  activeEffortLabel,
  effortShortcutLabel,
  onSearchChange,
  onRefresh,
  onChooseModel,
  onSelectEffort,
}: {
  searchQuery: string;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  listRef: React.RefObject<HTMLDivElement | null>;
  snapshotError: string | null;
  busy: boolean;
  defaultTitle: string;
  showDefaultOption: boolean;
  filteredModels: readonly ModelInfo[];
  favoriteIds?: ReadonlySet<string>;
  totalModelCount: number;
  modelId: string | null;
  isLoading: boolean;
  effortLevels: readonly string[];
  activeEffort: string | null;
  activeEffortIndex: number;
  activeEffortLabel: string;
  effortShortcutLabel: string;
  onSearchChange: (next: string) => void;
  onRefresh: () => void;
  onChooseModel: (candidate: ModelInfo | null) => void;
  onSelectEffort: (nextEffort: string) => void;
}) {
  return (
    <>
      <ModelPickerSearchBar
        searchQuery={searchQuery}
        searchInputRef={searchInputRef}
        listRef={listRef}
        onSearchChange={onSearchChange}
      />
      {snapshotError && (
        <ModelPickerErrorBanner
          error={snapshotError}
          busy={busy}
          onRetry={onRefresh}
        />
      )}
      <ModelOptionList
        listRef={listRef}
        defaultTitle={defaultTitle}
        showDefaultOption={showDefaultOption}
        filteredModels={filteredModels}
        favoriteIds={favoriteIds}
        totalModelCount={totalModelCount}
        modelId={modelId}
        isLoading={isLoading}
        onChooseModel={onChooseModel}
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
    </>
  );
}

// Renders the interactive popover interior composing header, high-quota hint, search, option list, and effort slider.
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
  nowMs,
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
  const {
    submenuOpen,
    setSubmenuOpen,
    submenuSide,
    contentRootRef,
    providerTriggerRef,
    submenuRef,
    handleContentKeyDownCapture,
    handleHeaderHoverOpenSubmenu,
  } = useModelPickerSubmenu(providerSwitcher);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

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
  const inlineProviderSwitcher = useMemo<
    ProviderInstanceSwitchControl | undefined
  >(
    () =>
      providerSwitcher
        ? {
            ...providerSwitcher,
            onSelectInstance: (option) => {
              setSubmenuOpen(false);
              setSearchQuery("");
              setRequestedView("models");
              providerSwitcher.onSelectInstance(option);
            },
          }
        : undefined,
    [providerSwitcher, setSubmenuOpen],
  );

  const activeQuotaOption = inlineProviderSwitcher?.options.find(
    (opt) => opt.instanceId === inlineProviderSwitcher.currentInstanceId,
  );
  const activeHighUsage = findHighUsageQuotaWindow(
    activeQuotaOption?.quotaWindows,
  );
  const canSwitchToOther = Boolean(
    inlineProviderSwitcher &&
      !inlineProviderSwitcher.disabled &&
      inlineProviderSwitcher.options.length > 1,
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
          nowMs={nowMs}
          onBack={() => setRequestedView("models")}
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
                setRequestedView("instances");
              }
            : undefined
        }
      />

      {activeHighUsage && (
        <HighQuotaSwitchHint
          highUsage={activeHighUsage}
          canSwitch={canSwitchToOther}
          onSwitchClick={
            canSwitchToOther
              ? () => {
                  setSubmenuOpen(false);
                  setRequestedView("instances");
                }
              : undefined
          }
        />
      )}

      {submenuOpen && inlineProviderSwitcher && (
        <ModelPickerProviderSubmenu
          submenuRef={submenuRef}
          submenuSide={submenuSide}
          ariaLabel={t("providerSwitch.switchProviderHeading")}
          switcher={inlineProviderSwitcher}
          nowMs={nowMs}
          onClose={() => setSubmenuOpen(false)}
          onOpenProviderSettings={onOpenProviderSettings}
        />
      )}

      <ModelPickerModelsBody
        searchQuery={searchQuery}
        searchInputRef={searchInputRef}
        listRef={listRef}
        snapshotError={snapshot.error}
        busy={busy}
        defaultTitle={defaultTitle}
        showDefaultOption={showDefaultOption}
        filteredModels={filteredModels}
        favoriteIds={preferredCatalog.favoriteIds}
        totalModelCount={preferredCatalog.models.length}
        modelId={modelId}
        isLoading={isLoading}
        effortLevels={effortLevels}
        activeEffort={activeEffort}
        activeEffortIndex={activeEffortIndex}
        activeEffortLabel={activeEffortLabel}
        effortShortcutLabel={effortShortcutLabel}
        onSearchChange={setSearchQuery}
        onRefresh={onRefresh}
        onChooseModel={(candidate) => {
          if (!candidate) {
            onSelectModel(null, null);
            return;
          }
          onSelectModel(
            candidate.id,
            resolveEffectiveReasoningEffort(candidate, reasoningEffort),
          );
        }}
        onSelectEffort={onSelectEffort}
      />
    </div>
  );
}
