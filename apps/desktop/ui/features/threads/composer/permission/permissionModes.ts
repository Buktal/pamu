/**
 * Permission mode metadata, 1+3 grouping, keyboard cycling order, and per-provider seed resolution.
 * Uses exclusively semantic color tokens defined in `apps/desktop/ui/App.css`.
 */
import type { DesktopSettings, PermissionMode } from "@pamu/contracts";
import type { TranslationKey } from "@/i18n";
import { clampGlobalSeedPermissionMode } from "@/state";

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
    iconClassName: "text-foreground",
    titleClassName: "text-foreground",
  },
  {
    id: "full_access",
    titleKey: "permission.modeFullAccessTitle",
    descriptionKey: "permission.modeFullAccessDescription",
    triggerClassName: "text-destructive-surface-foreground",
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

// Resolves a provider's persisted permission mode seed for new threads, clamping full_access to ask.
export function resolveProviderSeedPermissionMode(
  settings: DesktopSettings,
  providerId: string,
): PermissionMode {
  return clampGlobalSeedPermissionMode(
    settings.providerInstances[providerId]?.lastPermissionMode,
  );
}
