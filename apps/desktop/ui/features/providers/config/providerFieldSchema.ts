/**
 * Declarative per-provider field schema for all 6 Provider kinds (`claude`, `codex`, `antigravity`,
 * `opencode`, `pi`, `acp`). Single source of truth for Add/Edit field visibility, i18n copy keys,
 * test IDs, input normalization, validation parity, and typed provider config compilation.
 */

import type {
  AcpSourceKind,
  AntigravityAuthMethod,
  CreateProviderInstanceInput,
  CustomModelConfig,
  ProviderAccentColor,
  ProviderConfig,
  ProviderEnvVarEntry,
  ProviderInstanceConfig,
  ProviderKind,
} from "@pamu/contracts";
import { uniq } from "es-toolkit";
import {
  createSecretFieldDraft,
  type SecretFieldDraft,
} from "@/components/secret-field";
import { resolveCustomModelDefaultEffort } from "@/features/providers/models";
import {
  createDefaultProviderConfig,
  MAX_PROVIDER_INSTANCES,
  PROVIDER_UI_CATALOG,
} from "@/features/providers/providerDescriptorUi";
import type { TranslationKey } from "@/i18n";
import { normalizePathInput } from "@/state";
import {
  formatCostMultiplierBpsInput,
  parseCostMultiplierInput,
} from "./costMultiplier";

export interface EnvVarDraftRow {
  rowId: string;
  name: string;
  sensitive: boolean;
  value: string;
  hasStoredSecret: boolean;
  secretMode: "keep" | "set" | "clear";
}

export interface ProviderInstanceFormDraft {
  displayName: string;
  accentColor: ProviderAccentColor;
  enabled: boolean;
  binaryPath: string;
  homePath: string;
  shadowHomePath: string;
  authMethod: AntigravityAuthMethod;
  apiKey: SecretFieldDraft;
  gcpProject: string;
  gcpLocation: string;
  serverUrl: string;
  serverPassword: SecretFieldDraft;
  launchArgs: string;
  commandPath: string;
  commandArgs: string[];
  authMethodId: string;
  costMultiplier: string;
  customModels: CustomModelConfig[];
  environment: EnvVarDraftRow[];
}

export interface AddInstanceDraft {
  providerKind: ProviderKind;
  displayName: string;
  accentColor: ProviderAccentColor;
  commandPath: string;
  commandArgs: string[];
  serverUrl: string;
  homePath: string;
}

export type SchemaFieldValidationError =
  "provider.acpCommandRequired" | "provider.invalidServerUrl";

export type AddInstanceValidationError =
  | "provider.limitReachedError"
  | "provider.displayNameRequired"
  | SchemaFieldValidationError;

export type EditInstanceValidationError =
  SchemaFieldValidationError | "provider.invalidCostMultiplier";

export type ProviderFieldKind =
  | "path"
  | "directory"
  | "url"
  | "secret"
  | "text"
  | "literalArgs"
  | "authMethod";

export type ProviderFieldSection = "executable" | "config" | "auth";

export type ProviderFieldId =
  | "binaryPath"
  | "commandPath"
  | "homePath"
  | "shadowHomePath"
  | "serverUrl"
  | "serverPassword"
  | "launchArgs"
  | "commandArgs"
  | "authMethodId"
  | "authMethod"
  | "apiKey"
  | "gcpProject"
  | "gcpLocation";

export interface ProviderFieldDescriptor {
  id: ProviderFieldId;
  kind: ProviderFieldKind;
  section: ProviderFieldSection;
  showInAdd: boolean;
  showInEdit: boolean;
  required?: boolean;
  labelKey: TranslationKey;
  hintKey?: TranslationKey;
  placeholderKey?: TranslationKey;
  errorKey?: SchemaFieldValidationError;
  addInputId?: string;
  addTestId?: string;
  editInputId?: string;
  editTestId?: string;
  maskedBadgeTestId?: string;
  replaceTestId?: string;
  clearTestId?: string;
}

export interface ProviderSchemaDefinition {
  providerKind: ProviderKind;
  executableField: ProviderFieldDescriptor;
  fields: readonly ProviderFieldDescriptor[];
}

const STANDARD_EXECUTABLE_FIELD: ProviderFieldDescriptor = {
  id: "binaryPath",
  kind: "path",
  section: "executable",
  showInAdd: false,
  showInEdit: true,
  labelKey: "provider.pathLabel",
  hintKey: "provider.pathHint",
  editInputId: "provider-executable-path",
  editTestId: "provider-path-input",
};

const ACP_EXECUTABLE_FIELD: ProviderFieldDescriptor = {
  id: "commandPath",
  kind: "path",
  section: "executable",
  showInAdd: true,
  showInEdit: true,
  required: true,
  labelKey: "provider.acpCommandPathLabel",
  placeholderKey: "provider.acpPathUnix",
  errorKey: "provider.acpCommandRequired",
  addInputId: "add-acp-command-path",
  addTestId: "add-acp-command-input",
  editInputId: "provider-executable-path",
  editTestId: "provider-path-input",
};

/** Declarative single source of truth describing all provider-specific form fields across the 6 kinds. */
export const PROVIDER_FIELD_SCHEMA: Readonly<
  Record<ProviderKind, ProviderSchemaDefinition>
> = {
  claude: {
    providerKind: "claude",
    executableField: STANDARD_EXECUTABLE_FIELD,
    fields: [
      {
        id: "homePath",
        kind: "directory",
        section: "config",
        showInAdd: true,
        showInEdit: true,
        labelKey: "provider.claudeHomePathLabel",
        hintKey: "provider.claudeHomePathHint",
        placeholderKey: "provider.homePathPlaceholder",
        addInputId: "add-instance-home-path",
        addTestId: "add-instance-home-input",
        editInputId: "provider-home-path",
        editTestId: "provider-home-path-input",
      },
    ],
  },
  codex: {
    providerKind: "codex",
    executableField: STANDARD_EXECUTABLE_FIELD,
    fields: [
      {
        id: "homePath",
        kind: "directory",
        section: "config",
        showInAdd: true,
        showInEdit: true,
        labelKey: "provider.codexHomePathLabel",
        hintKey: "provider.codexHomePathHint",
        placeholderKey: "provider.homePathPlaceholder",
        addInputId: "add-instance-home-path",
        addTestId: "add-instance-home-input",
        editInputId: "provider-home-path",
        editTestId: "provider-home-path-input",
      },
      {
        id: "shadowHomePath",
        kind: "directory",
        section: "config",
        showInAdd: false,
        showInEdit: true,
        labelKey: "provider.codexShadowHomeLabel",
        hintKey: "provider.codexShadowHomeHint",
        placeholderKey: "provider.homePathPlaceholder",
        editInputId: "codex-shadow-home-path",
        editTestId: "codex-shadow-home-input",
      },
    ],
  },
  antigravity: {
    providerKind: "antigravity",
    executableField: STANDARD_EXECUTABLE_FIELD,
    fields: [
      {
        id: "authMethod",
        kind: "authMethod",
        section: "auth",
        showInAdd: false,
        showInEdit: true,
        labelKey: "provider.agyAuthMethodLabel",
      },
      {
        id: "gcpProject",
        kind: "text",
        section: "auth",
        showInAdd: false,
        showInEdit: true,
        labelKey: "provider.agyGcpProjectLabel",
        placeholderKey: "provider.agyGcpProjectPlaceholder",
        editInputId: "agy-gcp-project",
        editTestId: "agy-gcp-project-input",
      },
      {
        id: "gcpLocation",
        kind: "text",
        section: "auth",
        showInAdd: false,
        showInEdit: true,
        labelKey: "provider.agyGcpLocationLabel",
        placeholderKey: "provider.agyGcpLocationPlaceholder",
        editInputId: "agy-gcp-location",
        editTestId: "agy-gcp-location-input",
      },
      {
        id: "apiKey",
        kind: "secret",
        section: "auth",
        showInAdd: false,
        showInEdit: true,
        labelKey: "provider.agyApiKeyLabel",
        placeholderKey: "provider.secretEnterNewPlaceholder",
        editInputId: "agy-apikey",
        editTestId: "agy-apikey-input",
        maskedBadgeTestId: "agy-apikey-masked-badge",
        replaceTestId: "agy-apikey-replace",
        clearTestId: "agy-apikey-clear",
      },
    ],
  },
  opencode: {
    providerKind: "opencode",
    executableField: STANDARD_EXECUTABLE_FIELD,
    fields: [
      {
        id: "serverUrl",
        kind: "url",
        section: "config",
        showInAdd: true,
        showInEdit: true,
        labelKey: "provider.opencodeServerUrlLabel",
        hintKey: "provider.opencodeServerUrlHint",
        placeholderKey: "provider.opencodeServerUrlPlaceholder",
        errorKey: "provider.invalidServerUrl",
        addInputId: "add-instance-server-url",
        addTestId: "add-instance-server-url-input",
        editInputId: "opencode-server-url",
        editTestId: "opencode-server-url-input",
      },
      {
        id: "serverPassword",
        kind: "secret",
        section: "config",
        showInAdd: false,
        showInEdit: true,
        labelKey: "provider.opencodePasswordLabel",
        placeholderKey: "provider.secretEnterNewPlaceholder",
        editInputId: "opencode-password",
        editTestId: "opencode-password-input",
        maskedBadgeTestId: "opencode-password-masked-badge",
        replaceTestId: "opencode-password-replace",
        clearTestId: "opencode-password-clear",
      },
    ],
  },
  pi: {
    providerKind: "pi",
    executableField: STANDARD_EXECUTABLE_FIELD,
    fields: [
      {
        id: "launchArgs",
        kind: "text",
        section: "config",
        showInAdd: false,
        showInEdit: true,
        labelKey: "provider.piLaunchArgsLabel",
        hintKey: "provider.piLaunchArgsHint",
        placeholderKey: "provider.piLaunchArgsPlaceholder",
        editInputId: "pi-launch-args",
        editTestId: "pi-launch-args-input",
      },
    ],
  },
  acp: {
    providerKind: "acp",
    executableField: ACP_EXECUTABLE_FIELD,
    fields: [
      {
        id: "commandArgs",
        kind: "literalArgs",
        section: "config",
        showInAdd: true,
        showInEdit: true,
        labelKey: "provider.acpArgsLabel",
        hintKey: "provider.acpArgsHint",
        placeholderKey: "provider.acpArgPlaceholder",
        addTestId: "add-acp-arg-input",
        editTestId: "acp-arg-input",
      },
      {
        id: "authMethodId",
        kind: "text",
        section: "config",
        showInAdd: false,
        showInEdit: true,
        labelKey: "provider.acpAuthMethodIdLabel",
        placeholderKey: "provider.acpAuthMethodIdPlaceholder",
        editInputId: "acp-auth-method-id",
        editTestId: "acp-auth-method-id-input",
      },
    ],
  },
};

// Returns the executable/command path descriptor declared for a provider kind.
export function getProviderExecutableField(
  providerKind: ProviderKind,
): ProviderFieldDescriptor {
  return PROVIDER_FIELD_SCHEMA[providerKind].executableField;
}

// Returns the ordered schema fields rendered in the Add Provider Instance dialog for a provider kind.
export function getProviderAddFields(
  providerKind: ProviderKind,
): readonly ProviderFieldDescriptor[] {
  const schema = PROVIDER_FIELD_SCHEMA[providerKind];
  return [schema.executableField, ...schema.fields].filter(
    (field) => field.showInAdd,
  );
}

// Returns the ordered config-section fields rendered by ProviderConfigFields for a provider kind.
export function getProviderEditConfigFields(
  providerKind: ProviderKind,
): readonly ProviderFieldDescriptor[] {
  return PROVIDER_FIELD_SCHEMA[providerKind].fields.filter(
    (field) => field.section === "config" && field.showInEdit,
  );
}

// Checks whether an optional OpenCode server URL has an explicit http:// or https:// scheme.
export function isValidOptionalServerUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

// Normalizes and deduplicates structured custom model entries while preserving user order.
export function normalizeCustomModels(
  models: readonly CustomModelConfig[],
): CustomModelConfig[] {
  const seen = new Set<string>();
  const out: CustomModelConfig[] = [];
  for (const raw of models) {
    const id = raw.id.trim();
    if (!id || id.toLowerCase() === "default") continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const displayName = raw.displayName?.trim() || null;
    const effortLevels = uniq(
      raw.effortLevels.map((lvl) => lvl.trim().toLowerCase()).filter(Boolean),
    );
    const defaultEffort = resolveCustomModelDefaultEffort(
      effortLevels,
      raw.defaultEffort,
    );
    out.push({
      id,
      displayName,
      supportsVision: raw.supportsVision,
      effortLevels,
      defaultEffort,
      pricing: raw.pricing ?? { mode: "catalog" },
    });
  }
  return out;
}

// Filters blank lines out of literal ACP commandArgs while keeping every non-empty argument verbatim.
export function normalizeLiteralCommandArgs(args: readonly string[]): string[] {
  return args.filter((arg) => arg.length > 0);
}

// Initializes UI draft rows from persisted secret-free ProviderEnvVarEntry items (never echoes secret values).
export function createEnvVarDraftRows(
  entries: readonly ProviderEnvVarEntry[],
): EnvVarDraftRow[] {
  return entries.map((entry, index) => ({
    rowId: `env-${index}-${entry.name}`,
    name: entry.name,
    sensitive: entry.sensitive,
    // Sensitive rows ALWAYS start with an empty value buffer so plaintext is never echoed.
    value: entry.sensitive ? "" : (entry.value ?? ""),
    hasStoredSecret: entry.sensitive && Boolean(entry.secretRef),
    secretMode: "keep",
  }));
}

// Creates a clean default AddInstanceDraft when selecting a provider kind inside the Add Instance dialog.
export function createInitialAddDraft(
  providerKind: ProviderKind,
): AddInstanceDraft {
  return {
    providerKind,
    displayName: "",
    accentColor: PROVIDER_UI_CATALOG[providerKind].defaultAccentColor,
    commandPath: "",
    commandArgs: [],
    serverUrl: "",
    homePath: "",
  };
}

// Creates a complete editable form draft from a persisted ProviderInstanceConfig without touching stored secrets.
export function createInstanceFormDraft(
  instance: ProviderInstanceConfig,
): ProviderInstanceFormDraft {
  const { config } = instance;
  return {
    displayName: instance.displayName,
    accentColor:
      instance.accentColor ??
      PROVIDER_UI_CATALOG[instance.providerKind].defaultAccentColor,
    enabled: instance.enabled,
    binaryPath: config.providerKind === "acp" ? "" : (config.binaryPath ?? ""),
    homePath:
      config.providerKind === "claude" || config.providerKind === "codex"
        ? (config.homePath ?? "")
        : "",
    shadowHomePath:
      config.providerKind === "codex" ? (config.shadowHomePath ?? "") : "",
    authMethod:
      config.providerKind === "antigravity"
        ? config.authMethod
        : "oauth-personal",
    apiKey: createSecretFieldDraft(
      config.providerKind === "antigravity" ? config.apiKeySecretRef : null,
    ),
    gcpProject:
      config.providerKind === "antigravity" ? (config.gcpProject ?? "") : "",
    gcpLocation:
      config.providerKind === "antigravity" ? (config.gcpLocation ?? "") : "",
    serverUrl:
      config.providerKind === "opencode" ? (config.serverUrl ?? "") : "",
    serverPassword: createSecretFieldDraft(
      config.providerKind === "opencode"
        ? config.serverPasswordSecretRef
        : null,
    ),
    launchArgs: config.providerKind === "pi" ? (config.launchArgs ?? "") : "",
    commandPath:
      config.providerKind === "acp" ? (config.commandPath ?? "") : "",
    commandArgs: config.providerKind === "acp" ? [...config.commandArgs] : [],
    authMethodId:
      config.providerKind === "acp" ? (config.authMethodId ?? "") : "",
    costMultiplier: formatCostMultiplierBpsInput(instance.costMultiplierBps),
    customModels: config.customModels.map((model) => ({
      ...model,
      effortLevels: [...model.effortLevels],
    })),
    environment: createEnvVarDraftRows(instance.environment),
  };
}

// Validates a single schema field value against its declarative required and format rules.
function validateSchemaField(
  field: ProviderFieldDescriptor,
  rawValue: string,
): SchemaFieldValidationError | null {
  if (field.required && field.kind === "path") {
    if (!normalizePathInput(rawValue)) {
      return field.errorKey ?? "provider.acpCommandRequired";
    }
  }
  if (field.kind === "url" && !isValidOptionalServerUrl(rawValue)) {
    return field.errorKey ?? "provider.invalidServerUrl";
  }
  return null;
}

// Reads a string value from AddInstanceDraft for a schema-declared Add field.
function readAddDraftStringValue(
  draft: AddInstanceDraft,
  fieldId: ProviderFieldId,
): string | null {
  switch (fieldId) {
    case "commandPath":
      return draft.commandPath;
    case "homePath":
      return draft.homePath;
    case "serverUrl":
      return draft.serverUrl;
    default:
      return null;
  }
}

// Reads a string value from ProviderInstanceFormDraft for a schema-declared Edit field.
function readEditDraftStringValue(
  draft: ProviderInstanceFormDraft,
  fieldId: ProviderFieldId,
): string | null {
  switch (fieldId) {
    case "binaryPath":
      return draft.binaryPath;
    case "commandPath":
      return draft.commandPath;
    case "homePath":
      return draft.homePath;
    case "shadowHomePath":
      return draft.shadowHomePath;
    case "serverUrl":
      return draft.serverUrl;
    case "launchArgs":
      return draft.launchArgs;
    case "authMethodId":
      return draft.authMethodId;
    case "gcpProject":
      return draft.gcpProject;
    case "gcpLocation":
      return draft.gcpLocation;
    default:
      return null;
  }
}

// Validates a new provider instance dialog submission including the strict 64-instance ceiling.
export function validateAddInstanceDraft(
  draft: AddInstanceDraft,
  existingInstanceCount: number,
): AddInstanceValidationError | null {
  if (existingInstanceCount >= MAX_PROVIDER_INSTANCES) {
    return "provider.limitReachedError";
  }
  if (draft.displayName.trim().length === 0) {
    return "provider.displayNameRequired";
  }
  for (const field of getProviderAddFields(draft.providerKind)) {
    const rawValue = readAddDraftStringValue(draft, field.id);
    if (rawValue === null) continue;
    const error = validateSchemaField(field, rawValue);
    if (error) return error;
  }
  return null;
}

// Validates an in-progress Provider Instance edit draft against the same per-provider schema rules.
export function validateEditInstanceDraft(
  providerKind: ProviderKind,
  draft: ProviderInstanceFormDraft,
  options?: { acpSource?: AcpSourceKind },
): EditInstanceValidationError | null {
  const schema = PROVIDER_FIELD_SCHEMA[providerKind];
  const isRegistryAcp =
    providerKind === "acp" && options?.acpSource === "registry";
  for (const field of [schema.executableField, ...schema.fields]) {
    if (!field.showInEdit) continue;
    if (isRegistryAcp && field.id === "commandPath") continue;
    const rawValue = readEditDraftStringValue(draft, field.id);
    if (rawValue === null) continue;
    const error = validateSchemaField(field, rawValue);
    if (error) return error;
  }
  if (!parseCostMultiplierInput(draft.costMultiplier).ok) {
    return "provider.invalidCostMultiplier";
  }
  return null;
}

// Rebuilds the strongly typed ProviderConfig from a form draft while keeping opaque secret refs intact.
export function buildProviderConfigFromDraft(
  existing: ProviderInstanceConfig,
  draft: ProviderInstanceFormDraft,
): ProviderConfig {
  const customModels = normalizeCustomModels(draft.customModels);
  switch (existing.config.providerKind) {
    case "claude":
      return {
        providerKind: "claude",
        binaryPath: normalizePathInput(draft.binaryPath),
        homePath: normalizePathInput(draft.homePath),
        customModels,
      };
    case "codex":
      return {
        providerKind: "codex",
        binaryPath: normalizePathInput(draft.binaryPath),
        homePath: normalizePathInput(draft.homePath),
        shadowHomePath: normalizePathInput(draft.shadowHomePath),
        customModels,
      };
    case "antigravity":
      return {
        providerKind: "antigravity",
        binaryPath: normalizePathInput(draft.binaryPath),
        authMethod: draft.authMethod,
        apiKeySecretRef: existing.config.apiKeySecretRef,
        gcpProject: draft.gcpProject.trim() || null,
        gcpLocation: draft.gcpLocation.trim() || null,
        customModels,
      };
    case "opencode":
      return {
        providerKind: "opencode",
        binaryPath: normalizePathInput(draft.binaryPath),
        serverUrl: draft.serverUrl.trim() || null,
        serverPasswordSecretRef: existing.config.serverPasswordSecretRef,
        customModels,
      };
    case "pi":
      return {
        providerKind: "pi",
        binaryPath: normalizePathInput(draft.binaryPath),
        launchArgs: draft.launchArgs.trim() || null,
        customModels,
      };
    case "acp":
      return {
        providerKind: "acp",
        source: existing.config.source,
        agentId: existing.config.agentId,
        commandPath: normalizePathInput(draft.commandPath),
        // Preserve each literal argument line verbatim (never shell-split!).
        commandArgs: normalizeLiteralCommandArgs(draft.commandArgs),
        authMethodId: draft.authMethodId.trim() || null,
        distribution: existing.config.distribution,
        customModels,
      };
  }
}

// Builds a CreateProviderInstanceInput payload from a validated AddInstanceDraft using the provider schema.
export function compileCreateInstanceInput(
  draft: AddInstanceDraft,
): CreateProviderInstanceInput {
  const baseConfig = createDefaultProviderConfig(draft.providerKind);
  let config: ProviderConfig = baseConfig;

  switch (baseConfig.providerKind) {
    case "claude":
      config = {
        ...baseConfig,
        homePath: normalizePathInput(draft.homePath),
      };
      break;
    case "codex":
      config = {
        ...baseConfig,
        homePath: normalizePathInput(draft.homePath),
      };
      break;
    case "opencode":
      config = {
        ...baseConfig,
        serverUrl: draft.serverUrl.trim() || null,
      };
      break;
    case "acp":
      config = {
        ...baseConfig,
        source: "local",
        commandPath: normalizePathInput(draft.commandPath),
        commandArgs: normalizeLiteralCommandArgs(draft.commandArgs),
      };
      break;
    case "antigravity":
    case "pi":
      break;
  }

  return {
    providerKind: draft.providerKind,
    displayName: draft.displayName.trim(),
    accentColor: draft.accentColor,
    enabled: true,
    environment: [],
    config,
    apiKey: null,
    serverPassword: null,
  };
}
