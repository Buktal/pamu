/**
 * First-class API Key, Base URL, and curated endpoint preset definitions mapped cleanly
 * onto encrypted per-instance `EnvVarDraftRow` entries for Claude, Codex, OpenCode, and Pi.
 * Env var pairings and loopback detection mirror `core/adapters/support/src/auth/endpoint.rs`
 * and `core/platform/src/http.rs` (`is_loopback_url`).
 */

import type { ProviderKind } from "@pamu/contracts";
import type { SecretFieldDraft } from "@/components/secret-field";
import type { EnvVarDraftRow } from "./providerFieldSchema";

type ClaudeModelMappingEnvKey =
  | "ANTHROPIC_MODEL"
  | "ANTHROPIC_DEFAULT_HAIKU_MODEL"
  | "ANTHROPIC_DEFAULT_SONNET_MODEL"
  | "ANTHROPIC_DEFAULT_OPUS_MODEL"
  | "CLAUDE_CODE_SUBAGENT_MODEL";

interface ClaudeModelMappingFieldSpec {
  readonly id: "main" | "haiku" | "sonnet" | "opus" | "subagent";
  readonly envName: ClaudeModelMappingEnvKey;
  readonly labelKey:
    | "provider.modelMappingMainLabel"
    | "provider.modelMappingHaikuLabel"
    | "provider.modelMappingSonnetLabel"
    | "provider.modelMappingOpusLabel"
    | "provider.modelMappingSubagentLabel";
}

type ClaudeModelMapping = Readonly<
  Partial<Record<ClaudeModelMappingEnvKey, string>>
>;

export const CLAUDE_MODEL_MAPPING_FIELDS: readonly ClaudeModelMappingFieldSpec[] =
  [
    {
      id: "main",
      envName: "ANTHROPIC_MODEL",
      labelKey: "provider.modelMappingMainLabel",
    },
    {
      id: "haiku",
      envName: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      labelKey: "provider.modelMappingHaikuLabel",
    },
    {
      id: "sonnet",
      envName: "ANTHROPIC_DEFAULT_SONNET_MODEL",
      labelKey: "provider.modelMappingSonnetLabel",
    },
    {
      id: "opus",
      envName: "ANTHROPIC_DEFAULT_OPUS_MODEL",
      labelKey: "provider.modelMappingOpusLabel",
    },
    {
      id: "subagent",
      envName: "CLAUDE_CODE_SUBAGENT_MODEL",
      labelKey: "provider.modelMappingSubagentLabel",
    },
  ] as const;

export const CLAUDE_MODEL_MAPPING_ENV_KEYS: ReadonlySet<string> = new Set(
  CLAUDE_MODEL_MAPPING_FIELDS.map((field) => field.envName),
);

export interface ProviderApiEndpointPreset {
  id: string;
  label: string;
  apiKeyEnvName: string;
  baseUrlEnvName: string;
  baseUrl: string;
  modelMapping?: ClaudeModelMapping;
}

export interface ProviderApiCredentialBinding {
  defaultApiKeyEnvName: string;
  defaultBaseUrlEnvName: string;
  baseUrlPlaceholder: string;
  presets: readonly ProviderApiEndpointPreset[];
}

export const PROVIDER_API_CREDENTIAL_BINDINGS: Readonly<
  Partial<Record<ProviderKind, ProviderApiCredentialBinding>>
> = {
  claude: {
    defaultApiKeyEnvName: "ANTHROPIC_API_KEY",
    defaultBaseUrlEnvName: "ANTHROPIC_BASE_URL",
    baseUrlPlaceholder: "https://api.anthropic.com",
    presets: [
      {
        id: "anthropic-official",
        label: "Anthropic Official",
        apiKeyEnvName: "ANTHROPIC_API_KEY",
        baseUrlEnvName: "ANTHROPIC_BASE_URL",
        baseUrl: "",
      },
      {
        id: "claude-openrouter",
        label: "OpenRouter",
        apiKeyEnvName: "ANTHROPIC_API_KEY",
        baseUrlEnvName: "ANTHROPIC_BASE_URL",
        baseUrl: "https://openrouter.ai/api",
      },
      {
        id: "claude-deepseek",
        label: "DeepSeek",
        apiKeyEnvName: "ANTHROPIC_API_KEY",
        baseUrlEnvName: "ANTHROPIC_BASE_URL",
        baseUrl: "https://api.deepseek.com/anthropic",
        modelMapping: {
          ANTHROPIC_MODEL: "deepseek-chat",
          ANTHROPIC_DEFAULT_HAIKU_MODEL: "deepseek-chat",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "deepseek-chat",
          ANTHROPIC_DEFAULT_OPUS_MODEL: "deepseek-reasoner",
          CLAUDE_CODE_SUBAGENT_MODEL: "deepseek-chat",
        },
      },
      {
        id: "claude-zhipu",
        label: "Zhipu GLM",
        apiKeyEnvName: "ANTHROPIC_API_KEY",
        baseUrlEnvName: "ANTHROPIC_BASE_URL",
        baseUrl: "https://open.bigmodel.cn/api/anthropic",
        modelMapping: {
          ANTHROPIC_MODEL: "glm-4.7",
          ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-4.5-air",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "glm-4.7",
          ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-4.7",
          CLAUDE_CODE_SUBAGENT_MODEL: "glm-4.5-air",
        },
      },
      {
        id: "claude-moonshot",
        label: "Moonshot Kimi",
        apiKeyEnvName: "ANTHROPIC_API_KEY",
        baseUrlEnvName: "ANTHROPIC_BASE_URL",
        baseUrl: "https://api.moonshot.cn/anthropic",
        modelMapping: {
          ANTHROPIC_MODEL: "kimi-k2.5",
          ANTHROPIC_DEFAULT_HAIKU_MODEL: "kimi-k2.5",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "kimi-k2.5",
          ANTHROPIC_DEFAULT_OPUS_MODEL: "kimi-k2.5",
          CLAUDE_CODE_SUBAGENT_MODEL: "kimi-k2.5",
        },
      },
    ],
  },
  codex: {
    defaultApiKeyEnvName: "OPENAI_API_KEY",
    defaultBaseUrlEnvName: "OPENAI_BASE_URL",
    baseUrlPlaceholder: "https://api.openai.com/v1",
    presets: [
      {
        id: "openai-official",
        label: "OpenAI Official",
        apiKeyEnvName: "OPENAI_API_KEY",
        baseUrlEnvName: "OPENAI_BASE_URL",
        baseUrl: "",
      },
      {
        id: "codex-openrouter",
        label: "OpenRouter",
        apiKeyEnvName: "OPENAI_API_KEY",
        baseUrlEnvName: "OPENAI_BASE_URL",
        baseUrl: "https://openrouter.ai/api/v1",
      },
      {
        id: "codex-deepseek",
        label: "DeepSeek",
        apiKeyEnvName: "OPENAI_API_KEY",
        baseUrlEnvName: "OPENAI_BASE_URL",
        baseUrl: "https://api.deepseek.com/v1",
      },
      {
        id: "codex-ollama",
        label: "Ollama (Local)",
        apiKeyEnvName: "OPENAI_API_KEY",
        baseUrlEnvName: "OPENAI_BASE_URL",
        baseUrl: "http://127.0.0.1:11434/v1",
      },
    ],
  },
  opencode: {
    defaultApiKeyEnvName: "OPENAI_API_KEY",
    defaultBaseUrlEnvName: "OPENAI_BASE_URL",
    baseUrlPlaceholder: "https://api.openai.com/v1",
    presets: [
      {
        id: "opencode-openrouter",
        label: "OpenRouter",
        apiKeyEnvName: "OPENROUTER_API_KEY",
        baseUrlEnvName: "OPENROUTER_BASE_URL",
        baseUrl: "https://openrouter.ai/api/v1",
      },
      {
        id: "opencode-anthropic",
        label: "Anthropic",
        apiKeyEnvName: "ANTHROPIC_API_KEY",
        baseUrlEnvName: "ANTHROPIC_BASE_URL",
        baseUrl: "https://api.anthropic.com",
      },
      {
        id: "opencode-openai",
        label: "OpenAI",
        apiKeyEnvName: "OPENAI_API_KEY",
        baseUrlEnvName: "OPENAI_BASE_URL",
        baseUrl: "https://api.openai.com/v1",
      },
      {
        id: "opencode-deepseek",
        label: "DeepSeek",
        apiKeyEnvName: "DEEPSEEK_API_KEY",
        baseUrlEnvName: "DEEPSEEK_BASE_URL",
        baseUrl: "https://api.deepseek.com/v1",
      },
      {
        id: "opencode-ollama",
        label: "Ollama (Local)",
        apiKeyEnvName: "OPENAI_API_KEY",
        baseUrlEnvName: "OPENAI_BASE_URL",
        baseUrl: "http://127.0.0.1:11434/v1",
      },
    ],
  },
  pi: {
    defaultApiKeyEnvName: "ANTHROPIC_API_KEY",
    defaultBaseUrlEnvName: "ANTHROPIC_BASE_URL",
    baseUrlPlaceholder: "https://api.anthropic.com",
    presets: [
      {
        id: "pi-anthropic",
        label: "Anthropic",
        apiKeyEnvName: "ANTHROPIC_API_KEY",
        baseUrlEnvName: "ANTHROPIC_BASE_URL",
        baseUrl: "",
      },
      {
        id: "pi-openai",
        label: "OpenAI",
        apiKeyEnvName: "OPENAI_API_KEY",
        baseUrlEnvName: "OPENAI_BASE_URL",
        baseUrl: "https://api.openai.com/v1",
      },
      {
        id: "pi-openrouter",
        label: "OpenRouter",
        apiKeyEnvName: "OPENROUTER_API_KEY",
        baseUrlEnvName: "OPENROUTER_BASE_URL",
        baseUrl: "https://openrouter.ai/api/v1",
      },
      {
        id: "pi-deepseek",
        label: "DeepSeek",
        apiKeyEnvName: "OPENAI_API_KEY",
        baseUrlEnvName: "OPENAI_BASE_URL",
        baseUrl: "https://api.deepseek.com/v1",
      },
    ],
  },
};

// Returns API key and Base URL environment variable names used to detect API Key connection mode.
function getApiCredentialEndpointEnvKeys(
  providerKind: ProviderKind,
): ReadonlySet<string> {
  const binding = PROVIDER_API_CREDENTIAL_BINDINGS[providerKind];
  if (!binding) return new Set();
  const keys = new Set<string>([
    binding.defaultApiKeyEnvName,
    binding.defaultBaseUrlEnvName,
  ]);
  for (const preset of binding.presets) {
    keys.add(preset.apiKeyEnvName);
    keys.add(preset.baseUrlEnvName);
  }
  return keys;
}

// Returns all environment variable names managed by the dedicated API credentials panel for a provider.
export function getManagedApiCredentialEnvKeys(
  providerKind: ProviderKind,
): ReadonlySet<string> {
  const keys = new Set(getApiCredentialEndpointEnvKeys(providerKind));
  if (providerKind === "claude") {
    for (const envName of CLAUDE_MODEL_MAPPING_ENV_KEYS) {
      keys.add(envName);
    }
  }
  return keys;
}

// Reads a non-sensitive environment variable's current string value from form rows.
export function readPlainEnvVar(
  rows: readonly EnvVarDraftRow[],
  envName: string,
): string {
  const target = envName.trim().toUpperCase();
  const row = rows.find((item) => item.name.trim().toUpperCase() === target);
  return row && !row.sensitive ? row.value : "";
}

// Projects a sensitive environment variable row onto a `SecretFieldDraft` without echoing stored plaintext.
export function readSecretEnvVarDraft(
  rows: readonly EnvVarDraftRow[],
  envName: string,
): SecretFieldDraft {
  const row = rows.find((item) => item.name.trim() === envName);
  if (!row) {
    return {
      hasStoredSecret: false,
      mode: "keep",
      inputValue: "",
    };
  }
  return {
    hasStoredSecret: row.hasStoredSecret,
    mode: row.secretMode,
    inputValue: row.value,
  };
}

// Upserts or removes a plain environment variable row (such as a Base URL or model mapping override).
export function upsertPlainEnvVar(
  rows: readonly EnvVarDraftRow[],
  envName: string,
  rawValue: string,
): EnvVarDraftRow[] {
  const target = envName.trim().toUpperCase();
  const trimmed = rawValue.trim();
  const idx = rows.findIndex(
    (item) => item.name.trim().toUpperCase() === target,
  );
  if (!trimmed) {
    return idx >= 0
      ? rows.filter((item) => item.name.trim().toUpperCase() !== target)
      : [...rows];
  }
  const updated: EnvVarDraftRow = {
    rowId: idx >= 0 ? (rows[idx]?.rowId ?? `env-${envName}`) : `env-${envName}`,
    name: envName,
    sensitive: false,
    value: rawValue,
    hasStoredSecret: false,
    secretMode: "keep",
  };
  if (idx >= 0) {
    const out: EnvVarDraftRow[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row) continue;
      if (i === idx) {
        out.push(updated);
      } else if (row.name.trim().toUpperCase() !== target) {
        out.push(row);
      }
    }
    return out;
  }
  return [...rows, updated];
}

// Removes all Claude tiered model mapping environment variable rows cleanly without empty leftovers.
export function clearClaudeModelMappingEnvVars(
  rows: readonly EnvVarDraftRow[],
): EnvVarDraftRow[] {
  return rows.filter(
    (row) => !CLAUDE_MODEL_MAPPING_ENV_KEYS.has(row.name.trim().toUpperCase()),
  );
}

// Upserts a vault-backed sensitive environment variable row (such as an API Key) from `SecretFieldDraft`.
export function upsertSecretEnvVar(
  rows: readonly EnvVarDraftRow[],
  envName: string,
  secret: SecretFieldDraft,
): EnvVarDraftRow[] {
  const idx = rows.findIndex((item) => item.name.trim() === envName);
  const existing = idx >= 0 ? rows[idx] : undefined;

  if (!existing && secret.mode === "keep" && !secret.hasStoredSecret) {
    return [...rows];
  }
  if (
    secret.mode === "clear" &&
    !secret.hasStoredSecret &&
    existing &&
    !existing.hasStoredSecret
  ) {
    return rows.filter((_, i) => i !== idx);
  }

  const nextRow: EnvVarDraftRow = {
    rowId: existing?.rowId ?? `env-secret-${envName}`,
    name: envName,
    sensitive: true,
    value: secret.inputValue,
    hasStoredSecret: secret.hasStoredSecret,
    secretMode: secret.mode,
  };
  if (idx >= 0) {
    return rows.map((row, i) => (i === idx ? nextRow : row));
  }
  return [...rows, nextRow];
}

// Infers the active endpoint preset for a provider from persisted/draft environment rows.
export function inferProviderPresetFromEnv(
  providerKind: ProviderKind,
  rows: readonly EnvVarDraftRow[],
): ProviderApiEndpointPreset | null {
  const binding = PROVIDER_API_CREDENTIAL_BINDINGS[providerKind];
  if (!binding) return null;

  // Prefer an exact non-empty Base URL match whose own API key is populated so custom URLs
  // that happen to match a preset URL do not re-bind to an empty sibling key on remount.
  const urlMatchedPresets = binding.presets.filter(
    (preset) =>
      preset.baseUrl.length > 0 &&
      readPlainEnvVar(rows, preset.baseUrlEnvName).trim() === preset.baseUrl,
  );
  for (const preset of urlMatchedPresets) {
    if (
      hasPopulatedSecretDraft(readSecretEnvVarDraft(rows, preset.apiKeyEnvName))
    ) {
      return preset;
    }
  }
  if (urlMatchedPresets.length > 0) {
    const hasAnyPopulatedManagedKey =
      hasPopulatedSecretDraft(
        readSecretEnvVarDraft(rows, binding.defaultApiKeyEnvName),
      ) ||
      binding.presets.some((preset) =>
        hasPopulatedSecretDraft(
          readSecretEnvVarDraft(rows, preset.apiKeyEnvName),
        ),
      );
    return hasAnyPopulatedManagedKey ? null : urlMatchedPresets[0];
  }

  // When any preset Base URL env var or the default Base URL holds a custom URL matching no preset,
  // do not fall back to an orphaned secret.
  const hasAnyCustomBaseUrl =
    readPlainEnvVar(rows, binding.defaultBaseUrlEnvName).trim().length > 0 ||
    binding.presets.some(
      (preset) =>
        readPlainEnvVar(rows, preset.baseUrlEnvName).trim().length > 0,
    );
  if (hasAnyCustomBaseUrl) {
    return null;
  }

  // Next, match a preset whose non-default API key env var is populated or stored in the secret vault.
  for (const preset of binding.presets) {
    if (preset.apiKeyEnvName === binding.defaultApiKeyEnvName) continue;
    const secret = readSecretEnvVarDraft(rows, preset.apiKeyEnvName);
    if (
      (secret.hasStoredSecret && secret.mode !== "clear") ||
      (secret.mode === "set" && secret.inputValue.trim().length > 0)
    ) {
      return preset;
    }
  }

  // Finally, if no non-empty Base URL is configured on any preset env var, match the default official preset.
  return (
    binding.presets.find(
      (preset) =>
        preset.baseUrl === "" &&
        preset.apiKeyEnvName === binding.defaultApiKeyEnvName,
    ) ?? null
  );
}

// Returns whether a secret draft row holds a stored secret or non-empty unsaved replacement.
function hasPopulatedSecretDraft(secret: SecretFieldDraft): boolean {
  return (
    (secret.hasStoredSecret && secret.mode !== "clear") ||
    (secret.mode === "set" && secret.inputValue.trim().length > 0)
  );
}

export interface PinnedPresetEnv {
  apiKeyEnvName: string;
  baseUrlEnvName: string;
}

export interface ApiCredentialEnvOptions {
  customSelected?: boolean;
  pinnedPresetEnv?: PinnedPresetEnv | null;
}

// Resolves active API key and Base URL env var names while preserving preset keys during custom URL edits.
export function resolveActiveApiCredentialEnvNames(
  providerKind: ProviderKind,
  rows: readonly EnvVarDraftRow[],
  options?: ApiCredentialEnvOptions,
): {
  inferredPreset: ProviderApiEndpointPreset | null;
  activeApiKeyEnv: string;
  activeBaseUrlEnv: string;
} {
  const binding = PROVIDER_API_CREDENTIAL_BINDINGS[providerKind];
  if (!binding) {
    return {
      inferredPreset: null,
      activeApiKeyEnv: "",
      activeBaseUrlEnv: "",
    };
  }
  if (options?.customSelected) {
    return {
      inferredPreset: null,
      activeApiKeyEnv: binding.defaultApiKeyEnvName,
      activeBaseUrlEnv: binding.defaultBaseUrlEnvName,
    };
  }
  const inferredPreset = inferProviderPresetFromEnv(providerKind, rows);
  if (inferredPreset) {
    return {
      inferredPreset,
      activeApiKeyEnv: inferredPreset.apiKeyEnvName,
      activeBaseUrlEnv: inferredPreset.baseUrlEnvName,
    };
  }
  if (options?.pinnedPresetEnv) {
    return {
      inferredPreset: null,
      activeApiKeyEnv: options.pinnedPresetEnv.apiKeyEnvName,
      activeBaseUrlEnv: options.pinnedPresetEnv.baseUrlEnvName,
    };
  }
  const siblingBaseUrlPreset = binding.presets.find(
    (preset) =>
      preset.baseUrlEnvName !== binding.defaultBaseUrlEnvName &&
      readPlainEnvVar(rows, preset.baseUrlEnvName).trim().length > 0,
  );
  if (siblingBaseUrlPreset) {
    return {
      inferredPreset: null,
      activeApiKeyEnv: siblingBaseUrlPreset.apiKeyEnvName,
      activeBaseUrlEnv: siblingBaseUrlPreset.baseUrlEnvName,
    };
  }
  const hasCustomDefaultUrl =
    readPlainEnvVar(rows, binding.defaultBaseUrlEnvName).trim().length > 0;
  const hasDefaultKey = hasPopulatedSecretDraft(
    readSecretEnvVarDraft(rows, binding.defaultApiKeyEnvName),
  );
  if (hasCustomDefaultUrl && !hasDefaultKey) {
    const presetWithKey = binding.presets.find(
      (preset) =>
        preset.baseUrlEnvName === binding.defaultBaseUrlEnvName &&
        preset.apiKeyEnvName !== binding.defaultApiKeyEnvName &&
        hasPopulatedSecretDraft(
          readSecretEnvVarDraft(rows, preset.apiKeyEnvName),
        ),
    );
    if (presetWithKey) {
      return {
        inferredPreset: null,
        activeApiKeyEnv: presetWithKey.apiKeyEnvName,
        activeBaseUrlEnv: binding.defaultBaseUrlEnvName,
      };
    }
  }
  return {
    inferredPreset: null,
    activeApiKeyEnv: binding.defaultApiKeyEnvName,
    activeBaseUrlEnv: binding.defaultBaseUrlEnvName,
  };
}

// Clears non-default preset Base URL env vars so switching to Custom persists cleanly across reloads.
export function clearNonDefaultPresetBaseUrls(
  providerKind: ProviderKind,
  rows: readonly EnvVarDraftRow[],
): EnvVarDraftRow[] {
  const binding = PROVIDER_API_CREDENTIAL_BINDINGS[providerKind];
  if (!binding) return [...rows];
  const nonDefaultBaseUrls = new Set<string>();
  for (const preset of binding.presets) {
    if (preset.baseUrlEnvName !== binding.defaultBaseUrlEnvName) {
      nonDefaultBaseUrls.add(preset.baseUrlEnvName);
    }
  }
  if (nonDefaultBaseUrls.size === 0) return [...rows];
  return rows.filter((row) => !nonDefaultBaseUrls.has(row.name.trim()));
}

// Applies a curated provider endpoint preset by setting its Base URL, clearing conflicting sibling
// Base URL vars, and syncing Claude tiered model mapping prefills (or clearing stale mappings).
export function applyProviderPresetToEnv(
  rows: readonly EnvVarDraftRow[],
  preset: ProviderApiEndpointPreset,
): EnvVarDraftRow[] {
  let nextRows = [...rows];
  const ownerEntry = (
    Object.entries(PROVIDER_API_CREDENTIAL_BINDINGS) as Array<
      [ProviderKind, ProviderApiCredentialBinding | undefined]
    >
  ).find(([, binding]) =>
    binding?.presets.some((item) => item.id === preset.id),
  );
  const ownerKind = ownerEntry?.[0];
  const ownerBinding = ownerEntry?.[1];
  if (ownerBinding) {
    const siblingBaseUrlVars = new Set<string>();
    for (const candidate of ownerBinding.presets) {
      if (candidate.baseUrlEnvName !== preset.baseUrlEnvName) {
        siblingBaseUrlVars.add(candidate.baseUrlEnvName.toUpperCase());
      }
    }
    if (siblingBaseUrlVars.size > 0) {
      nextRows = nextRows.filter(
        (row) => !siblingBaseUrlVars.has(row.name.trim().toUpperCase()),
      );
    }
  }
  nextRows = upsertPlainEnvVar(nextRows, preset.baseUrlEnvName, preset.baseUrl);
  if (ownerKind === "claude") {
    for (const field of CLAUDE_MODEL_MAPPING_FIELDS) {
      nextRows = upsertPlainEnvVar(
        nextRows,
        field.envName,
        preset.modelMapping?.[field.envName] ?? "",
      );
    }
  }
  return nextRows;
}

// Returns whether any managed API key or Base URL env var currently holds a value or stored secret.
export function hasAnyManagedApiCredential(
  providerKind: ProviderKind,
  rows: readonly EnvVarDraftRow[],
): boolean {
  const keys = getApiCredentialEndpointEnvKeys(providerKind);
  if (keys.size === 0) return false;
  for (const row of rows) {
    if (!keys.has(row.name.trim().toUpperCase())) continue;
    if (row.sensitive) {
      const hasStored = row.hasStoredSecret && row.secretMode !== "clear";
      const hasDraft = row.secretMode === "set" && row.value.trim().length > 0;
      if (hasStored || hasDraft) return true;
    } else if (row.value.trim().length > 0) {
      return true;
    }
  }
  return false;
}

// Lists sibling preset API key env vars that still hold stored or drafted values when another target key is active.
export function findOrphanedApiKeyEnvNames(
  providerKind: ProviderKind,
  rows: readonly EnvVarDraftRow[],
  activeApiKeyEnvName: string,
): string[] {
  const binding = PROVIDER_API_CREDENTIAL_BINDINGS[providerKind];
  if (!binding) return [];
  const candidateKeys = new Set<string>([binding.defaultApiKeyEnvName]);
  for (const preset of binding.presets) {
    candidateKeys.add(preset.apiKeyEnvName);
  }
  candidateKeys.delete(activeApiKeyEnvName);

  const orphaned: string[] = [];
  for (const row of rows) {
    const name = row.name.trim();
    if (!candidateKeys.has(name)) continue;
    if (!row.sensitive) continue;
    const hasStored = row.hasStoredSecret && row.secretMode !== "clear";
    const hasDraft = row.secretMode === "set" && row.value.trim().length > 0;
    if (hasStored || hasDraft) orphaned.push(name);
  }
  return orphaned;
}

// Marks stored sensitive env vars for clearing and removes unsaved-only rows for the given env names.
export function clearEnvVarSecrets(
  rows: readonly EnvVarDraftRow[],
  envNames: readonly string[],
): EnvVarDraftRow[] {
  const targets = new Set(envNames.map((name) => name.trim().toUpperCase()));
  if (targets.size === 0) return [...rows];
  const next: EnvVarDraftRow[] = [];
  for (const row of rows) {
    if (!targets.has(row.name.trim().toUpperCase())) {
      next.push(row);
      continue;
    }
    if (row.sensitive && row.hasStoredSecret) {
      next.push({ ...row, value: "", secretMode: "clear" });
    }
  }
  return next;
}

// Clears managed API key and Base URL env rows, marking vault-backed secrets for removal on save.
export function clearManagedApiCredentials(
  providerKind: ProviderKind,
  rows: readonly EnvVarDraftRow[],
): EnvVarDraftRow[] {
  return clearEnvVarSecrets(rows, [
    ...getManagedApiCredentialEnvKeys(providerKind),
  ]);
}

export type ApiCredentialsValidationError =
  "missing_api_key" | "invalid_base_url";

const IPV4_LOOPBACK_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

// Validates an http/https API Base URL with no credentials, query string, fragment, or whitespace.
export function isValidApiBaseUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (!parsed.hostname) return false;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Returns whether a validated API Base URL targets a local loopback Ollama endpoint (`:11434`).
export function isLoopbackOllamaBaseUrl(raw: string): boolean {
  if (!isValidApiBaseUrl(raw)) return false;
  const parsed = new URL(raw.trim());
  if (parsed.port !== "11434") return false;
  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  return host === "localhost" || host === "::1" || IPV4_LOOPBACK_RE.test(host);
}

// Validates the active API key and optional Base URL draft rows before saving or testing connection.
export function validateApiCredentialsDraft(
  providerKind: ProviderKind,
  rows: readonly EnvVarDraftRow[],
  options?: ApiCredentialEnvOptions,
): ApiCredentialsValidationError | null {
  const binding = PROVIDER_API_CREDENTIAL_BINDINGS[providerKind];
  if (!binding) return null;

  const { activeApiKeyEnv, activeBaseUrlEnv } =
    resolveActiveApiCredentialEnvNames(providerKind, rows, options);

  const baseUrl = readPlainEnvVar(rows, activeBaseUrlEnv).trim();
  if (baseUrl.length > 0 && !isValidApiBaseUrl(baseUrl)) {
    return "invalid_base_url";
  }

  const secretDraft = readSecretEnvVarDraft(rows, activeApiKeyEnv);
  const hasApiKey =
    (secretDraft.mode === "keep" && secretDraft.hasStoredSecret) ||
    (secretDraft.mode === "set" && secretDraft.inputValue.trim().length > 0);
  if (!hasApiKey && !isLoopbackOllamaBaseUrl(baseUrl)) {
    return "missing_api_key";
  }

  return null;
}

// Formats an API credential validation error code into localized action-neutral copy.
export function formatApiCredentialErrorMessage(
  error: ApiCredentialsValidationError | null,
  t: (
    key:
      | "provider.apiValidationMissingKey"
      | "provider.apiValidationInvalidBaseUrl",
  ) => string,
): string | null {
  if (error === "missing_api_key") return t("provider.apiValidationMissingKey");
  if (error === "invalid_base_url") {
    return t("provider.apiValidationInvalidBaseUrl");
  }
  return null;
}
