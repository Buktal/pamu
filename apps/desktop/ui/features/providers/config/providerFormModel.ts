/**
 * Pure form state models, validation rules, and secret-safe patch compilers for Provider Instances.
 * Delegates zero-echo secret transitions to `SecretField.tsx` and per-provider schema compilation to
 * `providerFieldSchema.ts`.
 */

import type {
  ProviderEnvVarPatch,
  ProviderInstanceConfig,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { isEqual } from "es-toolkit";
import { compileSecretFieldPatch } from "@/components/secret-field";
import { PROVIDER_UI_CATALOG } from "@/features/providers/providerDescriptorUi";
import i18n from "@/i18n";
import { appToast } from "@/state";
import { parseCostMultiplierInput } from "./costMultiplier";
import {
  buildProviderConfigFromDraft,
  type EnvVarDraftRow,
  type ProviderInstanceFormDraft,
  validateEditInstanceDraft,
} from "./providerFieldSchema";
import { CLAUDE_MODEL_MAPPING_ENV_KEYS } from "./providerPresets";

// Compiles UI env-var draft rows into ProviderEnvVarPatch[] with strict redaction for sensitive entries.
export function compileEnvVarPatches(
  rows: readonly EnvVarDraftRow[],
  options?: {
    trimAndOmitEmptyKeys?: ReadonlySet<string>;
  },
): ProviderEnvVarPatch[] {
  const seen = new Set<string>();
  const patches: ProviderEnvVarPatch[] = [];
  for (const row of rows) {
    const name = row.name.trim();
    const upperName = name.toUpperCase();
    if (!name || seen.has(upperName)) continue;
    seen.add(upperName);
    if (!row.sensitive) {
      if (options?.trimAndOmitEmptyKeys?.has(upperName)) {
        const trimmedValue = row.value.trim();
        if (!trimmedValue) continue;
        patches.push({
          name: upperName,
          sensitive: false,
          value: trimmedValue,
          secret: null,
        });
        continue;
      }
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

// Compiles a validated form draft into an UpdateProviderInstanceInput payload for host IPC.
export function compileUpdateInstanceInput(
  existing: ProviderInstanceConfig,
  draft: ProviderInstanceFormDraft,
): UpdateProviderInstanceInput {
  const config = buildProviderConfigFromDraft(existing, draft);
  const parsedMultiplier = parseCostMultiplierInput(draft.costMultiplier);
  if (!parsedMultiplier.ok) {
    throw new Error(
      `Invalid costMultiplier draft value: "${draft.costMultiplier}"`,
    );
  }
  return {
    id: existing.id,
    displayName: draft.displayName.trim() || existing.displayName,
    accentColor: draft.accentColor,
    enabled: draft.enabled,
    environment: compileEnvVarPatches(
      draft.environment,
      existing.providerKind === "claude"
        ? { trimAndOmitEmptyKeys: CLAUDE_MODEL_MAPPING_ENV_KEYS }
        : undefined,
    ),
    config,
    costMultiplierBps: parsedMultiplier.value,
    apiKey:
      existing.providerKind === "antigravity"
        ? compileSecretFieldPatch(draft.apiKey)
        : null,
    serverPassword:
      existing.providerKind === "opencode"
        ? compileSecretFieldPatch(draft.serverPassword)
        : null,
  };
}

// Returns whether the local form draft differs from the persisted ProviderInstanceConfig (including pending secret edits).
export function isInstanceDraftDirty(
  existing: ProviderInstanceConfig,
  draft: ProviderInstanceFormDraft,
): boolean {
  const parsedMultiplier = parseCostMultiplierInput(draft.costMultiplier);
  if (!parsedMultiplier.ok) return true;
  if (parsedMultiplier.value !== (existing.costMultiplierBps ?? null)) {
    return true;
  }
  const compiled = compileUpdateInstanceInput(existing, draft);
  if (compiled.displayName !== existing.displayName) return true;
  if (
    (compiled.accentColor ?? null) !==
    (existing.accentColor ??
      PROVIDER_UI_CATALOG[existing.providerKind].defaultAccentColor)
  ) {
    return true;
  }
  if (compiled.enabled !== existing.enabled) return true;
  if (compiled.apiKey && compiled.apiKey.action !== "keep") return true;
  if (compiled.serverPassword && compiled.serverPassword.action !== "keep") {
    return true;
  }
  if (!isEqual(compiled.config, existing.config)) {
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

// Validates and persists unsaved draft changes before invoking a host action (Sign In / Refresh Models);
// returns false if validation or persistence failed so callers never invoke actions with invalid or stale config.
export async function persistDraftBeforeAction(params: {
  existing: ProviderInstanceConfig;
  draft: ProviderInstanceFormDraft;
  onUpdate: (
    input: UpdateProviderInstanceInput,
  ) => Promise<ProviderInstanceConfig | null>;
  onSaved?: (saved: ProviderInstanceConfig) => void;
}): Promise<boolean> {
  const acpSource =
    params.existing.config.providerKind === "acp"
      ? params.existing.config.source
      : undefined;
  const validationError = validateEditInstanceDraft(
    params.existing.providerKind,
    params.draft,
    { acpSource },
  );
  if (validationError !== null) {
    appToast.error(i18n.t(validationError));
    return false;
  }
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
