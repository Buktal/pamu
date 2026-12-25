/**
 * Detail panel for the selected agent instance (Settings -> Agent Marketplace).
 * Uses the flat two-card layout: Card 1 ("Status & connection") owns status, connection mode
 * toggle (Account sign-in vs API key, or Antigravity 4-way picker), and login flows; Card 2
 * ("Runtime options") delegates flat runtime fields and the sticky dirty-only Save/Reset bar.
 */

import type {
  ProviderInstanceConfig,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { Info } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { SegmentedControl } from "@/components/SegmentedControl";
import type { TerminalExecutionRootRef } from "@/state";
import { AntigravityAuthFields } from "./config/AntigravityAuthFields";
import { ProviderApiCredentialsPanel } from "./config/ProviderApiCredentialsPanel";
import { ProviderConfigForm } from "./config/ProviderConfigForm";
import {
  hasAnyManagedApiCredential,
  PROVIDER_API_CREDENTIAL_BINDINGS,
} from "./config/providerPresets";
import { useProviderInstanceForm } from "./config/useProviderInstanceForm";
import { ProviderDetailHeader } from "./ProviderDetailHeader";
import {
  AcpAuthMethodsPanel,
  shouldShowAcpAuthPanel,
} from "./status/AcpAuthMethodsPanel";
import {
  AntigravityLoginButtons,
  AntigravityLoginStatus,
} from "./status/AntigravityLoginActions";
import { ProviderLoginLine } from "./status/ProviderLoginLine";
import { ProviderStatusLine } from "./status/ProviderStatusLine";
import { useAntigravityAuth } from "./status/useAntigravityAuth";
import { useProviderCliGuidance } from "./status/useProviderCliGuidance";
import type { ProviderInstanceState } from "./status/useProviderInstances";

export interface ProviderDetailSectionProps {
  active: ProviderInstanceState;
  hostActionsAvailable: boolean;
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

// Renders the header, Card 1 ("Status & connection"), and Card 2 ("Runtime options").
export function ProviderDetailSection({
  active,
  hostActionsAvailable,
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
  const form = useProviderInstanceForm({ instance, onUpdate, onRecheck });
  const supportsApiKeySwitch = Boolean(
    PROVIDER_API_CREDENTIAL_BINDINGS[instance.providerKind],
  );
  const [connectionMode, setConnectionMode] = useState<"account" | "api-key">(
    () =>
      hasAnyManagedApiCredential(instance.providerKind, form.draft.environment)
        ? "api-key"
        : "account",
  );

  useEffect(() => {
    onDirtyChange?.(form.isDirty);
    return () => onDirtyChange?.(false);
  }, [form.isDirty, onDirtyChange]);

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
  const showLogin = instance.enabled && readiness.cliAvailable;
  const isAntigravity = instance.providerKind === "antigravity";
  const agyController = {
    ...agyAuth,
    startLogin: () => void form.runWithSavedDraft(agyAuth.startLogin),
    cancelLogin: () => void agyAuth.cancelLogin(),
    logout: () => void agyAuth.logout(),
    refreshModels: () => void form.runWithSavedDraft(agyAuth.refreshModels),
  };
  const authenticated = readiness.auth?.status === "authenticated";

  return (
    <div
      data-testid="provider-detail-section"
      data-instance-id={instance.id}
      className="flex min-w-0 flex-1 flex-col gap-4 p-5"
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

      <div
        data-testid="provider-status-connection-card"
        className="@container flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-surface"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
          <h3 className="text-base font-medium text-foreground">
            {t("provider.statusConnectionTitle")}
          </h3>
          {supportsApiKeySwitch && (
            <SegmentedControl
              value={connectionMode}
              onValueChange={setConnectionMode}
              ariaLabel={t("provider.connectionModeLabel")}
              testId="provider-connection-mode-control"
              options={[
                {
                  value: "account",
                  label: t("provider.connectionModeAccount"),
                  testId: "provider-connection-mode-account",
                },
                {
                  value: "api-key",
                  label: t("provider.connectionModeApiKey"),
                  testId: "provider-connection-mode-api-key",
                },
              ]}
            />
          )}
        </div>
        <ProviderStatusLine
          active={active}
          hostActionsAvailable={hostActionsAvailable}
          guidance={guidance.guidance}
          latestVersion={guidance.latestVersion}
          terminalRoot={terminalRoot}
          onRecheck={() => void onRecheck(instance.id)}
          onOpenDocs={() => void onOpenDocs(instance.providerKind)}
        />
        {supportsApiKeySwitch && connectionMode === "api-key" ? (
          <div className="px-4 py-3">
            <ProviderApiCredentialsPanel
              key={instance.id}
              providerKind={instance.providerKind}
              rows={form.draft.environment}
              disabled={form.saving}
              onChange={(nextEnv) =>
                form.setDraft((prev) => ({ ...prev, environment: nextEnv }))
              }
            />
          </div>
        ) : showLogin ? (
          <ProviderLoginLine
            active={active}
            action={
              isAntigravity ? (
                <AntigravityLoginButtons
                  authMethod={form.draft.authMethod}
                  authenticated={authenticated}
                  controller={agyController}
                />
              ) : undefined
            }
          >
            {isAntigravity ? (
              <AntigravityLoginStatus
                authMethod={form.draft.authMethod}
                authenticated={authenticated}
                controller={agyController}
              />
            ) : shouldShowAcpAuthPanel(active) ? (
              <AcpAuthMethodsPanel
                instanceState={active}
                terminalRoot={terminalRoot}
                onUpdateInstance={onUpdate}
                onRecheck={onRecheck}
              />
            ) : undefined}
          </ProviderLoginLine>
        ) : null}
        {isAntigravity && (
          <div className="flex flex-col gap-3 px-4 py-3">
            <AntigravityAuthFields
              draft={form.draft}
              disabled={form.saving}
              onDraftChange={form.setDraft}
            />
          </div>
        )}
        {!active.capabilities.externalMcp && (
          <p
            data-testid="external-mcp-unsupported-notice"
            className="flex items-center gap-2 px-4 py-2.5 text-sm text-muted-foreground"
          >
            <Info className="size-3.5 shrink-0" />
            {t("provider.externalMcpUnsupportedTitle")}
          </p>
        )}
      </div>

      <ProviderConfigForm
        active={active}
        draft={form.draft}
        isDirty={form.isDirty}
        hostActionsAvailable={hostActionsAvailable}
        saving={form.saving}
        showConnectionFields={false}
        onDraftChange={form.setDraft}
        onBrowseExecutable={onBrowseExecutable}
        onBrowseDirectory={onBrowseDirectory}
        onSave={form.handleSave}
        onResetDraft={form.handleResetDraft}
      />
    </div>
  );
}
