/**
 * Detail panel for the selected Provider Instance inside Settings -> Providers.
 * Composes Identity Header + (1) Status & One-Click Installer + (2) Auth & Antigravity Login
 * + (3) Driver-Specific Config Form + (4) Honest Capability Matrix, delegating edit-form
 * lifecycle state to `useProviderInstanceForm`.
 */

import type {
  ProviderAccentColor,
  ProviderInstanceConfig,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { cn } from "cn";
import { Info, Star, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Input } from "@/components/ui/input";
import type { TerminalExecutionRootRef } from "@/state";
import { ProviderConfigForm } from "./config/ProviderConfigForm";
import { useProviderInstanceForm } from "./config/useProviderInstanceForm";
import {
  PROVIDER_ACCENT_COLORS,
  PROVIDER_ACCENT_DOT_CLASS,
  resolveAccentDotClass,
} from "./providerDescriptorUi";
import {
  AcpAuthMethodsPanel,
  shouldShowAcpAuthPanel,
} from "./status/AcpAuthMethodsPanel";
import { ProviderAuthSection } from "./status/ProviderAuthSection";
import { ProviderCapabilityMatrix } from "./status/ProviderCapabilityMatrix";
import { ProviderStatusInstallSection } from "./status/ProviderStatusInstallSection";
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

// Renders identity controls and all 4 structured detail sections for the currently selected Provider Instance.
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
  const form = useProviderInstanceForm({
    instance: active.instance,
    onUpdate,
    onRecheck,
  });

  const guidance = useProviderCliGuidance({
    providerKind: active.instance.providerKind,
    installed: active.readiness.cliAvailable,
  });

  const agyAuth = useAntigravityAuth({
    instanceId: active.instance.id,
    enabled: active.instance.providerKind === "antigravity",
    onAuthChanged: (id) => {
      void onRecheck(id);
    },
  });

  return (
    <div
      data-testid="provider-detail-section"
      data-instance-id={active.instance.id}
      className="flex min-w-0 flex-1 flex-col gap-4 p-5"
    >
      {/* Header & Instance Identity Controls */}
      <div className="flex flex-col gap-3 border-b border-border-subtle pb-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span
              className={cn(
                "size-2.5 shrink-0 rounded-full",
                resolveAccentDotClass(
                  form.draft.accentColor,
                  active.instance.providerKind,
                ),
              )}
            />
            <Input
              type="text"
              data-testid="instance-display-name-input"
              aria-label={t("provider.displayNameLabel")}
              value={form.draft.displayName}
              onChange={(event) =>
                form.setDraft((prev) => ({
                  ...prev,
                  displayName: event.target.value,
                }))
              }
              className="h-8 max-w-xs border-input-border bg-input text-base font-semibold text-foreground"
            />
            <StatusBadge tone="neutral" className="shrink-0 px-2 py-0.5">
              {t(active.meta.shortNameKey)} · {t(active.meta.protocolTagKey)}
            </StatusBadge>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5">
              <ToggleSwitch
                checked={active.instance.enabled}
                ariaLabel={t("provider.toggleInstanceEnabled", {
                  name: active.instance.displayName,
                })}
                testId="detail-instance-enable-switch"
                onCheckedChange={(checked) =>
                  void onToggleEnabled(active.instance.id, checked)
                }
              />
              <span className="text-xs text-muted-foreground">
                {active.instance.enabled
                  ? t("provider.enabledLabel")
                  : t("provider.disabledLabel")}
              </span>
            </div>

            <Button
              type="button"
              variant={active.isDefault ? "secondary" : "outline"}
              size="xs"
              data-testid="set-default-instance-button"
              disabled={active.isDefault || !active.instance.enabled}
              onClick={() => void onSetDefault(active.instance.id)}
            >
              <Star data-icon="inline-start" />
              {active.isDefault
                ? t("provider.defaultBadge")
                : t("provider.setAsDefault")}
            </Button>

            {!active.instance.builtinDefault && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="delete-instance-button"
                onClick={() => onRequestDelete(active.instance)}
                className="text-destructive hover:bg-destructive-surface hover:text-destructive-surface-foreground"
              >
                <Trash2 data-icon="inline-start" />
                {t("provider.deleteInstance")}
              </Button>
            )}
          </div>
        </div>

        {/* 8-preset semantic accent color picker */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">
            {t("provider.accentColorLabel")}
          </span>
          <div className="flex items-center gap-1.5">
            {PROVIDER_ACCENT_COLORS.map((color: ProviderAccentColor) => {
              const selected = form.draft.accentColor === color;
              return (
                <Pressable
                  key={color}
                  type="button"
                  data-testid={`detail-accent-${color}`}
                  aria-label={color}
                  aria-pressed={selected}
                  onClick={() =>
                    form.setDraft((prev) => ({ ...prev, accentColor: color }))
                  }
                  className={cn(
                    "inline-flex size-5 items-center justify-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected
                      ? "border-foreground bg-selected"
                      : "border-transparent hover:border-border-hover",
                  )}
                >
                  <span
                    className={cn(
                      "size-3 rounded-full",
                      PROVIDER_ACCENT_DOT_CLASS[color],
                    )}
                  />
                </Pressable>
              );
            })}
          </div>
        </div>
      </div>

      {/* 1. Status, Diagnostics & Official-Channel CLI Guidance */}
      <ProviderStatusInstallSection
        active={active}
        hostActionsAvailable={hostActionsAvailable}
        supportsGuidance={guidance.supportsGuidance}
        guidance={guidance.guidance}
        loadingGuidance={guidance.loading}
        terminalRoot={terminalRoot}
        onRecheck={() => void onRecheck(active.instance.id)}
        onOpenDocs={() => void onOpenDocs(active.instance.providerKind)}
      />

      {/* 2. Authentication & Antigravity Login (+ 3-way ACP Standard Auth for all ACP instances) */}
      {shouldShowAcpAuthPanel(active) && (
        <AcpAuthMethodsPanel
          instanceState={active}
          terminalRoot={terminalRoot}
          onUpdateInstance={onUpdate}
          onRecheck={onRecheck}
        />
      )}
      <ProviderAuthSection
        active={active}
        authMethod={form.draft.authMethod}
        apiKey={form.draft.apiKey}
        gcpProject={form.draft.gcpProject}
        gcpLocation={form.draft.gcpLocation}
        onAuthMethodChange={(method) =>
          form.setDraft((prev) => ({ ...prev, authMethod: method }))
        }
        onApiKeyChange={(next) =>
          form.setDraft((prev) => ({ ...prev, apiKey: next }))
        }
        onGcpProjectChange={(value) =>
          form.setDraft((prev) => ({ ...prev, gcpProject: value }))
        }
        onGcpLocationChange={(value) =>
          form.setDraft((prev) => ({ ...prev, gcpLocation: value }))
        }
        antigravityAuth={{
          phase: agyAuth.phase,
          isLoginInProgress: agyAuth.isLoginInProgress,
          authUrl: agyAuth.authUrl,
          hint: agyAuth.hint,
          error: agyAuth.error,
          isLoggingOut: agyAuth.isLoggingOut,
          isRefreshingModels: agyAuth.isRefreshingModels,
          refreshedModelCount: agyAuth.refreshedModelCount,
          startLogin: () => void form.runWithSavedDraft(agyAuth.startLogin),
          cancelLogin: () => void agyAuth.cancelLogin(),
          logout: () => void agyAuth.logout(),
          refreshModels: () =>
            void form.runWithSavedDraft(agyAuth.refreshModels),
        }}
      />

      {/* 3. Driver-Specific Configuration Form */}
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

      {/* 4. Honest Capability Matrix */}
      {active.instance.providerKind === "pi" && (
        <StatusAlert
          tone="neutral"
          density="compact"
          icon={<Info />}
          title={t("provider.piMcpUnsupportedTitle")}
          description={t("provider.piMcpUnsupportedDescription")}
          data-testid="pi-mcp-unsupported-notice"
        />
      )}
      <ProviderCapabilityMatrix
        providerKind={active.instance.providerKind}
        capabilities={active.capabilities}
        isNegotiated={active.capabilitiesNegotiated}
      />
    </div>
  );
}
