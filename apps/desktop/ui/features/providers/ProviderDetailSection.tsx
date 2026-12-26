/**
 * Detail panel for the selected agent instance (Settings -> Agent Marketplace).
 * Uses the flat three-card layout: Card 1 ("Status & connection") owns status, connection mode
 * toggle (Account sign-in vs API key, or Antigravity 4-way picker), and login flows; Card 2
 * ("Models") manages discovered and structured custom models; Card 3 ("Runtime options")
 * delegates flat runtime fields and the sticky dirty-only Save/Reset bar.
 */

import type {
  ProviderInstanceConfig,
  ProviderRuntimeStatusItem,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import type { TerminalExecutionRootRef } from "@/state";
import { ProviderConfigForm } from "./config/ProviderConfigForm";
import { createInstanceFormDraft } from "./config/providerFieldSchema";
import {
  clearManagedApiCredentials,
  hasAnyManagedApiCredential,
  PROVIDER_API_CREDENTIAL_BINDINGS,
} from "./config/providerPresets";
import { useProviderInstanceForm } from "./config/useProviderInstanceForm";
import { ProviderModelsCardView, useInstanceModelCatalog } from "./models";
import { ProviderDetailHeader } from "./ProviderDetailHeader";
import { ProviderStatusConnectionCard } from "./ProviderStatusConnectionCard";
import { useAntigravityAuth } from "./status/useAntigravityAuth";
import { useProviderCliGuidance } from "./status/useProviderCliGuidance";
import {
  type ProviderInstanceState,
  useProviderWorkspacePath,
} from "./status/useProviderInstances";
import { useProviderRuntimeQuota } from "./useProviderRuntimeQuota";

export interface ProviderDetailSectionProps {
  active: ProviderInstanceState;
  hostActionsAvailable: boolean;
  runtimeStatus?: ProviderRuntimeStatusItem | null;
  terminalRoot?: TerminalExecutionRootRef | null;
  onDirtyChange?: (dirty: boolean) => void;
  onRecheck: (instanceId: string) => Promise<void>;
  onUpdate: (
    input: UpdateProviderInstanceInput,
  ) => Promise<ProviderInstanceConfig | null>;
  onToggleEnabled: (instanceId: string, enabled: boolean) => Promise<unknown>;
  onSetDefault: (instanceId: string) => Promise<void>;
  onRequestDelete: (instance: ProviderInstanceConfig) => void;
  onBrowseExecutable: () => Promise<string | null>;
  onBrowseDirectory: () => Promise<string | null>;
  onOpenDocs: (providerId: string) => Promise<void>;
}

// Renders the header, Card 1 ("Status & connection"), Card 2 ("Models"), and Card 3 ("Runtime options").
export function ProviderDetailSection({
  active,
  hostActionsAvailable,
  runtimeStatus,
  terminalRoot = null,
  onDirtyChange,
  onRecheck,
  onUpdate,
  onToggleEnabled,
  onSetDefault,
  onRequestDelete,
  onBrowseExecutable,
  onBrowseDirectory,
  onOpenDocs,
}: ProviderDetailSectionProps) {
  const { instance, readiness } = active;
  const queriedRuntimeStatus = useProviderRuntimeQuota(instance.id);
  const effectiveRuntimeStatus =
    runtimeStatus !== undefined ? runtimeStatus : queriedRuntimeStatus;
  const form = useProviderInstanceForm({ instance, onUpdate, onRecheck });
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

  const effectiveDirty =
    form.isDirty ||
    (supportsApiKeySwitch && connectionMode !== persistedConnectionMode);

  useEffect(() => {
    onDirtyChange?.(effectiveDirty);
    return () => onDirtyChange?.(false);
  }, [effectiveDirty, onDirtyChange]);

  const guidance = useProviderCliGuidance({
    providerKind: instance.providerKind,
    readiness,
    enabled: instance.enabled,
  });
  const agyAuth = useAntigravityAuth({
    instanceId: instance.id,
    enabled: instance.providerKind === "antigravity",
    onAuthChanged: (id) => {
      void onRecheck(id);
    },
  });
  const agyController = {
    phase: agyAuth.phase,
    isLoginInProgress: agyAuth.isLoginInProgress,
    authUrl: agyAuth.authUrl,
    hint: agyAuth.hint,
    error: agyAuth.error,
    isLoggingOut: agyAuth.isLoggingOut,
    refreshedModelCount: agyAuth.refreshedModelCount,
    startLogin: () => void form.runWithSavedDraft(agyAuth.startLogin),
    cancelLogin: () => void agyAuth.cancelLogin(),
    logout: () => void agyAuth.logout(),
  };
  const workspacePath = useProviderWorkspacePath(terminalRoot);
  const modelCatalog = useInstanceModelCatalog({
    instance,
    workspacePath,
    enabled:
      instance.enabled &&
      readiness.cliAvailable &&
      active.capabilities.modelCatalog,
  });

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
  };

  return (
    <div
      data-testid="provider-detail-section"
      data-instance-id={instance.id}
      className="flex min-w-0 flex-1 flex-col gap-4"
    >
      <ProviderDetailHeader
        active={active}
        displayName={form.draft.displayName}
        accentColor={form.draft.accentColor}
        onDisplayNameChange={(value) =>
          form.setDraft((prev) => ({ ...prev, displayName: value }))
        }
        onAccentColorChange={(color) =>
          form.setDraft((prev) => ({ ...prev, accentColor: color }))
        }
        onToggleEnabled={(checked) =>
          void onToggleEnabled(instance.id, checked)
        }
        onSetDefault={() => void onSetDefault(instance.id)}
        onRequestDelete={() => onRequestDelete(instance)}
      />

      <ProviderStatusConnectionCard
        active={active}
        hostActionsAvailable={hostActionsAvailable}
        cliGuidance={guidance}
        connection={{
          supportsApiKeySwitch,
          mode: connectionMode,
          persistedMode: persistedConnectionMode,
          onModeChange: setConnectionMode,
        }}
        form={{
          draft: form.draft,
          isDirty: effectiveDirty,
          saving: form.saving,
          onDraftChange: form.setDraft,
        }}
        runtimeStatus={effectiveRuntimeStatus}
        agyController={agyController}
        onRecheck={onRecheck}
        onUpdate={onUpdate}
        onOpenDocs={onOpenDocs}
      />

      <ProviderModelsCardView
        instance={instance}
        discoveredModels={modelCatalog.discoveredModels}
        isLoadingCatalog={modelCatalog.isLoading}
        isRefreshingCatalog={modelCatalog.isRefreshing}
        canRefreshCatalog={
          instance.enabled &&
          readiness.cliAvailable &&
          active.capabilities.modelCatalog
        }
        saving={form.saving}
        onRefreshCatalog={() => void modelCatalog.refresh()}
        onUpdate={onUpdate}
      />

      <ProviderConfigForm
        active={active}
        draft={form.draft}
        isDirty={effectiveDirty}
        hostActionsAvailable={hostActionsAvailable}
        saving={form.saving}
        onDraftChange={form.setDraft}
        onBrowseExecutable={onBrowseExecutable}
        onBrowseDirectory={onBrowseDirectory}
        onSave={handleSave}
        onResetDraft={handleResetDraft}
      />
    </div>
  );
}
