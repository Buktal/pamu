/**
 * Detail panel for the selected agent instance (Settings -> Agent Marketplace).
 * Uses the flat three-card layout inside a dedicated scrollable content region: Card 1
 * ("Status & connection") owns status, connection mode toggle (Account sign-in vs API key,
 * or Antigravity 4-way picker), and login flows; Card 2 ("Models") manages discovered and
 * structured custom models; Card 3 ("Runtime options") delegates flat runtime fields.
 * Unsaved changes surface in a docked non-scrolling footer bar below the scroll area.
 */

import type {
  ProviderInstanceConfig,
  ProviderRuntimeStatusItem,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { RotateCcw, Save } from "lucide-react";
import { type ReactNode, useEffect, useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { StatusBadge } from "@/components/StatusBadge";
import {
  type TerminalExecutionRootRef,
  useProviderRuntimeQuota,
} from "@/state";
import { ProviderConfigForm } from "./config/ProviderConfigForm";
import { validateEditInstanceDraft } from "./config/providerFieldSchema";
import {
  formatApiCredentialErrorMessage,
  validateApiCredentialsDraft,
} from "./config/providerPresets";
import { useProviderConnectionMode } from "./config/useProviderConnectionMode";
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

export interface ProviderSaveBarProps {
  saving: boolean;
  canSave: boolean;
  validationMessage?: string | null;
  onSave: () => Promise<unknown>;
  onResetDraft: () => void;
}

// Docked non-scrolling footer bar for unsaved agent configuration changes.
export function ProviderSaveBar({
  saving,
  canSave,
  validationMessage = null,
  onSave,
  onResetDraft,
}: ProviderSaveBarProps) {
  const { t } = useTranslation();
  const validationErrorId = useId();

  return (
    <section
      data-testid="provider-save-bar"
      aria-label={t("provider.unsavedChanges")}
      className="shrink-0 border-t border-border bg-card px-4 py-3 lg:px-8"
    >
      <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <StatusBadge tone="warning" data-testid="provider-unsaved-badge">
            {t("provider.unsavedChanges")}
          </StatusBadge>
          {validationMessage && (
            <span
              id={validationErrorId}
              role="alert"
              data-testid="provider-save-validation-error"
              className="text-sm text-destructive-surface-foreground"
            >
              {validationMessage}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="default"
            data-testid="provider-reset-button"
            disabled={saving}
            onClick={onResetDraft}
          >
            <RotateCcw data-icon="inline-start" />
            {t("provider.resetChanges")}
          </Button>
          <Button
            type="button"
            variant="default"
            size="default"
            data-testid="provider-save-button"
            disabled={saving || !canSave}
            aria-describedby={validationMessage ? validationErrorId : undefined}
            onClick={() => void onSave()}
          >
            {saving ? (
              <AppSpinner data-icon="inline-start" />
            ) : (
              <Save data-icon="inline-start" />
            )}
            {t("provider.saveAndProbe")}
          </Button>
        </div>
      </div>
    </section>
  );
}

export interface ProviderDetailSectionProps {
  active: ProviderInstanceState;
  backAction?: ReactNode;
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

// Renders the scrollable detail cards paired with a docked dirty-only Save/Discard footer bar.
export function ProviderDetailSection({
  active,
  backAction,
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
  const { t } = useTranslation();
  const { instance, readiness } = active;
  const queriedRuntimeStatus = useProviderRuntimeQuota(instance.id);
  const effectiveRuntimeStatus =
    runtimeStatus !== undefined ? runtimeStatus : queriedRuntimeStatus;
  const form = useProviderInstanceForm({ instance, onUpdate, onRecheck });
  const workspacePath = useProviderWorkspacePath(terminalRoot);
  const modelCatalog = useInstanceModelCatalog({
    instance,
    workspacePath,
    enabled:
      instance.enabled &&
      readiness.cliAvailable &&
      active.capabilities.modelCatalog,
  });
  const connection = useProviderConnectionMode({
    instance,
    form,
    onRecheck,
    onRefreshCatalog: modelCatalog.refresh,
  });

  useEffect(() => {
    onDirtyChange?.(connection.effectiveDirty);
    return () => onDirtyChange?.(false);
  }, [connection.effectiveDirty, onDirtyChange]);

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
    startLogin: () => void form.runWithSavedDraft(() => agyAuth.startLogin()),
    cancelLogin: () => void agyAuth.cancelLogin(),
    logout: () => void agyAuth.logout(),
  };

  const acpSource =
    instance.config.providerKind === "acp" ? instance.config.source : undefined;
  const editValidationError = validateEditInstanceDraft(
    instance.providerKind,
    form.draft,
    { acpSource },
  );
  const apiSaveValidationError =
    connection.supportsApiKeySwitch && connection.connectionMode === "api-key"
      ? validateApiCredentialsDraft(
          instance.providerKind,
          form.draft.environment,
          {
            customSelected: connection.customSelected,
            pinnedPresetEnv: connection.pinnedPresetEnv,
          },
        )
      : null;
  const saveValidationMessage = editValidationError
    ? t(editValidationError)
    : formatApiCredentialErrorMessage(apiSaveValidationError, t);
  const refreshApiErrorMessage = formatApiCredentialErrorMessage(
    connection.apiRefreshError,
    t,
  );
  const handleRefreshCatalog = async () => {
    await connection.handleRefreshCatalog();
  };

  return (
    <div
      data-testid="provider-detail-section"
      data-instance-id={instance.id}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div
        data-testid="provider-detail-scroll-area"
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-x-none px-4 pt-4 pb-10 lg:px-8"
      >
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
          {backAction}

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
              supportsApiKeySwitch: connection.supportsApiKeySwitch,
              mode: connection.connectionMode,
              persistedMode: connection.persistedConnectionMode,
              customSelected: connection.customSelected,
              onCustomSelectedChange: connection.setCustomSelected,
              pinnedPresetEnv: connection.pinnedPresetEnv,
              onPinnedPresetEnvChange: connection.setPinnedPresetEnv,
              onModeChange: connection.setConnectionMode,
            }}
            apiConnectionTest={{
              canTest: instance.enabled && readiness.cliAvailable,
              isTesting: connection.isTestingConnection || active.isProbing,
              validationError:
                connection.apiValidationSource === "test"
                  ? connection.apiValidationError
                  : null,
              onTest: () => void connection.handleTestConnection(),
            }}
            form={{
              draft: form.draft,
              isDirty: connection.effectiveDirty,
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
            catalogError={refreshApiErrorMessage ?? modelCatalog.error}
            saving={form.saving}
            onRefreshCatalog={() => void handleRefreshCatalog()}
            onUpdate={onUpdate}
          />

          <ProviderConfigForm
            active={active}
            draft={form.draft}
            isDirty={connection.effectiveDirty}
            hostActionsAvailable={hostActionsAvailable}
            saving={form.saving}
            onDraftChange={form.setDraft}
            onBrowseExecutable={onBrowseExecutable}
            onBrowseDirectory={onBrowseDirectory}
          />
        </div>
      </div>

      {connection.effectiveDirty && (
        <ProviderSaveBar
          saving={form.saving}
          canSave={saveValidationMessage === null}
          validationMessage={saveValidationMessage}
          onSave={connection.handleSave}
          onResetDraft={connection.handleResetDraft}
        />
      )}
    </div>
  );
}
