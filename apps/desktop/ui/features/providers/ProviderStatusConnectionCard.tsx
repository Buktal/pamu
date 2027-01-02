/**
 * Card 1 ("Status & connection") for the agent detail view: hosts the card header with
 * Re-check, 2-column horizontal status row, authentication mode selector with aligned
 * credential or sign-in rows, direct ACP auth rows, and conditional quota/failure alerts.
 */

import type {
  CliCommandGuidance,
  ProviderInstanceConfig,
  ProviderRuntimeStatusItem,
  TestProviderConnectionResult,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import type { TFunction } from "i18next";
import { RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSelect } from "@/components/FormField";
import { SettingsCard, SettingsRow } from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { AntigravityAuthFields } from "./config/AntigravityAuthFields";
import { ProviderApiCredentialsPanel } from "./config/ProviderApiCredentialsPanel";
import type { ProviderInstanceFormDraft } from "./config/providerFieldSchema";
import type {
  ApiCredentialsValidationError,
  PinnedPresetEnv,
} from "./config/providerPresets";
import { ProviderQuotaAndFailureRows } from "./ProviderQuotaAndFailureRows";
import {
  AcpAuthMethodsPanel,
  shouldShowAcpAuthPanel,
} from "./status/AcpAuthMethodsPanel";
import {
  type AntigravityAuthControllerView,
  AntigravityLoginButtons,
  AntigravityLoginStatus,
} from "./status/AntigravityLoginActions";
import {
  localizeProviderAuthDetail,
  localizeProviderAuthLabel,
} from "./status/localizeProviderProbe";
import { ProviderLoginLine } from "./status/ProviderLoginLine";
import { ProviderStateText } from "./status/ProviderOverviewRow";
import { ProviderStatusLine } from "./status/ProviderStatusLine";
import {
  buildGuidanceSetupRequest,
  buildLoginSetupRequest,
  launchSetupTerminal,
} from "./status/providerSetupTerminal";
import type { ProviderInstanceState } from "./status/useProviderInstances";

export interface ProviderStatusConnectionCardProps {
  active: ProviderInstanceState;
  hostActionsAvailable: boolean;
  cliGuidance: {
    guidance: CliCommandGuidance | null;
    latestVersion: string | null;
  };
  connection: {
    supportsApiKeySwitch: boolean;
    mode: "account" | "api-key";
    persistedMode: "account" | "api-key";
    customSelected?: boolean;
    onCustomSelectedChange?: (next: boolean) => void;
    pinnedPresetEnv?: PinnedPresetEnv | null;
    onPinnedPresetEnvChange?: (next: PinnedPresetEnv | null) => void;
    onModeChange: (mode: "account" | "api-key") => void;
  };
  apiConnectionTest?: {
    canTest: boolean;
    isTesting: boolean;
    validationError: ApiCredentialsValidationError | null;
    testResult: TestProviderConnectionResult | null;
    onTest: () => void;
  };
  form: {
    draft: ProviderInstanceFormDraft;
    isDirty: boolean;
    saving: boolean;
    onDraftChange: (
      updater: (prev: ProviderInstanceFormDraft) => ProviderInstanceFormDraft,
    ) => void;
  };
  runtimeStatus: ProviderRuntimeStatusItem | null;
  agyController: AntigravityAuthControllerView;
  onRecheck: (instanceId: string) => Promise<void>;
  onUpdate: (
    input: UpdateProviderInstanceInput,
  ) => Promise<ProviderInstanceConfig | null>;
  onOpenDocs: (providerId: string) => Promise<void>;
}

// Surfaces persisted auth success, unauthenticated, or unknown details inside non-OAuth / API key mode rows.
function resolveInlineAuthNote(
  active: ProviderInstanceState,
  fallbackHint: string,
  t: TFunction,
): ReactNode {
  const auth = active.readiness.auth;
  if (auth?.status === "authenticated") {
    const parts = [
      t("provider.authAuthenticated"),
      localizeProviderAuthLabel(auth.label, t),
      auth.account,
    ];
    return (
      <ProviderStateText dotClass="bg-success" testId="provider-auth-state">
        {parts.filter(Boolean).join(" · ")}
      </ProviderStateText>
    );
  }
  if (auth?.status === "unauthenticated") {
    const detail = localizeProviderAuthDetail(auth.detail, t);
    return (
      <div className="flex flex-col gap-0.5">
        <ProviderStateText dotClass="bg-warning" testId="provider-auth-state">
          {t("provider.authUnauthenticated")}
        </ProviderStateText>
        {detail && <p className="text-sm text-subtle-foreground">{detail}</p>}
      </div>
    );
  }
  if (auth?.status === "unknown") {
    const detail = localizeProviderAuthDetail(auth.detail, t);
    if (detail) {
      return (
        <div className="flex flex-col gap-0.5">
          <ProviderStateText
            dotClass="bg-subtle-foreground"
            testId="provider-auth-state"
          >
            {t("provider.authUnknown")}
          </ProviderStateText>
          <p className="text-sm text-subtle-foreground">{detail}</p>
        </div>
      );
    }
  }
  return fallbackHint;
}

// Renders Card 1 with a unified header, aligned 2-column rows, and clean auth flows.
export function ProviderStatusConnectionCard({
  active,
  hostActionsAvailable,
  cliGuidance,
  connection,
  apiConnectionTest,
  form,
  runtimeStatus,
  agyController,
  onRecheck,
  onUpdate,
  onOpenDocs,
}: ProviderStatusConnectionCardProps) {
  const { t } = useTranslation();
  const { instance, readiness } = active;
  const showLogin = instance.enabled && readiness.cliAvailable;
  const isAntigravity = instance.providerKind === "antigravity";
  const isAgyOauth =
    form.draft.authMethod === "oauth-personal" ||
    form.draft.authMethod === "oauth-business";
  const persistedAgyMethod =
    instance.config.providerKind === "antigravity"
      ? instance.config.authMethod
      : null;
  const agyMethodUnchanged = persistedAgyMethod === form.draft.authMethod;
  const authenticated = readiness.auth?.status === "authenticated";

  const providerName = t(active.meta.nameKey);
  const guidanceSetupRequest = buildGuidanceSetupRequest({
    active,
    guidance: cliGuidance.guidance,
    providerName,
    hostActionsAvailable,
    onExitRecheck: () => onRecheck(instance.id),
  });
  const loginSetupRequest = buildLoginSetupRequest({
    active,
    providerName,
    hostActionsAvailable,
    onExitRecheck: () => onRecheck(instance.id),
  });
  const handleRunGuidance = guidanceSetupRequest
    ? () => launchSetupTerminal(guidanceSetupRequest)
    : undefined;
  const handleRunLogin = loginSetupRequest
    ? () => launchSetupTerminal(loginSetupRequest)
    : undefined;

  const apiKeyAuthNote =
    showLogin &&
    connection.mode === "api-key" &&
    connection.persistedMode === "api-key"
      ? resolveInlineAuthNote(active, t("provider.connectionModeApiKeyHint"), t)
      : t("provider.connectionModeApiKeyHint");

  const agyAuthNote =
    showLogin && !isAgyOauth && agyMethodUnchanged
      ? resolveInlineAuthNote(active, t("provider.agyAuthMethodHint"), t)
      : undefined;

  const connectionModeSelect = (
    <AppSelect
      value={connection.mode}
      onValueChange={connection.onModeChange}
      ariaLabel={t("provider.connectionModeLabel")}
      testId="provider-connection-mode-control"
      disabled={form.saving}
      triggerClassName="w-48"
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
  );

  return (
    <SettingsCard
      testId="provider-status-connection-card"
      className="divide-border"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <h3 className="text-base font-medium text-foreground">
          {t("provider.statusConnectionTitle")}
        </h3>
        <Button
          type="button"
          variant="outline"
          size="lg"
          data-testid="provider-recheck-button"
          disabled={active.isProbing || !instance.enabled}
          onClick={() => void onRecheck(instance.id)}
        >
          {active.isProbing ? (
            <AppSpinner data-icon="inline-start" />
          ) : (
            <RefreshCw data-icon="inline-start" />
          )}
          {t("provider.recheck")}
        </Button>
      </div>

      <ProviderStatusLine
        active={active}
        hostActionsAvailable={hostActionsAvailable}
        guidance={cliGuidance.guidance}
        latestVersion={cliGuidance.latestVersion}
        onOpenDocs={() => void onOpenDocs(instance.providerKind)}
        onRunGuidance={handleRunGuidance}
      />

      {connection.supportsApiKeySwitch &&
        (connection.mode === "api-key" ? (
          <>
            <SettingsRow
              testId="provider-auth-section"
              label={t("provider.connectionModeLabel")}
              description={apiKeyAuthNote}
              control={connectionModeSelect}
            />
            <ProviderApiCredentialsPanel
              key={instance.id}
              providerKind={instance.providerKind}
              rows={form.draft.environment}
              disabled={form.saving}
              isDirty={form.isDirty}
              customSelected={connection.customSelected}
              onCustomSelectedChange={connection.onCustomSelectedChange}
              pinnedPresetEnv={connection.pinnedPresetEnv}
              onPinnedPresetEnvChange={connection.onPinnedPresetEnvChange}
              canTestConnection={apiConnectionTest?.canTest}
              isTestingConnection={apiConnectionTest?.isTesting}
              validationError={apiConnectionTest?.validationError}
              testResult={apiConnectionTest?.testResult}
              onTestConnection={apiConnectionTest?.onTest}
              onChange={(nextEnv) =>
                form.onDraftChange((prev) => ({
                  ...prev,
                  environment: nextEnv,
                }))
              }
            />
          </>
        ) : showLogin ? (
          <ProviderLoginLine
            active={active}
            label={t("provider.connectionModeLabel")}
            action={connectionModeSelect}
            onRunLogin={handleRunLogin}
          />
        ) : (
          <SettingsRow
            testId="provider-auth-section"
            label={t("provider.connectionModeLabel")}
            description={
              instance.enabled
                ? t("provider.authCliMissingHint")
                : t("provider.authDisabledHint")
            }
            control={connectionModeSelect}
          />
        ))}

      {isAntigravity && (
        <>
          <AntigravityAuthFields
            draft={form.draft}
            disabled={form.saving}
            authStatusNote={agyAuthNote}
            onDraftChange={form.onDraftChange}
          />
          {isAgyOauth && showLogin && (
            <ProviderLoginLine
              active={active}
              action={
                <AntigravityLoginButtons
                  authMethod={form.draft.authMethod}
                  authenticated={agyMethodUnchanged && authenticated}
                  controller={agyController}
                />
              }
            >
              <AntigravityLoginStatus controller={agyController} />
            </ProviderLoginLine>
          )}
        </>
      )}

      {!connection.supportsApiKeySwitch && !isAntigravity && showLogin && (
        <>
          <ProviderLoginLine active={active} onRunLogin={handleRunLogin} />
          {shouldShowAcpAuthPanel(active) && (
            <AcpAuthMethodsPanel
              instanceState={active}
              onUpdateInstance={onUpdate}
              onRecheck={onRecheck}
            />
          )}
        </>
      )}

      <ProviderQuotaAndFailureRows runtimeItem={runtimeStatus} />
    </SettingsCard>
  );
}
