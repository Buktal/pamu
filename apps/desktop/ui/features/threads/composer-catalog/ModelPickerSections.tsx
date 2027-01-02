/**
 * Focused subcomponents backing `ModelPickerContent`: header bar, IME-safe search input group,
 * warning alert banner, scrollable model option list, and discrete shadcn Slider for reasoning effort.
 */

import type {
  ModelInfo,
  ProviderAccentColor,
  ProviderKind,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleX,
  Eye,
  RefreshCw,
  Search,
  Star,
} from "lucide-react";
import { type KeyboardEvent, type RefObject, useRef } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/agent-avatar";
import { Button, Pressable } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { ScrollFadeViewport } from "@/components/motion";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import {
  createImeCompositionGuard,
  handleImeSafeSearchEscape,
  type ImeCompositionGuard,
  shouldSuppressImeKeyEvent,
} from "@/lib/ime";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import { isImeComposing } from "@/lib/shortcuts";

export { ReasoningEffortSlider } from "./ReasoningEffortSlider";

// Moves focus across listbox options with ArrowUp, ArrowDown, Home, and End keys.
function handleListboxKeyDown(event: KeyboardEvent<HTMLDivElement>) {
  if (isImeComposing(event.nativeEvent)) return;
  const options = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]'),
  );
  if (options.length === 0) return;
  const activeElement = document.activeElement;
  const activeIndex =
    activeElement instanceof HTMLElement ? options.indexOf(activeElement) : -1;
  let nextIndex: number | null = null;
  if (event.key === "ArrowDown") {
    nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % options.length;
  } else if (event.key === "ArrowUp") {
    nextIndex = activeIndex <= 0 ? options.length - 1 : activeIndex - 1;
  } else if (event.key === "Home") {
    nextIndex = 0;
  } else if (event.key === "End") {
    nextIndex = options.length - 1;
  }
  if (nextIndex === null) return;
  event.preventDefault();
  options[nextIndex]?.focus();
}

export interface ProviderInstanceSwitchOption {
  instanceId: string;
  displayName: string;
  provider: string;
  providerKind?: ProviderKind;
  accentColor?: ProviderAccentColor | null;
  dotClass?: string;
  defaultModelId?: string | null;
  defaultReasoningEffort?: string | null;
}

export interface ProviderInstanceSwitchControl {
  currentInstanceId: string;
  options: readonly ProviderInstanceSwitchOption[];
  disabled?: boolean;
  disabledReason?: string | null;
  onSelectInstance: (option: ProviderInstanceSwitchOption) => void;
}

// Renders the model picker top bar showing the agent avatar identity, single-chevron switcher row, and refresh control.
export function ModelPickerHeader({
  providerLabel,
  providerAccentColor = null,
  providerKind,
  busy,
  onRefresh,
  onOpenProviderSettings,
  canSwitchProvider = false,
  submenuOpen = false,
  switchDisabled = false,
  switchDisabledReason = null,
  onOpenProviderSwitcher,
  providerSwitcherTriggerRef,
  onProviderSwitcherMouseEnter,
  onProviderSwitcherMouseLeave,
}: {
  providerLabel: string;
  providerAccentColor?: ProviderAccentColor | null;
  providerKind?: ProviderKind;
  providerDotClass?: string;
  busy: boolean;
  onRefresh: () => void;
  onOpenProviderSettings?: () => void;
  canSwitchProvider?: boolean;
  submenuOpen?: boolean;
  switchDisabled?: boolean;
  switchDisabledReason?: string | null;
  onOpenProviderSwitcher?: () => void;
  providerSwitcherTriggerRef?: RefObject<HTMLButtonElement | null>;
  onProviderSwitcherMouseEnter?: () => void;
  onProviderSwitcherMouseLeave?: () => void;
}) {
  const { t } = useTranslation();
  const avatar = (
    <AgentAvatar
      color={providerAccentColor}
      providerKind={providerKind}
      motionPaused
      className="size-4 shrink-0"
    />
  );
  const providerTrigger = (
    <Pressable
      ref={providerSwitcherTriggerRef}
      type="button"
      data-testid="model-picker-provider-switch-trigger"
      disabled={switchDisabled}
      onMouseEnter={onProviderSwitcherMouseEnter}
      onMouseLeave={onProviderSwitcherMouseLeave}
      onClick={onOpenProviderSwitcher}
      className={cn(
        "flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-base font-normal text-foreground transition-colors hover:bg-menu-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60",
        submenuOpen && "bg-menu-hover",
      )}
    >
      {avatar}
      <span className="truncate">{providerLabel}</span>
      <ChevronRight className="ml-auto size-4 shrink-0 text-muted-foreground" />
    </Pressable>
  );
  return (
    <>
      <div className="flex items-center gap-1">
        {canSwitchProvider && onOpenProviderSwitcher ? (
          switchDisabled ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="flex min-w-0 flex-1">{providerTrigger}</span>
                }
              />
              <AppTooltipContent side="top">
                <span className="text-sm">
                  {switchDisabledReason ??
                    t("providerSwitch.switchBlockedActiveTurn")}
                </span>
              </AppTooltipContent>
            </Tooltip>
          ) : (
            providerTrigger
          )
        ) : (
          <div className="flex min-h-8 min-w-0 flex-1 items-center gap-2 px-2">
            {avatar}
            <span className="truncate text-base font-normal text-foreground">
              {providerLabel}
            </span>
          </div>
        )}
        <div className="flex shrink-0 items-center gap-1">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="model-picker-refresh"
                  aria-label={t("composer.modelPickerRefresh")}
                  disabled={busy}
                  onClick={onRefresh}
                  className="text-muted-foreground hover:text-foreground"
                />
              }
            >
              <RefreshCw className={cn("size-3.5", busy && "animate-spin")} />
            </TooltipTrigger>
            <AppTooltipContent side="top">
              <span className="text-sm">
                {t("composer.modelPickerRefresh")}
              </span>
            </AppTooltipContent>
          </Tooltip>
          {!canSwitchProvider && onOpenProviderSettings && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-testid="model-picker-provider-settings"
                    aria-label={t("composer.modelPickerManageProvider")}
                    onClick={onOpenProviderSettings}
                    className="text-muted-foreground hover:text-foreground"
                  />
                }
              >
                <ChevronRight className="size-3.5" />
              </TooltipTrigger>
              <AppTooltipContent side="top">
                <span className="text-sm">
                  {t("composer.modelPickerManageProvider")}
                </span>
              </AppTooltipContent>
            </Tooltip>
          )}
        </div>
      </div>
      <hr className="-mx-1 my-1 h-px shrink-0 border-0 bg-border/50" />
    </>
  );
}

// Renders the cascading inline or floating-submenu provider instance switcher list inside `ModelPickerContent`.
export function ModelPickerInstanceList({
  switcher,
  compactSubmenu = false,
  onBack,
  onOpenProviderSettings,
}: {
  switcher: ProviderInstanceSwitchControl;
  compactSubmenu?: boolean;
  onBack: () => void;
  onOpenProviderSettings?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="model-picker-instance-list"
      className="flex flex-col overflow-hidden"
    >
      {!compactSubmenu && (
        <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-2.5 py-2">
          <Pressable
            type="button"
            data-testid="model-picker-instance-back"
            onClick={onBack}
            className="inline-flex min-w-0 items-center gap-1 rounded-md px-1.5 py-1 text-sm font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronLeft className="size-3.5 shrink-0" />
            <span className="truncate">
              {t("providerSwitch.switchProviderBack")}
            </span>
          </Pressable>
          {onOpenProviderSettings && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onOpenProviderSettings}
              className="shrink-0 text-xs text-muted-foreground hover:text-foreground"
            >
              {t("composer.modelPickerManageProvider")}
            </Button>
          )}
        </div>
      )}
      <div
        role="listbox"
        aria-label={t("providerSwitch.switchProviderHeading")}
        onKeyDown={handleListboxKeyDown}
        className={cn(
          "overflow-y-auto",
          compactSubmenu ? "max-h-64" : "max-h-60 py-1",
        )}
      >
        {switcher.options.map((option) => {
          const isCurrent = option.instanceId === switcher.currentInstanceId;
          const kindLabel = providerDisplayLabel(option.provider);
          const showKindBadge =
            option.displayName.trim().toLowerCase() !==
            kindLabel.trim().toLowerCase();
          return (
            <Pressable
              key={option.instanceId}
              type="button"
              role="option"
              aria-selected={isCurrent}
              data-testid={`provider-switch-option-${option.instanceId}`}
              onClick={() => switcher.onSelectInstance(option)}
              className="relative flex min-h-8 w-full items-center gap-2 rounded-md py-1.5 pr-8 pl-2 text-left text-base text-popover-foreground transition-colors hover:bg-menu-hover focus-visible:bg-menu-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <AgentAvatar
                color={option.accentColor}
                providerKind={option.providerKind}
                motionPaused
                className="size-4 shrink-0"
              />
              <span className="min-w-0 truncate text-base font-normal text-foreground">
                {option.displayName}
              </span>
              {showKindBadge && (
                <span className="shrink-0 text-xs text-subtle-foreground">
                  {kindLabel}
                </span>
              )}
              {isCurrent && (
                <Check className="absolute right-2 size-4 shrink-0 text-muted-foreground" />
              )}
            </Pressable>
          );
        })}
      </div>
      {compactSubmenu && onOpenProviderSettings && (
        <>
          <hr className="-mx-1 my-1 h-px shrink-0 border-0 bg-border/50" />
          <Pressable
            type="button"
            data-testid="model-picker-submenu-manage-providers"
            onClick={onOpenProviderSettings}
            className="flex min-h-8 w-full items-center rounded-md px-2 py-1.5 text-left text-base text-muted-foreground transition-colors hover:bg-menu-hover hover:text-foreground focus-visible:bg-menu-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t("composer.modelPickerManageProvider")}
          </Pressable>
        </>
      )}
    </div>
  );
}

// Renders the model search filter input group with CJK IME Escape guard and keyboard list focus transfer.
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
  const imeGuardRef = useRef<ImeCompositionGuard>(createImeCompositionGuard());
  return (
    <div className="px-1 py-1">
      <AppInputGroup className="h-7 w-full rounded-lg border-transparent bg-transparent shadow-none hover:border-border focus-within:border-border focus-within:bg-transparent">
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
          onCompositionStart={() => imeGuardRef.current.onCompositionStart()}
          onCompositionEnd={() => imeGuardRef.current.onCompositionEnd()}
          onKeyDown={(event) => {
            if (event.key === "Escape" || event.key === "Process") {
              handleImeSafeSearchEscape(
                event,
                searchQuery,
                () => onSearchChange(""),
                imeGuardRef.current,
              );
              return;
            }
            if (shouldSuppressImeKeyEvent(event, imeGuardRef.current)) return;
            if (event.key === "ArrowDown") {
              event.preventDefault();
              listRef.current
                ?.querySelector<HTMLElement>('[role="option"]')
                ?.focus();
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              const options =
                listRef.current?.querySelectorAll<HTMLElement>(
                  '[role="option"]',
                );
              options?.[options.length - 1]?.focus();
            } else if (event.key === "Enter" && !event.repeat) {
              event.preventDefault();
              listRef.current
                ?.querySelector<HTMLElement>('[role="option"]')
                ?.click();
            }
          }}
          className="h-7 text-sm"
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
              className="size-6 rounded-full text-subtle-foreground hover:bg-transparent hover:text-foreground"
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
  favoriteIds,
  totalModelCount,
  modelId,
  isLoading,
  onChooseModel,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  defaultTitle: string;
  showDefaultOption: boolean;
  filteredModels: readonly ModelInfo[];
  favoriteIds?: ReadonlySet<string>;
  totalModelCount: number;
  modelId: string | null;
  isLoading: boolean;
  onChooseModel: (candidate: ModelInfo | null) => void;
}) {
  const { t } = useTranslation();
  return (
    <ScrollFadeViewport
      ref={listRef}
      role="listbox"
      aria-label={t("composer.modelPickerHeading")}
      data-testid="model-picker-list"
      onKeyDown={handleListboxKeyDown}
      className="max-h-60 py-0.5"
    >
      {showDefaultOption && (
        <Pressable
          type="button"
          role="option"
          aria-selected={modelId === null}
          data-testid="model-option-default"
          onClick={() => onChooseModel(null)}
          className="relative flex min-h-8 w-full items-center justify-between gap-2 rounded-md py-1.5 pr-8 pl-2 text-left text-base text-popover-foreground transition-colors hover:bg-menu-hover focus-visible:bg-menu-hover focus-visible:outline-none"
        >
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-base font-normal text-foreground">
              {defaultTitle}
            </span>
            <span className="truncate text-xs text-muted-foreground">
              {t("composer.modelPickerDefaultDescription")}
            </span>
          </div>
          {modelId === null && (
            <Check className="absolute right-2 size-4 shrink-0 text-muted-foreground" />
          )}
        </Pressable>
      )}

      {filteredModels.map((model) => {
        const isSelected =
          modelId !== null && model.id.toLowerCase() === modelId.toLowerCase();
        const isFavorite =
          favoriteIds?.has(model.id.trim().toLowerCase()) ?? false;
        return (
          <Pressable
            key={model.id}
            type="button"
            role="option"
            aria-selected={isSelected}
            data-testid={`model-option-${model.id}`}
            onClick={() => onChooseModel(model)}
            className="relative flex min-h-8 w-full items-center justify-between gap-2 rounded-md py-1.5 pr-2 pl-2 text-left text-base text-popover-foreground transition-colors hover:bg-menu-hover focus-visible:bg-menu-hover focus-visible:outline-none"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-base font-normal text-foreground">
                  {model.displayName}
                </span>
                {model.supportsVision && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span
                          role="img"
                          data-testid="model-vision-badge"
                          aria-label={t("composer.modelPickerVisionBadge")}
                          className="inline-flex shrink-0 items-center text-muted-foreground"
                        />
                      }
                    >
                      <Eye className="size-3.5" aria-hidden="true" />
                    </TooltipTrigger>
                    <AppTooltipContent side="top">
                      <span className="text-sm">
                        {t("composer.modelPickerVisionBadge")}
                      </span>
                    </AppTooltipContent>
                  </Tooltip>
                )}
              </div>
              {model.description && (
                <span className="truncate text-xs text-muted-foreground">
                  {model.description}
                </span>
              )}
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {isFavorite && (
                <Star
                  aria-hidden="true"
                  className="size-3 shrink-0 fill-current text-muted-foreground"
                />
              )}
              {isSelected && (
                <Check className="size-4 shrink-0 text-muted-foreground" />
              )}
            </div>
          </Pressable>
        );
      })}

      {isLoading && totalModelCount === 0 && (
        <div
          data-testid="model-picker-loading"
          aria-live="polite"
          className="flex flex-col gap-1 px-2 py-1"
        >
          {[0, 1, 2].map((index) => (
            <div
              key={index}
              aria-hidden="true"
              className="h-9 rounded-md bg-surface/80 animate-pulse motion-reduce:animate-none"
            />
          ))}
        </div>
      )}

      {!showDefaultOption && filteredModels.length === 0 && !isLoading && (
        <div
          data-testid="model-picker-empty"
          className="px-2 py-3 text-sm text-subtle-foreground"
        >
          {t("composer.modelPickerEmptySearch")}
        </div>
      )}
    </ScrollFadeViewport>
  );
}

// Checks whether a pointer coordinate stays inside the submenu trigger, panel, or connecting hover corridor.
export function isPointInSubmenuCorridor(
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

// Renders the floating cascading provider-instance submenu anchored beside the picker popover.
export function ModelPickerProviderSubmenu({
  submenuRef,
  submenuSide,
  ariaLabel,
  switcher,
  onClose,
  onOpenProviderSettings,
}: {
  submenuRef: RefObject<HTMLDivElement | null>;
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
