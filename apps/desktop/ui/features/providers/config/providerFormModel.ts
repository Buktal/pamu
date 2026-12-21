/**
 * Pure form state models, validation rules, and secret-safe patch compilers for Provider Instances.
 * Delegates zero-echo secret transitions to `SecretField.tsx` and per-driver schema compilation to
 * `driverFieldSchema.ts`, while preserving backward-compatible re-exports for all callers.
 */

import type {
  ProviderEnvVarPatch,
  ProviderInstanceConfig,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { PROVIDER_DRIVER_CATALOG } from "@/features/providers/providerDrivers";
import {
  buildDriverConfigFromDraft,
  type EnvVarDraftRow,
  type ProviderInstanceFormDraft,
} from "./driverFieldSchema";
import { compileSecretFieldPatch } from "./SecretField";

export {
  type AddInstanceDraft,
  type AddInstanceValidationError,
  buildDriverConfigFromDraft,
  compileCreateInstanceInput,
  createEnvVarDraftRows,
  createInitialAddDraft,
  createInstanceFormDraft,
  DRIVER_FIELD_SCHEMA,
  type DriverFieldDescriptor,
  type DriverFieldId,
  type DriverFieldKind,
  type DriverFieldSection,
  type DriverSchemaDefinition,
  type EditInstanceValidationError,
  type EnvVarDraftRow,
  getDriverAddFields,
  getDriverEditConfigFields,
  getDriverExecutableField,
  isValidOptionalServerUrl,
  normalizeCustomModels,
  normalizeLiteralCommandArgs,
  type ProviderInstanceFormDraft,
  validateAddInstanceDraft,
  validateEditInstanceDraft,
} from "./driverFieldSchema";
export {
  beginReplaceSecret,
  cancelSecretEdit,
  compileSecretFieldPatch,
  createSecretFieldDraft,
  markClearSecret,
  type SecretFieldDraft,
  updateSecretInputValue,
} from "./SecretField";

// Compiles UI env-var draft rows into ProviderEnvVarPatch[] with strict redaction for sensitive entries.
export function compileEnvVarPatches(
  rows: readonly EnvVarDraftRow[],
): ProviderEnvVarPatch[] {
  const seen = new Set<string>();
  const patches: ProviderEnvVarPatch[] = [];
  for (const row of rows) {
    const name = row.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    if (!row.sensitive) {
      patches.push({
        name,
        sensitive: false,
        value: row.value,
        secret: null,
      });
      continue;
    }
    const secretPatch = compileSecretFieldPatch({
      hasStoredSecret: row.hasStoredSecret,
      mode: row.secretMode,
      inputValue: row.value,
    });
    patches.push({
      name,
      sensitive: true,
      value: null,
      secret: secretPatch,
    });
  }
  return patches;
}

// Compiles a form draft into a validated UpdateProviderInstanceInput payload for host IPC.
export function compileUpdateInstanceInput(
  existing: ProviderInstanceConfig,
  draft: ProviderInstanceFormDraft,
): UpdateProviderInstanceInput {
  const config = buildDriverConfigFromDraft(existing, draft);
  return {
    id: existing.id,
    displayName: draft.displayName.trim() || existing.displayName,
    accentColor: draft.accentColor,
    enabled: draft.enabled,
    environment: compileEnvVarPatches(draft.environment),
    config,
    apiKey:
      existing.driver === "antigravity"
        ? compileSecretFieldPatch(draft.apiKey)
        : null,
    serverPassword:
      existing.driver === "opencode"
        ? compileSecretFieldPatch(draft.serverPassword)
        : null,
  };
}

// Returns whether the local form draft differs from the persisted ProviderInstanceConfig (including pending secret edits).
export function isInstanceDraftDirty(
  existing: ProviderInstanceConfig,
  draft: ProviderInstanceFormDraft,
): boolean {
  const compiled = compileUpdateInstanceInput(existing, draft);
  if (compiled.displayName !== existing.displayName) return true;
  if (
    (compiled.accentColor ?? null) !==
    (existing.accentColor ??
      PROVIDER_DRIVER_CATALOG[existing.driver].defaultAccentColor)
  ) {
    return true;
  }
  if (compiled.enabled !== existing.enabled) return true;
  if (compiled.apiKey && compiled.apiKey.action !== "keep") return true;
  if (compiled.serverPassword && compiled.serverPassword.action !== "keep") {
    return true;
  }
  if (JSON.stringify(compiled.config) !== JSON.stringify(existing.config)) {
    return true;
  }

  const patches = compiled.environment ?? [];
  if (patches.length !== existing.environment.length) return true;
  for (let i = 0; i < patches.length; i += 1) {
    const patch = patches[i];
    const prev = existing.environment[i];
    if (!patch || !prev) return true;
    if (patch.name !== prev.name || patch.sensitive !== prev.sensitive) {
      return true;
    }
    if (patch.sensitive) {
      if (patch.secret && patch.secret.action !== "keep") return true;
    } else if ((patch.value ?? "") !== (prev.value ?? "")) {
      return true;
    }
  }
  return false;
}

// Persists unsaved draft changes before invoking an Antigravity host action (Sign In / Refresh Models);
// returns false if persistence failed so callers never invoke backend actions with stale config.
export async function persistDraftBeforeAction(params: {
  existing: ProviderInstanceConfig;
  draft: ProviderInstanceFormDraft;
  onUpdate: (
    input: UpdateProviderInstanceInput,
  ) => Promise<ProviderInstanceConfig | null>;
  onSaved?: (saved: ProviderInstanceConfig) => void;
}): Promise<boolean> {
  if (!isInstanceDraftDirty(params.existing, params.draft)) {
    return true;
  }
  const payload = compileUpdateInstanceInput(params.existing, params.draft);
  const saved = await params.onUpdate(payload);
  if (!saved) {
    return false;
  }
  params.onSaved?.(saved);
  return true;
}
