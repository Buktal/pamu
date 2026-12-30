/**
 * Connection-mode state, API credential pre-flight validation, Test Connection execution,
 * and draft-aware model catalog refresh orchestration for `ProviderDetailSection`.
 */

import type { ProviderInstanceConfig } from "@pamu/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { createInstanceFormDraft } from "./providerFieldSchema";
import {
  type ApiCredentialsValidationError,
  clearManagedApiCredentials,
  hasAnyManagedApiCredential,
  PROVIDER_API_CREDENTIAL_BINDINGS,
  validateApiCredentialsDraft,
} from "./providerPresets";
import type { ProviderInstanceFormController } from "./useProviderInstanceForm";

export interface UseProviderConnectionModeParams {
  instance: ProviderInstanceConfig;
  form: ProviderInstanceFormController;
  onRecheck: (instanceId: string) => Promise<void>;
  onRefreshCatalog: () => Promise<void>;
}

// Manages Official Login vs API Key mode switching, inline API validation, Test Connection, and catalog refresh.
export function useProviderConnectionMode({
  instance,
  form,
  onRecheck,
  onRefreshCatalog,
}: UseProviderConnectionModeParams) {
  const supportsApiKeySwitch = Boolean(
    PROVIDER_API_CREDENTIAL_BINDINGS[instance.providerKind],
  );
  const persistedConnectionMode = useMemo<"account" | "api-key">(
    () =>
      supportsApiKeySwitch &&
      hasAnyManagedApiCredential(
        instance.providerKind,
        createInstanceFormDraft(instance).environment,
      )
        ? "api-key"
        : "account",
    [instance, supportsApiKeySwitch],
  );
  const [connectionMode, setConnectionMode] = useState<"account" | "api-key">(
    persistedConnectionMode,
  );
  const [validationState, setValidationState] = useState<{
    key: string;
    error: ApiCredentialsValidationError;
  } | null>(null);
  const [isTestingConnection, setIsTestingConnection] = useState(false);
  const prevPersistedModeRef = useRef(persistedConnectionMode);

  useEffect(() => {
    if (prevPersistedModeRef.current === persistedConnectionMode) {
      return;
    }
    prevPersistedModeRef.current = persistedConnectionMode;
    if (!form.isDirty) {
      setConnectionMode(persistedConnectionMode);
    }
  }, [form.isDirty, persistedConnectionMode]);

  const validationKey = useMemo(
    () =>
      `${instance.id}|${connectionMode}|${form.draft.environment
        .map((row) => `${row.name}:${row.value}:${row.secretMode}`)
        .join(",")}`,
    [instance.id, connectionMode, form.draft.environment],
  );
  const apiValidationError =
    validationState?.key === validationKey ? validationState.error : null;

  const effectiveDirty =
    form.isDirty ||
    (supportsApiKeySwitch && connectionMode !== persistedConnectionMode);

  // Clears managed API credentials strictly at save time when returning to account sign-in mode.
  const handleSave = () =>
    form.handleSave(
      supportsApiKeySwitch && connectionMode === "account"
        ? (current) => ({
            ...current,
            environment: clearManagedApiCredentials(
              instance.providerKind,
              current.environment,
            ),
          })
        : undefined,
    );

  // Discards unsaved edits and restores connection mode from the persisted instance snapshot.
  const handleResetDraft = () => {
    form.handleResetDraft();
    setConnectionMode(persistedConnectionMode);
    setValidationState(null);
  };

  // Validates the active API key + Base URL draft, saves if dirty, and runs a real backend connection probe.
  const handleTestConnection = async () => {
    if (isTestingConnection || form.saving) return;
    const err = validateApiCredentialsDraft(
      instance.providerKind,
      form.draft.environment,
    );
    if (err) {
      setValidationState({ key: validationKey, error: err });
      return;
    }
    setValidationState(null);
    setIsTestingConnection(true);
    try {
      await form.runWithSavedDraft(() => onRecheck(instance.id));
    } finally {
      setIsTestingConnection(false);
    }
  };

  // Saves valid unsaved auth/endpoint changes first so Refresh Models never queries stale credentials.
  const handleRefreshCatalog = async () => {
    if (supportsApiKeySwitch && connectionMode === "api-key") {
      const err = validateApiCredentialsDraft(
        instance.providerKind,
        form.draft.environment,
      );
      if (err) {
        setValidationState({ key: validationKey, error: err });
        return;
      }
      setValidationState(null);
    }
    if (effectiveDirty) {
      if (supportsApiKeySwitch && connectionMode === "account") {
        await handleSave();
        await onRefreshCatalog();
        return;
      }
      await form.runWithSavedDraft(onRefreshCatalog);
      return;
    }
    await onRefreshCatalog();
  };

  return {
    supportsApiKeySwitch,
    connectionMode,
    persistedConnectionMode,
    setConnectionMode,
    effectiveDirty,
    apiValidationError,
    isTestingConnection,
    handleSave,
    handleResetDraft,
    handleTestConnection,
    handleRefreshCatalog,
  };
}
