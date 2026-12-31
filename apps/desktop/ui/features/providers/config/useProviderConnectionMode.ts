/**
 * Connection-mode state, API credential pre-flight validation, Test Connection execution,
 * and draft-aware model catalog refresh orchestration for `ProviderDetailSection`.
 */

import type { ProviderInstanceConfig } from "@pamu/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import i18n from "@/i18n";
import { appToast } from "@/state";
import { createInstanceFormDraft } from "./providerFieldSchema";
import {
  type ApiCredentialsValidationError,
  clearManagedApiCredentials,
  hasAnyManagedApiCredential,
  type PinnedPresetEnv,
  PROVIDER_API_CREDENTIAL_BINDINGS,
  validateApiCredentialsDraft,
} from "./providerPresets";
import type { ProviderInstanceFormController } from "./useProviderInstanceForm";

export interface UseProviderConnectionModeParams {
  instance: ProviderInstanceConfig;
  form: ProviderInstanceFormController;
  onRecheck: (instanceId: string) => Promise<void>;
  onRefreshCatalog: (savedInstance?: ProviderInstanceConfig) => Promise<void>;
}

type ValidationSource = "test" | "refresh" | "save";

interface ValidationState {
  error: ApiCredentialsValidationError;
  source: ValidationSource;
}

// Executes API-key-aware save, connection test, and draft-aware catalog refresh flows.
function createConnectionModeActions(params: {
  instance: ProviderInstanceConfig;
  form: ProviderInstanceFormController;
  supportsApiKeySwitch: boolean;
  connectionMode: "account" | "api-key";
  persistedConnectionMode: "account" | "api-key";
  customSelected: boolean;
  pinnedPresetEnv: PinnedPresetEnv | null;
  effectiveDirty: boolean;
  isTestingConnection: boolean;
  setConnectionMode: (mode: "account" | "api-key") => void;
  setCustomSelected: (custom: boolean) => void;
  setPinnedPresetEnv: (next: PinnedPresetEnv | null) => void;
  setValidationState: (state: ValidationState | null) => void;
  setIsTestingConnection: (testing: boolean) => void;
  onRecheck: (instanceId: string) => Promise<void>;
  onRefreshCatalog: (savedInstance?: ProviderInstanceConfig) => Promise<void>;
}) {
  const {
    instance,
    form,
    supportsApiKeySwitch,
    connectionMode,
    persistedConnectionMode,
    customSelected,
    pinnedPresetEnv,
    effectiveDirty,
    isTestingConnection,
    setConnectionMode,
    setCustomSelected,
    setPinnedPresetEnv,
    setValidationState,
    setIsTestingConnection,
    onRecheck,
    onRefreshCatalog,
  } = params;

  const validateApiDraft = (
    source: ValidationSource,
  ): ApiCredentialsValidationError | null => {
    const err = validateApiCredentialsDraft(
      instance.providerKind,
      form.draft.environment,
      { customSelected, pinnedPresetEnv },
    );
    if (err) {
      setValidationState({ error: err, source });
      return err;
    }
    setValidationState(null);
    return null;
  };

  // Validates API credentials when required and clears managed credentials strictly when returning to account mode.
  const handleSave = async (): Promise<ProviderInstanceConfig | null> => {
    if (supportsApiKeySwitch && connectionMode === "api-key") {
      if (validateApiDraft("save")) return null;
    }
    const saved = await form.handleSave(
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
    if (saved && connectionMode === "account") {
      setCustomSelected(false);
      setPinnedPresetEnv(null);
    }
    return saved;
  };

  // Discards unsaved edits and restores connection mode from the persisted instance snapshot.
  const handleResetDraft = () => {
    form.handleResetDraft();
    setConnectionMode(persistedConnectionMode);
    setCustomSelected(false);
    setPinnedPresetEnv(null);
    setValidationState(null);
  };

  // Validates the active API key + Base URL draft, saves if dirty, and runs a real backend connection probe.
  const handleTestConnection = async () => {
    if (isTestingConnection || form.saving) return;
    if (validateApiDraft("test")) return;
    setIsTestingConnection(true);
    try {
      await form.runWithSavedDraft((saved) => onRecheck(saved.id));
    } finally {
      setIsTestingConnection(false);
    }
  };

  // Saves valid unsaved auth/endpoint changes first and refreshes against the saved canonical query key.
  const handleRefreshCatalog =
    async (): Promise<ApiCredentialsValidationError | null> => {
      if (supportsApiKeySwitch && connectionMode === "api-key") {
        const err = validateApiDraft("refresh");
        if (err) return err;
      }
      if (effectiveDirty) {
        if (supportsApiKeySwitch && connectionMode === "account") {
          if (form.validationError !== null) {
            appToast.error(i18n.t(form.validationError));
            return null;
          }
          const saved = await handleSave();
          if (!saved) return null;
          await onRefreshCatalog(saved);
          return null;
        }
        await form.runWithSavedDraft((saved) => onRefreshCatalog(saved));
        return null;
      }
      await onRefreshCatalog();
      return null;
    };

  return {
    handleSave,
    handleResetDraft,
    handleTestConnection,
    handleRefreshCatalog,
  };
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
  const [customSelected, setCustomSelected] = useState(false);
  const [pinnedPresetEnv, setPinnedPresetEnv] =
    useState<PinnedPresetEnv | null>(null);
  const [validationState, setValidationState] =
    useState<ValidationState | null>(null);
  const [isTestingConnection, setIsTestingConnection] = useState(false);
  const prevInstanceIdRef = useRef(instance.id);
  const prevPersistedModeRef = useRef(persistedConnectionMode);

  useEffect(() => {
    if (prevInstanceIdRef.current !== instance.id) {
      prevInstanceIdRef.current = instance.id;
      setCustomSelected(false);
      setPinnedPresetEnv(null);
    }
  }, [instance.id]);

  useEffect(() => {
    if (prevPersistedModeRef.current === persistedConnectionMode) {
      return;
    }
    if (!form.isDirty) {
      prevPersistedModeRef.current = persistedConnectionMode;
      setConnectionMode(persistedConnectionMode);
    }
  }, [form.isDirty, persistedConnectionMode]);

  useEffect(() => {
    void instance.id;
    void connectionMode;
    void customSelected;
    void pinnedPresetEnv;
    void form.draft.environment;
    setValidationState(null);
  }, [
    instance.id,
    connectionMode,
    customSelected,
    pinnedPresetEnv,
    form.draft.environment,
  ]);

  const effectiveDirty =
    form.isDirty ||
    (supportsApiKeySwitch && connectionMode !== persistedConnectionMode);

  const actions = createConnectionModeActions({
    instance,
    form,
    supportsApiKeySwitch,
    connectionMode,
    persistedConnectionMode,
    customSelected,
    pinnedPresetEnv,
    effectiveDirty,
    isTestingConnection,
    setConnectionMode,
    setCustomSelected,
    setPinnedPresetEnv,
    setValidationState,
    setIsTestingConnection,
    onRecheck,
    onRefreshCatalog,
  });

  return {
    supportsApiKeySwitch,
    connectionMode,
    persistedConnectionMode,
    setConnectionMode,
    customSelected,
    setCustomSelected,
    pinnedPresetEnv,
    setPinnedPresetEnv,
    effectiveDirty,
    apiValidationError: validationState?.error ?? null,
    apiValidationSource: validationState?.source ?? null,
    apiRefreshError:
      validationState?.source === "refresh" ? validationState.error : null,
    isTestingConnection,
    ...actions,
  };
}
