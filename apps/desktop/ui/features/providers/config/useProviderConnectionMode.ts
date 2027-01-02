/**
 * Connection-mode state, API credential pre-flight validation, dry-run Test Connection execution,
 * and draft-aware model catalog refresh orchestration for `ProviderDetailSection`.
 */

import type {
  ProviderInstanceConfig,
  TestProviderConnectionResult,
} from "@pamu/contracts";
import {
  type MutableRefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { testProviderConnection } from "@/agent/shell";
import i18n from "@/i18n";
import { appToast } from "@/state";
import { buildDryRunConnectionTestInput } from "./providerConnectionTest";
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
  onRefreshCatalog: (savedInstance?: ProviderInstanceConfig) => Promise<void>;
}

type ValidationSource = "test" | "refresh" | "save";

interface ValidationState {
  error: ApiCredentialsValidationError;
  source: ValidationSource;
}

interface ConnectionActionContext {
  instance: ProviderInstanceConfig;
  form: ProviderInstanceFormController;
  supportsApiKeySwitch: boolean;
  connectionMode: "account" | "api-key";
  persistedConnectionMode: "account" | "api-key";
  customSelected: boolean;
  pinnedPresetEnv: PinnedPresetEnv | null;
  effectiveDirty: boolean;
  isTestingConnection: boolean;
  testSeqRef: MutableRefObject<number>;
  setConnectionMode: (mode: "account" | "api-key") => void;
  setCustomSelected: (custom: boolean) => void;
  setPinnedPresetEnv: (next: PinnedPresetEnv | null) => void;
  setValidationState: (state: ValidationState | null) => void;
  setTestResult: (result: TestProviderConnectionResult | null) => void;
  setIsTestingConnection: (testing: boolean) => void;
  onRefreshCatalog: (savedInstance?: ProviderInstanceConfig) => Promise<void>;
}

// Executes a dry-run connection test against the unsaved draft without mutating settings or secrets.
async function runDryRunTestConnection(
  ctx: ConnectionActionContext,
): Promise<void> {
  if (ctx.isTestingConnection || ctx.form.saving) return;
  const built = buildDryRunConnectionTestInput({
    instance: ctx.instance,
    rows: ctx.form.draft.environment,
    options: {
      customSelected: ctx.customSelected,
      pinnedPresetEnv: ctx.pinnedPresetEnv,
    },
  });
  if (!built.ok) {
    ctx.setValidationState({ error: built.error, source: "test" });
    ctx.setTestResult(null);
    return;
  }
  ctx.setValidationState(null);
  ctx.setTestResult(null);
  const seq = ctx.testSeqRef.current + 1;
  ctx.testSeqRef.current = seq;
  ctx.setIsTestingConnection(true);
  try {
    const result = await testProviderConnection(built.input);
    if (ctx.testSeqRef.current === seq) {
      ctx.setTestResult(result);
    }
  } catch (error) {
    if (ctx.testSeqRef.current === seq) {
      appToast.errorFromUnknown(error, "errors.testProviderConnectionFailed");
    }
  } finally {
    if (ctx.testSeqRef.current === seq) {
      ctx.setIsTestingConnection(false);
    }
  }
}

// Builds save, reset, dry-run Test Connection, and catalog refresh handlers for `useProviderConnectionMode`.
function createConnectionModeActions(ctx: ConnectionActionContext) {
  const validateApiDraft = (
    source: ValidationSource,
  ): ApiCredentialsValidationError | null => {
    const err = validateApiCredentialsDraft(
      ctx.instance.providerKind,
      ctx.form.draft.environment,
      {
        customSelected: ctx.customSelected,
        pinnedPresetEnv: ctx.pinnedPresetEnv,
      },
    );
    ctx.setValidationState(err ? { error: err, source } : null);
    return err;
  };

  // Validates API credentials when required and clears managed credentials strictly when returning to account mode.
  const handleSave = async (): Promise<ProviderInstanceConfig | null> => {
    if (ctx.supportsApiKeySwitch && ctx.connectionMode === "api-key") {
      if (validateApiDraft("save")) return null;
    }
    const saved = await ctx.form.handleSave(
      ctx.supportsApiKeySwitch && ctx.connectionMode === "account"
        ? (current) => ({
            ...current,
            environment: clearManagedApiCredentials(
              ctx.instance.providerKind,
              current.environment,
            ),
          })
        : undefined,
    );
    if (saved) {
      ctx.setTestResult(null);
      if (ctx.connectionMode === "account") {
        ctx.setCustomSelected(false);
        ctx.setPinnedPresetEnv(null);
      }
    }
    return saved;
  };

  // Discards unsaved edits and restores connection mode from the persisted instance snapshot.
  const handleResetDraft = () => {
    ctx.testSeqRef.current += 1;
    ctx.form.handleResetDraft();
    ctx.setConnectionMode(ctx.persistedConnectionMode);
    ctx.setCustomSelected(false);
    ctx.setPinnedPresetEnv(null);
    ctx.setValidationState(null);
    ctx.setTestResult(null);
    ctx.setIsTestingConnection(false);
  };

  // Saves valid unsaved auth/endpoint changes first and refreshes against the saved canonical query key.
  const handleRefreshCatalog =
    async (): Promise<ApiCredentialsValidationError | null> => {
      if (ctx.supportsApiKeySwitch && ctx.connectionMode === "api-key") {
        const err = validateApiDraft("refresh");
        if (err) return err;
      }
      if (ctx.effectiveDirty) {
        if (ctx.supportsApiKeySwitch && ctx.connectionMode === "account") {
          if (ctx.form.validationError !== null) {
            appToast.error(i18n.t(ctx.form.validationError));
            return null;
          }
          const saved = await handleSave();
          if (!saved) return null;
          await ctx.onRefreshCatalog(saved);
          return null;
        }
        await ctx.form.runWithSavedDraft((saved) =>
          ctx.onRefreshCatalog(saved),
        );
        return null;
      }
      await ctx.onRefreshCatalog();
      return null;
    };

  return {
    handleSave,
    handleResetDraft,
    handleTestConnection: () => runDryRunTestConnection(ctx),
    handleRefreshCatalog,
  };
}

// Manages Official Login vs API Key mode switching, inline API validation, dry-run Test Connection, and catalog refresh.
export function useProviderConnectionMode({
  instance,
  form,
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
  const [testResult, setTestResult] =
    useState<TestProviderConnectionResult | null>(null);
  const [isTestingConnection, setIsTestingConnection] = useState(false);
  const testSeqRef = useRef(0);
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
    testSeqRef.current += 1;
    setValidationState(null);
    setTestResult(null);
    setIsTestingConnection(false);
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
    testSeqRef,
    setConnectionMode,
    setCustomSelected,
    setPinnedPresetEnv,
    setValidationState,
    setTestResult,
    setIsTestingConnection,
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
    testResult,
    isTestingConnection,
    ...actions,
  };
}
