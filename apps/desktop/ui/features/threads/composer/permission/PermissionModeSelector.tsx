/**
 * Grouped 1+3 permission mode selector for HomeView and ThreadComposerArea.
 * Groups Read-only above a hairline divider and Ask / Auto-edit / Full access below,
 * applies every mode immediately (including `Ctrl+Shift+M` cycling), and renders a persistent
 * high-contrast badge whenever `full_access` is active.
 */

import type { PermissionMode } from "@pamu/contracts";
import { cn } from "cn";
import {
  ChevronDown,
  Eye,
  Hand,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
} from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { RollingTriggerLabel } from "@/components/motion";
import {
  AppDropdownMenuContent,
  AppDropdownMenuRadioItem,
  AppTooltipContent,
  ShortcutTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  formatShortcutLabel,
  getShortcutSpec,
  useShortcut,
} from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";
import {
  applyPermissionModeChange,
  cyclePermissionMode,
  getPermissionModeSpec,
  MUTATING_PERMISSION_SPECS,
  type PermissionModeSpec,
  READ_ONLY_PERMISSION_SPEC,
} from "./permissionModes";

export interface PermissionModeSelectorProps {
  value: PermissionMode | null;
  placeholderLabel?: string;
  disabled?: boolean;
  unsupportedModes?: readonly PermissionMode[];
  shortcutEnabled?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  side?: "top" | "bottom";
  onChange: (nextMode: PermissionMode) => void;
}

// Renders the semantic icon corresponding to each permission mode.
function PermissionModeIcon({
  mode,
  className,
}: {
  mode: PermissionMode;
  className?: string;
}) {
  switch (mode) {
    case "read_only":
      return <Eye className={className} />;
    case "ask":
      return <Hand className={className} />;
    case "auto_edit":
      return <ShieldCheck className={className} />;
    case "full_access":
      return <ShieldAlert className={className} />;
  }
}

// Renders the composer permission selector popover (1+3 layout) with instant mode switching.
export function PermissionModeSelector({
  value,
  placeholderLabel,
  disabled = false,
  unsupportedModes = [],
  shortcutEnabled = true,
  open,
  onOpenChange,
  side = "top",
  onChange,
}: PermissionModeSelectorProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const shortcutOverrides = useSettingsStore(
    (state) => state.settings.shortcutOverrides,
  );
  const isMac = platform === "macos";
  const [internalOpen, setInternalOpen] = useState(false);
  const isOpen = open ?? internalOpen;
  const modeShortcut = formatShortcutLabel(
    getShortcutSpec("cycle-permission-mode"),
    platform,
    shortcutOverrides,
  );

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (open === undefined) setInternalOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange, open],
  );

  const activeSpec = value !== null ? getPermissionModeSpec(value) : null;
  const triggerLabel = activeSpec
    ? t(activeSpec.titleKey)
    : (placeholderLabel ?? t("permission.selectorLabel"));
  const unsupportedSet = new Set(unsupportedModes);

  // Applies supported permission mode changes immediately, including transitions into full_access.
  const requestModeChange = useCallback(
    (nextMode: PermissionMode) => {
      applyPermissionModeChange(
        nextMode,
        value,
        disabled,
        unsupportedModes,
        onChange,
      );
    },
    [disabled, onChange, unsupportedModes, value],
  );

  const triggerRef = useRef<HTMLButtonElement | null>(null);

  // Registers scoped Ctrl+Shift+M (Cmd+Shift+M on macOS) via `appShortcutRegistry`, skipping unsupported modes.
  useShortcut(
    "cycle-permission-mode",
    () => cyclePermissionMode(value, disabled, unsupportedModes, onChange),
    {
      scope: "composer",
      enabled: shortcutEnabled && !disabled,
      allowWhenModalOpen: false,
      containerRef: triggerRef,
    },
  );

  // Renders a single accessible radio option with icon, localized title, and description.
  const renderOption = (spec: PermissionModeSpec) => {
    const modeUnsupported = unsupportedSet.has(spec.id);
    return (
      <AppDropdownMenuRadioItem
        key={spec.id}
        value={spec.id}
        disabled={modeUnsupported}
        data-testid={`permission-option-${spec.id}`}
        className="min-h-12 items-start gap-2.5 rounded-md py-2 pr-8 pl-2 text-base"
      >
        <PermissionModeIcon
          mode={spec.id}
          className={cn("mt-0.5 size-4.5 shrink-0", spec.iconClassName)}
        />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className={cn("text-base font-normal", spec.titleClassName)}>
            {t(spec.titleKey)}
          </span>
          <span className="text-sm leading-snug text-muted-foreground">
            {t(spec.descriptionKey)}
          </span>
        </div>
      </AppDropdownMenuRadioItem>
    );
  };

  return (
    <DropdownMenu open={isOpen} onOpenChange={handleOpenChange}>
      <Tooltip disabled={isOpen}>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              disabled={disabled}
              render={
                <Pressable
                  ref={triggerRef}
                  type="button"
                  disabled={disabled}
                  data-testid="permission-mode-trigger"
                  data-permission-mode={value ?? ""}
                  data-full-access-active={
                    value === "full_access" ? "true" : undefined
                  }
                  data-composer-collapse-priority="0"
                  aria-label={`${t("permission.selectorLabel")}: ${triggerLabel}`}
                  className={cn(
                    "group/perm inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-base font-normal transition-colors hover:bg-hover aria-expanded:bg-hover data-popup-open:bg-hover data-popup-open:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 data-[composer-compact=true]:w-7 data-[composer-compact=true]:justify-center data-[composer-compact=true]:gap-0 data-[composer-compact=true]:px-0",
                    activeSpec
                      ? activeSpec.triggerClassName
                      : "text-muted-foreground hover:text-foreground",
                  )}
                />
              }
            >
              {value !== null ? (
                <PermissionModeIcon mode={value} className="size-4 shrink-0" />
              ) : (
                <SlidersHorizontal className="size-4 shrink-0" />
              )}
              <RollingTriggerLabel
                labelKey={value ?? "unset"}
                label={triggerLabel}
                className="whitespace-nowrap group-data-[composer-compact=true]/perm:hidden"
              />
              <ChevronDown className="size-3.5 shrink-0 group-data-[composer-compact=true]/perm:hidden" />
            </DropdownMenuTrigger>
          }
        />
        <AppTooltipContent side="top">
          <ShortcutTooltipContent
            label={t("permission.selectorLabel")}
            shortcut={modeShortcut}
            isMac={isMac}
          />
        </AppTooltipContent>
      </Tooltip>

      <AppDropdownMenuContent
        align="start"
        side={side}
        sideOffset={4}
        data-testid="permission-mode-popover"
        className="w-80 rounded-lg p-1"
      >
        <DropdownMenuRadioGroup
          value={value ?? ""}
          onValueChange={(nextValue) => {
            if (
              nextValue === "read_only" ||
              nextValue === "ask" ||
              nextValue === "auto_edit" ||
              nextValue === "full_access"
            ) {
              requestModeChange(nextValue);
            }
          }}
        >
          {renderOption(READ_ONLY_PERMISSION_SPEC)}
          <DropdownMenuSeparator
            data-testid="permission-mode-divider"
            className="my-1 bg-border/50"
          />
          {MUTATING_PERMISSION_SPECS.map(renderOption)}
        </DropdownMenuRadioGroup>
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}
