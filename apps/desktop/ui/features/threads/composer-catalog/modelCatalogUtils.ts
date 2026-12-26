/**
 * Pure model catalog filtering, effort-level resolution, Ctrl+T cycling, display label formatting,
 * and per-provider execution seed helpers shared by ModelPickerPopover, HomeView, and ThreadView.
 */
import type {
  DesktopSettings,
  ModelInfo,
  PermissionMode,
} from "@pamu/contracts";
import { resolveProviderSeedPermissionMode } from "@/features/threads/composer/permission/permissionModes";
import type { TranslationKey } from "@/i18n";
import { fuzzyFilter, fuzzyMatchText } from "@/lib/fuzzyFilter";

export interface ProviderExecutionSeed {
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
}

const EFFORT_LABEL_KEYS: Readonly<Record<string, TranslationKey>> = {
  low: "composer.effortLevelLow",
  medium: "composer.effortLevelMedium",
  high: "composer.effortLevelHigh",
  xhigh: "composer.effortLevelXhigh",
  max: "composer.effortLevelMax",
};

// Filters out hidden models (keeping the currently active model) and pins favorites first.
export function applyInstanceModelPreferences(
  models: readonly ModelInfo[],
  preferences: {
    hiddenModels?: readonly string[];
    favoriteModels?: readonly string[];
    activeModelId?: string | null;
  },
): { models: ModelInfo[]; favoriteIds: ReadonlySet<string> } {
  const hiddenSet = new Set(
    (preferences.hiddenModels ?? []).map((id) => id.trim().toLowerCase()),
  );
  const favoriteOrder = (preferences.favoriteModels ?? []).map((id) =>
    id.trim().toLowerCase(),
  );
  const favoriteIds = new Set(favoriteOrder);
  const activeKey = preferences.activeModelId?.trim().toLowerCase() || null;

  const visible = models.filter((model) => {
    const key = model.id.trim().toLowerCase();
    return key === activeKey || !hiddenSet.has(key);
  });

  const favorites: ModelInfo[] = [];
  const rest: ModelInfo[] = [];
  for (const model of visible) {
    if (favoriteIds.has(model.id.trim().toLowerCase())) {
      favorites.push(model);
    } else {
      rest.push(model);
    }
  }
  favorites.sort(
    (a, b) =>
      favoriteOrder.indexOf(a.id.trim().toLowerCase()) -
      favoriteOrder.indexOf(b.id.trim().toLowerCase()),
  );
  return { models: [...favorites, ...rest], favoriteIds };
}

// Filters cached catalog models by fuzzy match across display name, id, and description.
export function filterCatalogModels(
  models: readonly ModelInfo[],
  rawQuery: string,
): ModelInfo[] {
  return fuzzyFilter(
    models,
    rawQuery,
    (model) => `${model.displayName} ${model.id} ${model.description ?? ""}`,
  );
}

// Checks whether the built-in "Default (use CLI config)" option matches the search filter query.
export function matchesDefaultModelOption(
  rawQuery: string,
  localizedDefaultTitle: string,
): boolean {
  return fuzzyMatchText(`default cli 默认 ${localizedDefaultTitle}`, rawQuery);
}

// Finds the currently selected model entry in the catalog by exact or case-insensitive ID match.
export function findSelectedCatalogModel(
  models: readonly ModelInfo[],
  modelId: string | null | undefined,
): ModelInfo | null {
  const target = modelId?.trim();
  if (!target) return null;
  return (
    models.find((model) => model.id === target) ??
    models.find((model) => model.id.toLowerCase() === target.toLowerCase()) ??
    null
  );
}

// Resolves the effective reasoning effort level for a model, falling back to its declared default or first level.
export function resolveEffectiveReasoningEffort(
  model: ModelInfo | null,
  currentEffort: string | null | undefined,
): string | null {
  if (!model || model.effortLevels.length === 0) {
    return null;
  }
  const normalized = currentEffort?.trim().toLowerCase();
  if (normalized) {
    const match = model.effortLevels.find(
      (level) => level.toLowerCase() === normalized,
    );
    if (match) return match;
  }
  if (
    model.defaultEffort &&
    model.effortLevels.includes(model.defaultEffort.toLowerCase())
  ) {
    return model.defaultEffort.toLowerCase();
  }
  return model.effortLevels[0] ?? null;
}

// Cycles to the next reasoning effort level for the selected model when it declares 2+ levels (Ctrl+T).
export function getNextReasoningEffort(
  model: ModelInfo | null,
  currentEffort: string | null | undefined,
): string | null {
  if (!model || model.effortLevels.length < 2) {
    return null;
  }
  const active = resolveEffectiveReasoningEffort(model, currentEffort);
  const index = active ? model.effortLevels.indexOf(active) : -1;
  const nextIndex = index === -1 ? 0 : (index + 1) % model.effortLevels.length;
  return model.effortLevels[nextIndex] ?? null;
}

// Maps a reasoning effort identifier to its i18n translation key, or null for custom vendor labels.
export function effortLevelLabelKey(
  level: string | null,
): TranslationKey | null {
  if (!level) return null;
  return EFFORT_LABEL_KEYS[level.trim().toLowerCase()] ?? null;
}

// Resolves a provider's persisted seed execution settings (permission, model, effort) for newly created threads.
export function resolveProviderSeedExecutionSettings(
  settings: DesktopSettings,
  providerId: string,
): ProviderExecutionSeed {
  const pref = settings.providerInstances[providerId];
  return {
    permissionMode: resolveProviderSeedPermissionMode(settings, providerId),
    modelId: pref?.lastModelId?.trim() || null,
    reasoningEffort: pref?.lastReasoningEffort?.trim() || null,
  };
}
