/**
 * First-class API Key, Base URL, and curated endpoint preset definitions mapped cleanly
 * onto encrypted per-instance `EnvVarDraftRow` entries for Claude, Codex, OpenCode, and Pi.
 */

import type { ProviderKind } from "@pamu/contracts";
import type { SecretFieldDraft } from "@/components/secret-field";
import type { EnvVarDraftRow } from "./providerFieldSchema";

export interface ProviderApiEndpointPreset {
  id: string;
  label: string;
  apiKeyEnvName: string;
  baseUrlEnvName: string;
  baseUrl: string;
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
      },
      {
        id: "claude-zhipu",
        label: "Zhipu GLM",
        apiKeyEnvName: "ANTHROPIC_API_KEY",
        baseUrlEnvName: "ANTHROPIC_BASE_URL",
        baseUrl: "https://open.bigmodel.cn/api/anthropic",
      },
      {
        id: "claude-moonshot",
        label: "Moonshot Kimi",
        apiKeyEnvName: "ANTHROPIC_API_KEY",
        baseUrlEnvName: "ANTHROPIC_BASE_URL",
        baseUrl: "https://api.moonshot.cn/anthropic",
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
        baseUrlEnvName: "OPENAI_BASE_URL",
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
        baseUrlEnvName: "OPENAI_BASE_URL",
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
        baseUrlEnvName: "OPENAI_BASE_URL",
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

// Returns all environment variable names managed by the dedicated API credentials panel for a provider.
export function getManagedApiCredentialEnvKeys(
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

// Reads a non-sensitive environment variable's current string value from form rows.
export function readPlainEnvVar(
  rows: readonly EnvVarDraftRow[],
  envName: string,
): string {
  const row = rows.find((item) => item.name.trim() === envName);
  return row ? row.value : "";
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

// Upserts or removes a plain environment variable row (such as a Base URL override).
export function upsertPlainEnvVar(
  rows: readonly EnvVarDraftRow[],
  envName: string,
  rawValue: string,
): EnvVarDraftRow[] {
  const trimmed = rawValue.trim();
  const idx = rows.findIndex((item) => item.name.trim() === envName);
  if (!trimmed) {
    return idx >= 0 ? rows.filter((_, i) => i !== idx) : [...rows];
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
    return rows.map((row, i) => (i === idx ? updated : row));
  }
  return [...rows, updated];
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

  // Prefer an exact non-empty Base URL match first so multi-endpoint providers (OpenCode/Pi) restore accurately.
  for (const preset of binding.presets) {
    if (preset.baseUrl.length === 0) continue;
    const currentUrl = readPlainEnvVar(rows, preset.baseUrlEnvName).trim();
    if (currentUrl === preset.baseUrl) {
      return preset;
    }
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
  const hasAnyBaseUrl = binding.presets.some(
    (preset) => readPlainEnvVar(rows, preset.baseUrlEnvName).trim().length > 0,
  );
  if (!hasAnyBaseUrl) {
    return (
      binding.presets.find(
        (preset) =>
          preset.baseUrl === "" &&
          preset.apiKeyEnvName === binding.defaultApiKeyEnvName,
      ) ?? null
    );
  }

  return null;
}

// Applies a curated provider endpoint preset by setting its Base URL env var and clearing conflicting sibling Base URL vars.
export function applyProviderPresetToEnv(
  rows: readonly EnvVarDraftRow[],
  preset: ProviderApiEndpointPreset,
): EnvVarDraftRow[] {
  let nextRows = [...rows];
  const ownerBinding = Object.values(PROVIDER_API_CREDENTIAL_BINDINGS).find(
    (binding) => binding?.presets.some((item) => item.id === preset.id),
  );
  if (ownerBinding) {
    const siblingBaseUrlVars = new Set<string>();
    for (const candidate of ownerBinding.presets) {
      if (candidate.baseUrlEnvName !== preset.baseUrlEnvName) {
        siblingBaseUrlVars.add(candidate.baseUrlEnvName);
      }
    }
    if (siblingBaseUrlVars.size > 0) {
      nextRows = nextRows.filter(
        (row) => !siblingBaseUrlVars.has(row.name.trim()),
      );
    }
  }
  return upsertPlainEnvVar(nextRows, preset.baseUrlEnvName, preset.baseUrl);
}

// Returns whether any managed API key or Base URL env var currently holds a value or stored secret.
export function hasAnyManagedApiCredential(
  providerKind: ProviderKind,
  rows: readonly EnvVarDraftRow[],
): boolean {
  const keys = getManagedApiCredentialEnvKeys(providerKind);
  if (keys.size === 0) return false;
  for (const row of rows) {
    if (!keys.has(row.name.trim())) continue;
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
  const targets = new Set(envNames);
  if (targets.size === 0) return [...rows];
  const next: EnvVarDraftRow[] = [];
  for (const row of rows) {
    if (!targets.has(row.name.trim())) {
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

// Validates the active API key and optional Base URL draft rows before saving or testing connection.
export function validateApiCredentialsDraft(
  providerKind: ProviderKind,
  rows: readonly EnvVarDraftRow[],
): ApiCredentialsValidationError | null {
  const binding = PROVIDER_API_CREDENTIAL_BINDINGS[providerKind];
  if (!binding) return null;

  const inferredPreset = inferProviderPresetFromEnv(providerKind, rows);
  const activeApiKeyEnv =
    inferredPreset?.apiKeyEnvName ?? binding.defaultApiKeyEnvName;
  const activeBaseUrlEnv =
    inferredPreset?.baseUrlEnvName ?? binding.defaultBaseUrlEnvName;

  const secretDraft = readSecretEnvVarDraft(rows, activeApiKeyEnv);
  const hasApiKey =
    (secretDraft.mode === "keep" && secretDraft.hasStoredSecret) ||
    (secretDraft.mode === "set" && secretDraft.inputValue.trim().length > 0);
  if (!hasApiKey) {
    return "missing_api_key";
  }

  const baseUrl = readPlainEnvVar(rows, activeBaseUrlEnv).trim();
  if (baseUrl.length > 0 && !isValidApiBaseUrl(baseUrl)) {
    return "invalid_base_url";
  }

  return null;
}
