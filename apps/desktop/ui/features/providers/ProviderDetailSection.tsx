/**
 * Detail panel for the selected agent instance (Settings -> Agent Marketplace).
 * Composes the compact identity header, a two-row summary card (program status and sign-in),
 * and the flat settings form, delegating edit-form lifecycle state to `useProviderInstanceForm`.
 */

import type {
  ProviderInstanceConfig,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { Info } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TerminalExecutionRootRef } from "@/state";
import { ProviderConfigForm } from "./config/ProviderConfigForm";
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

// Renders the header, status/sign-in summary, and flat settings for the selected instance.
export function ProviderDetailSection({
  active,
  hostActionsAvailable,
  terminalRoot = null,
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

      <div className="flex flex-col divide-y divide-border-subtle rounded-lg border border-border-subtle bg-surface">
        <ProviderStatusLine
          active={active}
          hostActionsAvailable={hostActionsAvailable}
          guidance={guidance.guidance}
          latestVersion={guidance.latestVersion}
          terminalRoot={terminalRoot}
          onRecheck={() => void onRecheck(instance.id)}
          onOpenDocs={() => void onOpenDocs(instance.providerKind)}
        />
        {showLogin && (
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
        onDraftChange={form.setDraft}
        onBrowseExecutable={onBrowseExecutable}
        onBrowseDirectory={onBrowseDirectory}
        onSave={form.handleSave}
        onResetDraft={form.handleResetDraft}
      />
    </div>
  );
}
