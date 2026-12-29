/**
 * Permission mode metadata, 1+3 grouping, and keyboard cycling order.
 * Uses exclusively semantic color tokens defined in `apps/desktop/ui/App.css`.
 */
import type { PermissionMode } from "@pamu/contracts";
import type { TranslationKey } from "@/i18n";

export interface PermissionModeSpec {
  id: PermissionMode;
  titleKey: TranslationKey;
  descriptionKey: TranslationKey;
  triggerClassName: string;
  iconClassName: string;
  titleClassName: string;
}

/** Standalone non-mutating mode rendered above the hairline divider in the 1+3 popover. */
export const READ_ONLY_PERMISSION_SPEC: PermissionModeSpec = {
  id: "read_only",
  titleKey: "permission.modeReadOnlyTitle",
  descriptionKey: "permission.modeReadOnlyDescription",
  triggerClassName: "text-muted-foreground hover:text-foreground",
  iconClassName: "text-foreground",
  titleClassName: "text-foreground",
};

/** Three mutating modes rendered below the hairline divider in the 1+3 popover. */
export const MUTATING_PERMISSION_SPECS: readonly PermissionModeSpec[] = [
  {
    id: "ask",
    titleKey: "permission.modeAskTitle",
    descriptionKey: "permission.modeAskDescription",
    triggerClassName: "text-muted-foreground hover:text-foreground",
    iconClassName: "text-foreground",
    titleClassName: "text-foreground",
  },
  {
    id: "auto_edit",
    titleKey: "permission.modeAutoEditTitle",
    descriptionKey: "permission.modeAutoEditDescription",
    triggerClassName: "text-warning-surface-foreground",
    iconClassName: "text-warning-surface-foreground",
    titleClassName: "text-warning-surface-foreground",
  },
  {
    id: "full_access",
    titleKey: "permission.modeFullAccessTitle",
    descriptionKey: "permission.modeFullAccessDescription",
    triggerClassName:
      "border border-destructive/40 bg-destructive-surface font-medium text-destructive-surface-foreground hover:bg-destructive-surface/90 aria-expanded:bg-destructive-surface/90 data-popup-open:bg-destructive-surface/90",
    iconClassName: "text-destructive-surface-foreground",
    titleClassName: "text-destructive-surface-foreground",
  },
];

/** Ordered permission modes matching the 1+3 popover top-to-bottom cycle order. */
export const ORDERED_PERMISSION_SPECS: readonly PermissionModeSpec[] = [
  READ_ONLY_PERMISSION_SPEC,
  ...MUTATING_PERMISSION_SPECS,
];

// Resolves metadata for a given PermissionMode, falling back safely to read_only.
export function getPermissionModeSpec(
  mode: PermissionMode,
): PermissionModeSpec {
  return (
    ORDERED_PERMISSION_SPECS.find((spec) => spec.id === mode) ??
    READ_ONLY_PERMISSION_SPEC
  );
}

// Advances to the next permission mode in deterministic 1+3 order for Ctrl+Shift+M cycling.
export function getNextPermissionMode(current: PermissionMode): PermissionMode {
  const index = ORDERED_PERMISSION_SPECS.findIndex(
    (spec) => spec.id === current,
  );
  const nextIndex =
    index === -1 ? 0 : (index + 1) % ORDERED_PERMISSION_SPECS.length;
  return ORDERED_PERMISSION_SPECS[nextIndex]?.id ?? "ask";
}

// Applies a supported permission mode transition immediately without confirmation gates.
export function applyPermissionModeChange(
  nextMode: PermissionMode,
  currentValue: PermissionMode | null,
  disabled: boolean,
  unsupportedModes: readonly PermissionMode[],
  onChange: (mode: PermissionMode) => void,
): boolean {
  if (
    disabled ||
    nextMode === currentValue ||
    unsupportedModes.includes(nextMode)
  ) {
    return false;
  }
  onChange(nextMode);
  return true;
}

// Cycles to the next supported permission mode and applies it immediately.
export function cyclePermissionMode(
  currentValue: PermissionMode | null,
  disabled: boolean,
  unsupportedModes: readonly PermissionMode[],
  onChange: (mode: PermissionMode) => void,
): boolean {
  let candidate = getNextPermissionMode(currentValue ?? "ask");
  for (let step = 0; step < ORDERED_PERMISSION_SPECS.length; step += 1) {
    if (!unsupportedModes.includes(candidate)) {
      return applyPermissionModeChange(
        candidate,
        currentValue,
        disabled,
        unsupportedModes,
        onChange,
      );
    }
    candidate = getNextPermissionMode(candidate);
  }
  return false;
}
