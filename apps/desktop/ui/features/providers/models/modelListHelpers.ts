/**
 * Pure data helpers, capability cloning, validation, and auto-fold/search logic for
 * the per-instance `ProviderModelsCard` workbench.
 */

import {
  type CustomModelConfig,
  type CustomModelPricing,
  MAX_CUSTOM_MODELS_PER_INSTANCE,
  type ModelInfo,
  type ProviderInstanceConfig,
  type UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { fuzzyFilter } from "@/lib/fuzzyFilter";

/** Number of combined models above which search and folding activate automatically. */
export const AUTO_FOLD_MODEL_THRESHOLD = 8;

/** Canonical selectable reasoning effort identifiers supported in the inline editor. */
export const CUSTOM_MODEL_EFFORT_OPTIONS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type CustomModelEffortOption =
  (typeof CUSTOM_MODEL_EFFORT_OPTIONS)[number];

export interface ProviderModelRowItem {
  id: string;
  displayName: string;
  isCustom: boolean;
  isHidden: boolean;
  isFavorite: boolean;
  supportsVision: boolean;
  effortLevels: string[];
  defaultEffort: string | null;
  pricingMode: CustomModelPricing["mode"];
  customEntry: CustomModelConfig | null;
}

// Normalizes a model identifier for case-insensitive matching.
export function normalizeModelKey(id: string): string {
  return id.trim().toLowerCase();
}

// Checks whether a model's ID simply repeats its display name after punctuation folding.
export function doesSlugRepeatDisplayName(
  displayName: string,
  id: string,
): boolean {
  const fold = (raw: string) =>
    raw
      .trim()
      .toLowerCase()
      .replaceAll(/[\s._-]+/g, "-");
  return fold(displayName) === fold(id);
}

// Merges CLI-discovered models and persisted structured custom models with visibility/favorite state.
export function mergeProviderModelRows(params: {
  instance: Pick<
    ProviderInstanceConfig,
    "config" | "hiddenModels" | "favoriteModels"
  >;
  discoveredModels: readonly ModelInfo[];
}): ProviderModelRowItem[] {
  const { instance, discoveredModels } = params;
  const hiddenSet = new Set(instance.hiddenModels.map(normalizeModelKey));
  const favoriteOrder = instance.favoriteModels.map(normalizeModelKey);
  const favoriteSet = new Set(favoriteOrder);
  const customByKey = new Map<string, CustomModelConfig>();
  for (const entry of instance.config.customModels) {
    customByKey.set(normalizeModelKey(entry.id), entry);
  }

  const rows: ProviderModelRowItem[] = [];
  const seen = new Set<string>();

  for (const model of discoveredModels) {
    const key = normalizeModelKey(model.id);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const matchingCustom = customByKey.get(key) ?? null;
    if (matchingCustom) {
      rows.push({
        id: matchingCustom.id,
        displayName: matchingCustom.displayName?.trim() || matchingCustom.id,
        isCustom: true,
        isHidden: hiddenSet.has(key),
        isFavorite: favoriteSet.has(key),
        supportsVision: matchingCustom.supportsVision,
        effortLevels: [...matchingCustom.effortLevels],
        defaultEffort: matchingCustom.defaultEffort,
        pricingMode: matchingCustom.pricing.mode,
        customEntry: matchingCustom,
      });
    } else {
      rows.push({
        id: model.id,
        displayName: model.displayName.trim() || model.id,
        isCustom: false,
        isHidden: hiddenSet.has(key),
        isFavorite: favoriteSet.has(key),
        supportsVision: model.supportsVision,
        effortLevels: [...model.effortLevels],
        defaultEffort: model.defaultEffort,
        pricingMode: "catalog",
        customEntry: null,
      });
    }
  }

  for (const entry of instance.config.customModels) {
    const key = normalizeModelKey(entry.id);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    rows.push({
      id: entry.id,
      displayName: entry.displayName?.trim() || entry.id,
      isCustom: true,
      isHidden: hiddenSet.has(key),
      isFavorite: favoriteSet.has(key),
      supportsVision: entry.supportsVision,
      effortLevels: [...entry.effortLevels],
      defaultEffort: entry.defaultEffort,
      pricingMode: entry.pricing.mode,
      customEntry: entry,
    });
  }

  const favorites: ProviderModelRowItem[] = [];
  const others: ProviderModelRowItem[] = [];
  for (const row of rows) {
    if (row.isFavorite) {
      favorites.push(row);
    } else {
      others.push(row);
    }
  }
  favorites.sort(
    (a, b) =>
      favoriteOrder.indexOf(normalizeModelKey(a.id)) -
      favoriteOrder.indexOf(normalizeModelKey(b.id)),
  );
  return [...favorites, ...others];
}

// Resolves a valid `defaultEffort` given normalized effort levels and an optional candidate.
export function resolveCustomModelDefaultEffort(
  effortLevels: readonly string[],
  candidate: string | null | undefined,
): string | null {
  if (effortLevels.length === 0) return null;
  const normalized = candidate?.trim().toLowerCase() || null;
  if (normalized && effortLevels.includes(normalized)) return normalized;
  return effortLevels[0] ?? null;
}

// Applies fuzzy search and automatic > 8 model folding while keeping expanded rows deterministic.
export function filterAndFoldModelRows(params: {
  rows: readonly ProviderModelRowItem[];
  query: string;
  showAll: boolean;
}): {
  filtered: ProviderModelRowItem[];
  visible: ProviderModelRowItem[];
  hiddenFoldCount: number;
  shouldShowSearch: boolean;
  isFiltering: boolean;
} {
  const { rows, query, showAll } = params;
  const trimmed = query.trim();
  const isFiltering = trimmed.length > 0;
  const shouldShowSearch =
    rows.length > AUTO_FOLD_MODEL_THRESHOLD || isFiltering;
  const filtered = isFiltering
    ? fuzzyFilter(rows, trimmed, (row) => `${row.displayName} ${row.id}`)
    : [...rows];
  if (showAll || isFiltering || filtered.length <= AUTO_FOLD_MODEL_THRESHOLD) {
    return {
      filtered,
      visible: filtered,
      hiddenFoldCount: 0,
      shouldShowSearch,
      isFiltering,
    };
  }
  return {
    filtered,
    visible: filtered.slice(0, AUTO_FOLD_MODEL_THRESHOLD),
    hiddenFoldCount: filtered.length - AUTO_FOLD_MODEL_THRESHOLD,
    shouldShowSearch,
    isFiltering,
  };
}

export type CustomModelValidationError =
  "emptyId" | "reservedId" | "duplicateId" | "limitReached" | "invalidPricing";

/** i18n keys for custom model quick-add and inline-editor validation errors. */
export const CUSTOM_MODEL_ERROR_KEYS: Readonly<
  Record<
    CustomModelValidationError,
    | "provider.modelsErrorEmpty"
    | "provider.modelsErrorReserved"
    | "provider.modelsErrorDuplicate"
    | "provider.modelsErrorLimit"
    | "provider.modelsErrorInvalidPricing"
  >
> = {
  emptyId: "provider.modelsErrorEmpty",
  reservedId: "provider.modelsErrorReserved",
  duplicateId: "provider.modelsErrorDuplicate",
  limitReached: "provider.modelsErrorLimit",
  invalidPricing: "provider.modelsErrorInvalidPricing",
};

/** i18n keys for selectable reasoning effort chips in the inline model editor. */
export const CUSTOM_MODEL_EFFORT_LABELS: Readonly<
  Record<
    CustomModelEffortOption,
    | "composer.effortLevelLow"
    | "composer.effortLevelMedium"
    | "composer.effortLevelHigh"
    | "composer.effortLevelXhigh"
    | "composer.effortLevelMax"
  >
> = {
  low: "composer.effortLevelLow",
  medium: "composer.effortLevelMedium",
  high: "composer.effortLevelHigh",
  xhigh: "composer.effortLevelXhigh",
  max: "composer.effortLevelMax",
};

// Validates a candidate model ID before adding it via the quick-add input.
export function validateNewCustomModelId(
  rawId: string,
  existingRows: readonly ProviderModelRowItem[],
  customCount: number,
): CustomModelValidationError | null {
  if (customCount >= MAX_CUSTOM_MODELS_PER_INSTANCE) return "limitReached";
  const trimmed = rawId.trim();
  if (!trimmed) return "emptyId";
  const key = normalizeModelKey(trimmed);
  if (key === "default") return "reservedId";
  if (existingRows.some((row) => normalizeModelKey(row.id) === key)) {
    return "duplicateId";
  }
  return null;
}

// Validates edits to an existing custom model entry (allowing the model to keep its own ID).
export function validateCustomModelEdit(
  originalId: string,
  draft: CustomModelConfig,
  existingRows: readonly ProviderModelRowItem[],
): CustomModelValidationError | null {
  const trimmed = draft.id.trim();
  if (!trimmed) return "emptyId";
  const key = normalizeModelKey(trimmed);
  if (key === "default") return "reservedId";
  const originalKey = normalizeModelKey(originalId);
  if (
    key !== originalKey &&
    existingRows.some((row) => normalizeModelKey(row.id) === key)
  ) {
    return "duplicateId";
  }
  return null;
}

// Toggles one reasoning effort level chip and keeps `defaultEffort` valid.
export function toggleCustomModelEffort(
  draft: CustomModelConfig,
  level: string,
): CustomModelConfig {
  const normalized = level.trim().toLowerCase();
  const exists = draft.effortLevels.includes(normalized);
  const nextLevels = exists
    ? draft.effortLevels.filter((item) => item !== normalized)
    : CUSTOM_MODEL_EFFORT_OPTIONS.filter(
        (opt) => opt === normalized || draft.effortLevels.includes(opt),
      );
  return {
    ...draft,
    effortLevels: [...nextLevels],
    defaultEffort: resolveCustomModelDefaultEffort(
      nextLevels,
      draft.defaultEffort,
    ),
  };
}

// Copies vision and reasoning effort capabilities from another row onto a custom model draft.
export function copyCapabilitiesFromRow(
  draft: CustomModelConfig,
  source: ProviderModelRowItem,
): CustomModelConfig {
  const normalizedEfforts = source.effortLevels
    .map((lvl) => lvl.trim().toLowerCase())
    .filter(Boolean);
  return {
    ...draft,
    supportsVision: source.supportsVision,
    effortLevels: normalizedEfforts,
    defaultEffort: resolveCustomModelDefaultEffort(
      normalizedEfforts,
      source.defaultEffort,
    ),
  };
}

// Toggles membership of a model ID inside a case-insensitive preference array.
export function toggleModelPreferenceId(
  current: readonly string[],
  modelId: string,
  present: boolean,
): string[] {
  const key = normalizeModelKey(modelId);
  const filtered = current.filter((item) => normalizeModelKey(item) !== key);
  return present ? [...filtered, modelId] : filtered;
}

// Builds an `UpdateProviderInstanceInput` appending a new structured custom model ID.
export function buildQuickAddModelPatch(
  instance: ProviderInstanceConfig,
  rawId: string,
): UpdateProviderInstanceInput {
  const nextModels: CustomModelConfig[] = [
    ...instance.config.customModels,
    {
      id: rawId.trim(),
      displayName: null,
      supportsVision: false,
      effortLevels: [],
      defaultEffort: null,
      pricing: { mode: "catalog" },
    },
  ];
  return {
    id: instance.id,
    config: { ...instance.config, customModels: nextModels },
  };
}

// Builds an `UpdateProviderInstanceInput` saving an edited custom model and syncing renamed preference IDs.
export function buildEditedModelPatch(
  instance: ProviderInstanceConfig,
  originalId: string,
  next: CustomModelConfig,
): UpdateProviderInstanceInput {
  const oldKey = normalizeModelKey(originalId);
  const nextModels = instance.config.customModels.map((item) =>
    normalizeModelKey(item.id) === oldKey ? next : item,
  );
  const patch: UpdateProviderInstanceInput = {
    id: instance.id,
    config: { ...instance.config, customModels: nextModels },
  };
  if (oldKey !== normalizeModelKey(next.id)) {
    patch.hiddenModels = instance.hiddenModels.map((id) =>
      normalizeModelKey(id) === oldKey ? next.id : id,
    );
    patch.favoriteModels = instance.favoriteModels.map((id) =>
      normalizeModelKey(id) === oldKey ? next.id : id,
    );
  }
  return patch;
}

// Builds an `UpdateProviderInstanceInput` removing a custom model and clearing stale preference IDs.
export function buildDeletedModelPatch(
  instance: ProviderInstanceConfig,
  modelId: string,
): UpdateProviderInstanceInput {
  const key = normalizeModelKey(modelId);
  return {
    id: instance.id,
    config: {
      ...instance.config,
      customModels: instance.config.customModels.filter(
        (item) => normalizeModelKey(item.id) !== key,
      ),
    },
    hiddenModels: instance.hiddenModels.filter(
      (id) => normalizeModelKey(id) !== key,
    ),
    favoriteModels: instance.favoriteModels.filter(
      (id) => normalizeModelKey(id) !== key,
    ),
  };
}
