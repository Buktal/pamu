/**
 * Declarative per-driver field schema for all 6 Provider drivers (`claude`, `codex`, `antigravity`,
 * `opencode`, `pi`, `acp`). Single source of truth for Add/Edit field visibility, i18n copy keys,
 * test IDs, input normalization, validation parity, and typed driver config compilation.
 */

import type {
  AntigravityAuthMethod,
  CreateProviderInstanceInput,
  ProviderAccentColor,
  ProviderDriverConfig,
  ProviderDriverKind,
  ProviderEnvVarEntry,
  ProviderInstanceConfig,
} from "@pamu/contracts";
import { normalizePathInput } from "@/agent/shell";
import {
  createDefaultDriverConfig,
  MAX_PROVIDER_INSTANCES,
  PROVIDER_DRIVER_CATALOG,
} from "@/features/providers/providerDrivers";
import type { TranslationKey } from "@/i18n";
import { createSecretFieldDraft, type SecretFieldDraft } from "./SecretField";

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
  customModels: string[];
  environment: EnvVarDraftRow[];
}

export interface AddInstanceDraft {
  driver: ProviderDriverKind;
  displayName: string;
  accentColor: ProviderAccentColor;
  commandPath: string;
  commandArgs: string[];
  serverUrl: string;
  homePath: string;
}

export type AddInstanceValidationError =
  | "provider.limitReachedError"
  | "provider.displayNameRequired"
  | "provider.acpCommandRequired"
  | "provider.invalidServerUrl";

export type EditInstanceValidationError =
  | "provider.acpCommandRequired"
  | "provider.invalidServerUrl";

export type DriverFieldKind =
  | "path"
  | "directory"
  | "url"
  | "secret"
  | "text"
  | "literalArgs"
  | "authMethod";

export type DriverFieldSection = "executable" | "config" | "auth";

export type DriverFieldId =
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

export type DriverStringFieldId =
  | "binaryPath"
  | "commandPath"
  | "homePath"
  | "shadowHomePath"
  | "serverUrl"
  | "launchArgs"
  | "authMethodId"
  | "gcpProject"
  | "gcpLocation";

export interface DriverFieldDescriptor {
  id: DriverFieldId;
  kind: DriverFieldKind;
  section: DriverFieldSection;
  showInAdd: boolean;
  showInEdit: boolean;
  required?: boolean;
  labelKey: TranslationKey;
  hintKey?: TranslationKey;
  placeholderKey?: TranslationKey;
  errorKey?: EditInstanceValidationError;
  addInputId?: string;
  addTestId?: string;
  editInputId?: string;
  editTestId?: string;
  maskedBadgeTestId?: string;
  replaceTestId?: string;
  clearTestId?: string;
}

export interface DriverSchemaDefinition {
  driver: ProviderDriverKind;
  executableField: DriverFieldDescriptor;
  fields: readonly DriverFieldDescriptor[];
}

const STANDARD_EXECUTABLE_FIELD: DriverFieldDescriptor = {
  id: "binaryPath",
  kind: "path",
  section: "executable",
  showInAdd: false,
  showInEdit: true,
  labelKey: "provider.pathLabel",
  editInputId: "provider-executable-path",
  editTestId: "provider-path-input",
};

const ACP_EXECUTABLE_FIELD: DriverFieldDescriptor = {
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

/** Declarative single source of truth describing all driver-specific form fields across the 6 drivers. */
export const DRIVER_FIELD_SCHEMA: Readonly<
  Record<ProviderDriverKind, DriverSchemaDefinition>
> = {
  claude: {
    driver: "claude",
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
    driver: "codex",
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
    driver: "antigravity",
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
    driver: "opencode",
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
    driver: "pi",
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
    driver: "acp",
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

// Returns the executable/command path descriptor declared for a provider driver.
export function getDriverExecutableField(
  driver: ProviderDriverKind,
): DriverFieldDescriptor {
  return DRIVER_FIELD_SCHEMA[driver].executableField;
}

// Returns the ordered schema fields rendered in the Add Provider Instance dialog for a driver.
export function getDriverAddFields(
  driver: ProviderDriverKind,
): readonly DriverFieldDescriptor[] {
  const schema = DRIVER_FIELD_SCHEMA[driver];
  return [schema.executableField, ...schema.fields].filter(
    (field) => field.showInAdd,
  );
}

// Returns the ordered config-section fields rendered by ProviderDriverFields for a driver.
export function getDriverEditConfigFields(
  driver: ProviderDriverKind,
): readonly DriverFieldDescriptor[] {
  return DRIVER_FIELD_SCHEMA[driver].fields.filter(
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

// Normalizes and deduplicates a custom models string list while preserving user order.
export function normalizeCustomModels(models: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of models) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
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

// Creates a clean default AddInstanceDraft when selecting a driver inside the Add Instance dialog.
export function createInitialAddDraft(
  driver: ProviderDriverKind,
): AddInstanceDraft {
  return {
    driver,
    displayName: "",
    accentColor: PROVIDER_DRIVER_CATALOG[driver].defaultAccentColor,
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
      PROVIDER_DRIVER_CATALOG[instance.driver].defaultAccentColor,
    enabled: instance.enabled,
    binaryPath: config.driver === "acp" ? "" : (config.binaryPath ?? ""),
    homePath:
      config.driver === "claude" || config.driver === "codex"
        ? (config.homePath ?? "")
        : "",
    shadowHomePath:
      config.driver === "codex" ? (config.shadowHomePath ?? "") : "",
    authMethod:
      config.driver === "antigravity" ? config.authMethod : "oauth-personal",
    apiKey: createSecretFieldDraft(
      config.driver === "antigravity" ? config.apiKeySecretRef : null,
    ),
    gcpProject:
      config.driver === "antigravity" ? (config.gcpProject ?? "") : "",
    gcpLocation:
      config.driver === "antigravity" ? (config.gcpLocation ?? "") : "",
    serverUrl: config.driver === "opencode" ? (config.serverUrl ?? "") : "",
    serverPassword: createSecretFieldDraft(
      config.driver === "opencode" ? config.serverPasswordSecretRef : null,
    ),
    launchArgs: config.driver === "pi" ? (config.launchArgs ?? "") : "",
    commandPath: config.driver === "acp" ? (config.commandPath ?? "") : "",
    commandArgs: config.driver === "acp" ? [...config.commandArgs] : [],
    authMethodId: config.driver === "acp" ? (config.authMethodId ?? "") : "",
    customModels: [...config.customModels],
    environment: createEnvVarDraftRows(instance.environment),
  };
}

// Validates a single schema field value against its declarative required and format rules.
function validateSchemaField(
  field: DriverFieldDescriptor,
  rawValue: string,
): EditInstanceValidationError | null {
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
  fieldId: DriverFieldId,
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
  fieldId: DriverFieldId,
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
  for (const field of getDriverAddFields(draft.driver)) {
    const rawValue = readAddDraftStringValue(draft, field.id);
    if (rawValue === null) continue;
    const error = validateSchemaField(field, rawValue);
    if (error) return error;
  }
  return null;
}

// Validates an in-progress Provider Instance edit draft against the same per-driver schema rules.
export function validateEditInstanceDraft(
  driver: ProviderDriverKind,
  draft: ProviderInstanceFormDraft,
): EditInstanceValidationError | null {
  const schema = DRIVER_FIELD_SCHEMA[driver];
  for (const field of [schema.executableField, ...schema.fields]) {
    if (!field.showInEdit) continue;
    const rawValue = readEditDraftStringValue(draft, field.id);
    if (rawValue === null) continue;
    const error = validateSchemaField(field, rawValue);
    if (error) return error;
  }
  return null;
}

// Rebuilds the strongly typed ProviderDriverConfig from a form draft while keeping opaque secret refs intact.
export function buildDriverConfigFromDraft(
  existing: ProviderInstanceConfig,
  draft: ProviderInstanceFormDraft,
): ProviderDriverConfig {
  const customModels = normalizeCustomModels(draft.customModels);
  switch (existing.config.driver) {
    case "claude":
      return {
        driver: "claude",
        binaryPath: normalizePathInput(draft.binaryPath),
        homePath: normalizePathInput(draft.homePath),
        customModels,
      };
    case "codex":
      return {
        driver: "codex",
        binaryPath: normalizePathInput(draft.binaryPath),
        homePath: normalizePathInput(draft.homePath),
        shadowHomePath: normalizePathInput(draft.shadowHomePath),
        customModels,
      };
    case "antigravity":
      return {
        driver: "antigravity",
        binaryPath: normalizePathInput(draft.binaryPath),
        authMethod: draft.authMethod,
        apiKeySecretRef: existing.config.apiKeySecretRef,
        gcpProject: draft.gcpProject.trim() || null,
        gcpLocation: draft.gcpLocation.trim() || null,
        customModels,
      };
    case "opencode":
      return {
        driver: "opencode",
        binaryPath: normalizePathInput(draft.binaryPath),
        serverUrl: draft.serverUrl.trim() || null,
        serverPasswordSecretRef: existing.config.serverPasswordSecretRef,
        customModels,
      };
    case "pi":
      return {
        driver: "pi",
        binaryPath: normalizePathInput(draft.binaryPath),
        launchArgs: draft.launchArgs.trim() || null,
        customModels,
      };
    case "acp":
      return {
        driver: "acp",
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

// Builds a CreateProviderInstanceInput payload from a validated AddInstanceDraft using the driver schema.
export function compileCreateInstanceInput(
  draft: AddInstanceDraft,
): CreateProviderInstanceInput {
  const baseConfig = createDefaultDriverConfig(draft.driver);
  let config: ProviderDriverConfig = baseConfig;

  switch (baseConfig.driver) {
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
    driver: draft.driver,
    displayName: draft.displayName.trim(),
    accentColor: draft.accentColor,
    enabled: true,
    environment: [],
    config,
    apiKey: null,
    serverPassword: null,
  };
}
