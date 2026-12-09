/**
 * Focused subcomponents backing `ModelPickerContent`: header bar, IME-safe search input group,
 * warning alert banner, scrollable model option list, and discrete shadcn Slider for reasoning effort.
 */

import type { ModelInfo } from "@pamu/contracts";
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleX,
  RefreshCw,
  Search,
} from "lucide-react";
import { type RefObject, useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
  ShortcutKbd,
} from "@/components/FormField";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Slider } from "@/components/ui/slider";
import { Spinner } from "@/components/ui/spinner";
import { isImeComposing } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";

export interface ProviderInstanceSwitchOption {
  instanceId: string;
  displayName: string;
  provider: string;
  dotClass?: string;
  defaultModelId?: string | null;
}

export interface ProviderInstanceSwitchControl {
  currentInstanceId: string;
  options: readonly ProviderInstanceSwitchOption[];
  disabled?: boolean;
  disabledReason?: string | null;
  onSelectInstance: (option: ProviderInstanceSwitchOption) => void;
}

// Renders the model picker top bar showing provider status dot, optional clickable instance switcher, refresh button, and settings link.
export function ModelPickerHeader({
  providerLabel,
  providerDotClass,
  busy,
  onRefresh,
  onOpenProviderSettings,
  canSwitchProvider = false,
  switchDisabled = false,
  switchDisabledReason = null,
  onOpenProviderSwitcher,
}: {
  providerLabel: string;
  providerDotClass: string;
  busy: boolean;
  onRefresh: () => void;
  onOpenProviderSettings?: () => void;
  canSwitchProvider?: boolean;
  switchDisabled?: boolean;
  switchDisabledReason?: string | null;
  onOpenProviderSwitcher?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-3 py-2.5">
      {canSwitchProvider && onOpenProviderSwitcher ? (
        <button
          type="button"
          data-testid="model-picker-provider-switch-trigger"
          disabled={switchDisabled}
          title={
            switchDisabled
              ? (switchDisabledReason ??
                t("providerSwitch.switchBlockedActiveTurn"))
              : t("providerSwitch.switchProviderHeading")
          }
          onClick={onOpenProviderSwitcher}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
        >
          <span
            className={cn("size-2 shrink-0 rounded-full", providerDotClass)}
          />
          <span className="truncate text-ui-base font-medium text-foreground">
            {providerLabel}
          </span>
          <ChevronRight className="ml-auto size-3.5 shrink-0 text-subtle-foreground" />
        </button>
      ) : (
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn("size-2 shrink-0 rounded-full", providerDotClass)}
          />
          <span className="truncate text-ui-base font-medium text-foreground">
            {providerLabel}
          </span>
        </div>
      )}
      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="model-picker-refresh"
          aria-label={t("composer.modelPickerRefresh")}
          title={t("composer.modelPickerRefresh")}
          disabled={busy}
          onClick={onRefresh}
          className="text-muted-foreground hover:text-foreground"
        >
          <RefreshCw className={cn("size-3.5", busy && "animate-spin")} />
        </Button>
        {onOpenProviderSettings && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="model-picker-provider-settings"
            aria-label={t("composer.modelPickerManageProvider")}
            title={t("composer.modelPickerManageProvider")}
            onClick={onOpenProviderSettings}
            className="text-muted-foreground hover:text-foreground"
          >
            <ChevronRight className="size-3.5" />
          </Button>
        )}
      </div>
    </div>
  );
}

// Renders the cascading inline provider instance switcher list inside `ModelPickerContent`.
export function ModelPickerInstanceList({
  switcher,
  onBack,
  onOpenProviderSettings,
}: {
  switcher: ProviderInstanceSwitchControl;
  onBack: () => void;
  onOpenProviderSettings?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="model-picker-instance-list"
      className="flex flex-col overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-2.5 py-2">
        <button
          type="button"
          data-testid="model-picker-instance-back"
          onClick={onBack}
          className="inline-flex min-w-0 items-center gap-1 rounded-md px-1.5 py-1 text-ui-sm font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronLeft className="size-3.5 shrink-0" />
          <span className="truncate">
            {t("providerSwitch.switchProviderHeading")}
          </span>
        </button>
        {onOpenProviderSettings && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={onOpenProviderSettings}
            className="shrink-0 text-ui-xs text-muted-foreground hover:text-foreground"
          >
            {t("composer.modelPickerManageProvider")}
          </Button>
        )}
      </div>
      <div
        role="listbox"
        aria-label={t("providerSwitch.switchProviderHeading")}
        className="max-h-64 overflow-y-auto p-1.5"
      >
        {switcher.options.map((option) => {
          const isCurrent = option.instanceId === switcher.currentInstanceId;
          return (
            <button
              key={option.instanceId}
              type="button"
              role="option"
              aria-selected={isCurrent}
              data-testid={`provider-switch-option-${option.instanceId}`}
              onClick={() => switcher.onSelectInstance(option)}
              className={cn(
                "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                isCurrent
                  ? "bg-selected text-foreground"
                  : "text-popover-foreground hover:bg-surface-hover",
              )}
            >
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    option.dotClass ?? "bg-success",
                  )}
                />
                <div className="flex min-w-0 flex-col">
                  <span className="truncate text-ui-control font-medium text-foreground">
                    {option.displayName}
                  </span>
                  <span className="truncate text-ui-xs text-muted-foreground">
                    {option.provider}
                  </span>
                </div>
              </div>
              {isCurrent && (
                <Check className="size-3.5 shrink-0 text-foreground" />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// Renders the model search filter input group with full CJK IME guard (`isImeComposing`) on ArrowDown focus transfer.
export function ModelPickerSearchBar({
  searchQuery,
  searchInputRef,
  listRef,
  onSearchChange,
}: {
  searchQuery: string;
  searchInputRef: RefObject<HTMLInputElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
  onSearchChange: (next: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-2 px-3 pt-2.5 pb-1.5">
      <span className="shrink-0 text-ui-sm font-normal text-muted-foreground">
        {t("composer.modelPickerHeading")}
      </span>
      <AppInputGroup className="h-7 min-w-0 flex-1 rounded-lg border-transparent bg-surface focus-within:border-input-border focus-within:bg-input">
        <InputGroupAddon align="inline-start">
          <Search
            aria-hidden="true"
            className="size-3.5 text-subtle-foreground"
          />
        </InputGroupAddon>
        <AppInputGroupInput
          ref={searchInputRef}
          type="text"
          role="searchbox"
          value={searchQuery}
          data-testid="model-picker-search"
          aria-label={t("composer.modelPickerSearchPlaceholder")}
          placeholder={t("composer.modelPickerSearchPlaceholder")}
          onChange={(event) => onSearchChange(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "ArrowDown" &&
              !isImeComposing(event.nativeEvent)
            ) {
              event.preventDefault();
              listRef.current
                ?.querySelector<HTMLElement>('[role="option"]')
                ?.focus();
            }
          }}
          className="h-7 text-ui-sm"
        />
        {searchQuery && (
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              size="icon-xs"
              data-testid="model-picker-search-clear"
              aria-label={t("composer.modelPickerClearSearch")}
              onClick={() => {
                onSearchChange("");
                searchInputRef.current?.focus();
              }}
              className="size-5 rounded-full text-subtle-foreground hover:bg-transparent hover:text-foreground"
            >
              <CircleX className="size-3.5" />
            </InputGroupButton>
          </InputGroupAddon>
        )}
      </AppInputGroup>
    </div>
  );
}

// Renders a semantic warning StatusAlert with Retry CTA whenever a provider catalog refresh failed.
export function ModelPickerErrorBanner({
  error,
  busy,
  onRetry,
}: {
  error: string;
  busy: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <StatusAlert
      tone="warning"
      density="compact"
      data-testid="model-picker-error"
      icon={<AlertCircle />}
      description={error || t("composer.modelPickerErrorFallback")}
      action={
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="model-picker-retry"
          disabled={busy}
          onClick={onRetry}
          className="border-warning bg-card text-foreground"
        >
          {t("composer.modelPickerRetry")}
        </Button>
      }
      className="mx-2 mb-1.5"
    />
  );
}

// Renders the scrollable listbox containing the Default option, filtered catalog models, and loading/empty states.
export function ModelOptionList({
  listRef,
  defaultTitle,
  showDefaultOption,
  filteredModels,
  totalModelCount,
  modelId,
  isLoading,
  onChooseModel,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  defaultTitle: string;
  showDefaultOption: boolean;
  filteredModels: readonly ModelInfo[];
  totalModelCount: number;
  modelId: string | null;
  isLoading: boolean;
  onChooseModel: (candidate: ModelInfo | null) => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      ref={listRef}
      role="listbox"
      aria-label={t("composer.modelPickerHeading")}
      data-testid="model-picker-list"
      className="max-h-56 overflow-y-auto px-1.5 pb-1.5"
    >
      {showDefaultOption && (
        <button
          type="button"
          role="option"
          aria-selected={modelId === null}
          data-testid="model-option-default"
          onClick={() => onChooseModel(null)}
          className={cn(
            "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            modelId === null
              ? "bg-selected text-foreground"
              : "text-popover-foreground hover:bg-surface-hover",
          )}
        >
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-ui-control font-medium text-foreground">
              {defaultTitle}
            </span>
            <span className="truncate text-ui-xs text-muted-foreground">
              {t("composer.modelPickerDefaultDescription")}
            </span>
          </div>
          {modelId === null && (
            <Check className="size-3.5 shrink-0 text-foreground" />
          )}
        </button>
      )}

      {filteredModels.map((model) => {
        const isSelected =
          modelId !== null && model.id.toLowerCase() === modelId.toLowerCase();
        return (
          <button
            key={model.id}
            type="button"
            role="option"
            aria-selected={isSelected}
            data-testid={`model-option-${model.id}`}
            onClick={() => onChooseModel(model)}
            className={cn(
              "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              isSelected
                ? "bg-selected text-foreground"
                : "text-popover-foreground hover:bg-surface-hover",
            )}
          >
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-ui-control font-medium text-foreground">
                  {model.displayName}
                </span>
                {model.supportsVision && (
                  <StatusBadge
                    tone="neutral"
                    shape="pill"
                    data-testid="model-vision-badge"
                    className="shrink-0 font-normal"
                  >
                    {t("composer.modelPickerVisionBadge")}
                  </StatusBadge>
                )}
              </div>
              {model.description && (
                <span className="truncate text-ui-xs text-muted-foreground">
                  {model.description}
                </span>
              )}
            </div>
            {isSelected && (
              <Check className="size-3.5 shrink-0 text-foreground" />
            )}
          </button>
        );
      })}

      {isLoading && totalModelCount === 0 && (
        <div
          data-testid="model-picker-loading"
          className="flex items-center gap-2 px-2.5 py-2 text-ui-sm text-muted-foreground"
        >
          <Spinner className="size-3.5" />
          <span>{t("composer.modelPickerLoading")}</span>
        </div>
      )}

      {!showDefaultOption && filteredModels.length === 0 && !isLoading && (
        <div
          data-testid="model-picker-empty"
          className="px-2.5 py-3 text-ui-sm text-subtle-foreground"
        >
          {t("composer.modelPickerEmptySearch")}
        </div>
      )}
    </div>
  );
}

// Renders the discrete reasoning effort shadcn Slider section when the active model exposes >= 2 effort levels.
export function ReasoningEffortSlider({
  effortLevels,
  activeEffort,
  activeEffortIndex,
  activeEffortLabel,
  effortShortcutLabel,
  onSelectEffort,
}: {
  effortLevels: readonly string[];
  activeEffort: string | null;
  activeEffortIndex: number;
  activeEffortLabel: string;
  effortShortcutLabel: string;
  onSelectEffort: (nextEffort: string) => void;
}) {
  const { t } = useTranslation();
  const headingId = useId();
  const maxIndex = Math.max(0, effortLevels.length - 1);

  return (
    <div
      data-testid="reasoning-effort-section"
      className="border-t border-border-subtle px-3 py-2.5"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span id={headingId} className="text-ui-sm text-muted-foreground">
            {t("composer.effortHeading")}
          </span>
          <StatusBadge
            tone="neutral"
            data-testid="reasoning-effort-active-label"
            className="text-foreground"
          >
            {activeEffortLabel}
          </StatusBadge>
        </div>
        <ShortcutKbd
          data-testid="reasoning-effort-shortcut"
          className="shrink-0"
        >
          {effortShortcutLabel}
        </ShortcutKbd>
      </div>

      <div className="relative isolate flex h-7 w-full items-center">
        {/* Pass a 1-element array value so shadcn Slider renders a single thumb with edge alignment. */}
        <Slider
          min={0}
          max={maxIndex}
          step={1}
          value={[activeEffortIndex]}
          aria-labelledby={headingId}
          aria-label={t("composer.effortHeading")}
          aria-valuetext={activeEffortLabel}
          data-testid="reasoning-effort-slider"
          onValueChange={(nextValue) => {
            const nextIndex = Array.isArray(nextValue)
              ? nextValue[0]
              : nextValue;
            if (typeof nextIndex !== "number") return;
            const nextLevel = effortLevels[nextIndex];
            if (nextLevel && nextLevel !== activeEffort) {
              onSelectEffort(nextLevel);
            }
          }}
          className={cn(
            "w-full",
            "[&_[data-slot=slider-track]]:h-5 [&_[data-slot=slider-track]]:border [&_[data-slot=slider-track]]:border-border [&_[data-slot=slider-track]]:bg-surface",
            "[&_[data-slot=slider-range]]:rounded-full [&_[data-slot=slider-range]]:bg-linear-to-r [&_[data-slot=slider-range]]:from-success [&_[data-slot=slider-range]]:to-info",
            "[&_[data-slot=slider-thumb]]:z-10 [&_[data-slot=slider-thumb]]:size-6 [&_[data-slot=slider-thumb]]:border-border [&_[data-slot=slider-thumb]]:bg-card [&_[data-slot=slider-thumb]]:shadow-composer-soft [&_[data-slot=slider-thumb]]:ring-ring",
          )}
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-3 inset-y-0 flex items-center justify-between"
        >
          {effortLevels.map((level, index) => (
            <span
              key={level}
              className={cn(
                "size-1 rounded-full",
                index <= activeEffortIndex
                  ? "bg-primary-foreground"
                  : "bg-subtle-foreground",
              )}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
