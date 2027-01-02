/**
 * Pure dry-run connection test payload builder and TTFB latency tier classifier
 * for the Provider API Key credentials panel. Reads unsaved form drafts and opaque
 * `sec_*` handles without persisting or echoing secrets.
 */

import {
  type DryRunApiCredential,
  PROVIDER_CONNECTION_SLOW_LATENCY_MS,
  type ProviderConnectionAuthMode,
  type ProviderInstanceConfig,
  type TestProviderConnectionInput,
} from "@pamu/contracts";
import type { EnvVarDraftRow } from "./providerFieldSchema";
import {
  type ApiCredentialEnvOptions,
  type ApiCredentialsValidationError,
  isLoopbackOllamaBaseUrl,
  readPlainEnvVar,
  readSecretEnvVarDraft,
  resolveActiveApiCredentialEnvNames,
  validateApiCredentialsDraft,
} from "./providerPresets";

export type ConnectionLatencyTier = "normal" | "slow";

export type DryRunConnectionInputBuildResult =
  | { ok: true; input: TestProviderConnectionInput }
  | { ok: false; error: ApiCredentialsValidationError };

// Maps the active API key environment variable name to its wire authentication mode.
export function resolveConnectionAuthMode(
  apiKeyEnv: string,
): ProviderConnectionAuthMode {
  const upper = apiKeyEnv.trim().toUpperCase();
  if (upper === "ANTHROPIC_API_KEY") return "anthropic_api_key";
  if (upper === "ANTHROPIC_AUTH_TOKEN") return "anthropic_bearer";
  if (upper === "GEMINI_API_KEY") return "gemini_api_key";
  return "openai_bearer";
}

// Classifies measured TTFB milliseconds against the single-source 6,000 ms slow threshold.
export function classifyConnectionLatencyTier(
  latencyMs: number | null,
): ConnectionLatencyTier | null {
  if (latencyMs === null) return null;
  return latencyMs > PROVIDER_CONNECTION_SLOW_LATENCY_MS ? "slow" : "normal";
}

// Builds a dry-run TestProviderConnectionInput directly from unsaved draft rows and persisted `sec_*` refs.
export function buildDryRunConnectionTestInput(params: {
  instance: ProviderInstanceConfig;
  rows: readonly EnvVarDraftRow[];
  options?: ApiCredentialEnvOptions;
}): DryRunConnectionInputBuildResult {
  const { instance, rows, options } = params;
  const validationError = validateApiCredentialsDraft(
    instance.providerKind,
    rows,
    options,
  );
  if (validationError) {
    return { ok: false, error: validationError };
  }

  const { activeApiKeyEnv, activeBaseUrlEnv } =
    resolveActiveApiCredentialEnvNames(instance.providerKind, rows, options);
  const secretDraft = readSecretEnvVarDraft(rows, activeApiKeyEnv);
  const baseUrl = readPlainEnvVar(rows, activeBaseUrlEnv).trim();

  let credential: DryRunApiCredential;
  if (secretDraft.mode === "set" && secretDraft.inputValue.trim().length > 0) {
    credential = {
      kind: "inline",
      apiKey: secretDraft.inputValue.trim(),
    };
  } else if (secretDraft.mode === "keep" && secretDraft.hasStoredSecret) {
    const storedEntry = instance.environment.find(
      (entry) =>
        entry.sensitive &&
        entry.name.trim().toUpperCase() === activeApiKeyEnv.toUpperCase() &&
        Boolean(entry.secretRef),
    );
    if (!storedEntry?.secretRef) {
      return { ok: false, error: "missing_api_key" };
    }
    credential = {
      kind: "stored_secret",
      secretRef: storedEntry.secretRef,
    };
  } else if (isLoopbackOllamaBaseUrl(baseUrl)) {
    credential = {
      kind: "inline",
      apiKey: "",
    };
  } else {
    return { ok: false, error: "missing_api_key" };
  }

  return {
    ok: true,
    input: {
      providerKind: instance.providerKind,
      instanceId: instance.id,
      authMode: resolveConnectionAuthMode(activeApiKeyEnv),
      apiKeyEnv: activeApiKeyEnv,
      baseUrl: baseUrl.length > 0 ? baseUrl : null,
      credential,
    },
  };
}
