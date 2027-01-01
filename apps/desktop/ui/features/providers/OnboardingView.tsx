/**
 * First-launch agent onboarding stage inside the floating rounded canvas.
 * Lists the 5 built-in agents with brand icons, subtitles, and live status, shows the selected
 * agent's one-line status and sign-in controls (including Antigravity inline OAuth), and unlocks
 * the workbench once any agent is ready.
 */

import { cn } from "cn";
import { ArrowRight, Globe, Settings } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { useNavigationStore, useSettingsStore } from "@/state";
import { AgentBrandIcon } from "./marketplace/AgentBrandIcon";
import { OnboardingRepositoryCard } from "./OnboardingRepositoryCard";
import {
  AntigravityLoginButtons,
  AntigravityLoginStatus,
} from "./status/AntigravityLoginActions";
import { ProviderLoginLine } from "./status/ProviderLoginLine";
import { ProviderStatusLine } from "./status/ProviderStatusLine";
import {
  CHECKING_READINESS,
  readinessBadgeSpec,
} from "./status/providerReadiness";
import {
  buildGuidanceSetupRequest,
  buildLoginSetupRequest,
  launchSetupTerminal,
} from "./status/providerSetupTerminal";
import { useAntigravityAuth } from "./status/useAntigravityAuth";
import { useProviderCliGuidance } from "./status/useProviderCliGuidance";
import { useProviderInstances } from "./status/useProviderInstances";

// Centered first-launch onboarding canvas covering all 5 built-in Coding Agents.
export function OnboardingView() {
  const { t } = useTranslation();
  const completeOnboarding = useSettingsStore(
    (state) => state.completeOnboarding,
  );
  const openProviderSettings = useNavigationStore(
    (state) => state.openProviderSettings,
  );
  const {
    grouped,
    activeInstanceId,
    readinessMap,
    anyCanEnterWorkbench,
    hostActionsAvailable,
    recheckInstance,
    openDocs,
  } = useProviderInstances();

  const builtinEntries = grouped.builtin;
  const [selectedId, setSelectedId] = useState<string>(activeInstanceId);

  const selectedEntry =
    builtinEntries.find((entry) => entry.instance.id === selectedId) ??
    builtinEntries[0];
  const isAntigravity = selectedEntry?.instance.providerKind === "antigravity";

  const guidance = useProviderCliGuidance({
    providerKind: selectedEntry?.instance.providerKind ?? "claude",
    readiness: selectedEntry?.readiness ?? CHECKING_READINESS,
  });

  const agyAuth = useAntigravityAuth({
    instanceId: selectedEntry?.instance.id ?? "antigravity",
    enabled: Boolean(isAntigravity),
    onAuthChanged: (id) => {
      void recheckInstance(id);
    },
  });
  const agyAuthMethod =
    selectedEntry?.instance.config.providerKind === "antigravity"
      ? selectedEntry.instance.config.authMethod
      : "oauth-personal";
  const agyAuthenticated =
    selectedEntry?.readiness.auth?.status === "authenticated";
  const agyController = {
    phase: agyAuth.phase,
    isLoginInProgress: agyAuth.isLoginInProgress,
    authUrl: agyAuth.authUrl,
    hint: agyAuth.hint,
    error: agyAuth.error,
    isLoggingOut: agyAuth.isLoggingOut,
    refreshedModelCount: agyAuth.refreshedModelCount,
    startLogin: () => void agyAuth.startLogin(),
    cancelLogin: () => void agyAuth.cancelLogin(),
    logout: () => void agyAuth.logout(),
  };

  const selectedName = selectedEntry ? t(selectedEntry.meta.nameKey) : "";
  const guidanceSetupRequest = selectedEntry
    ? buildGuidanceSetupRequest({
        active: selectedEntry,
        guidance: guidance.guidance,
        providerName: selectedName,
        hostActionsAvailable,
        onExitRecheck: () => recheckInstance(selectedEntry.instance.id),
      })
    : null;
  const loginSetupRequest = selectedEntry
    ? buildLoginSetupRequest({
        active: selectedEntry,
        providerName: selectedName,
        hostActionsAvailable,
        onExitRecheck: () => recheckInstance(selectedEntry.instance.id),
      })
    : null;

  // Atomically persists the chosen ready instance and dismisses onboarding in a single settings write.
  const handleEnterWorkbench = async () => {
    const chosen =
      selectedEntry &&
      readinessMap[selectedEntry.instance.id]?.canEnterWorkbench
        ? selectedEntry.instance.id
        : activeInstanceId;
    await completeOnboarding(chosen);
  };

  return (
    <div
      data-testid="onboarding-view"
      className="relative flex min-h-0 flex-1 flex-col items-center overflow-x-hidden overflow-y-auto px-6 py-8"
    >
      <div className="@container relative z-10 my-auto flex w-full max-w-3xl flex-col gap-6">
        <div className="relative flex flex-col gap-1.5 text-center">
          <h1 className="relative z-10 text-2xl font-semibold tracking-tight text-foreground">
            {t("onboarding.title")}
          </h1>
          <p className="relative z-10 text-sm text-muted-foreground">
            {t("onboarding.description")}
          </p>
        </div>

        {/* 5 built-in first-class providers selector grid */}
        <div
          data-testid="onboarding-provider-grid"
          className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 @2xl:grid-cols-5"
        >
          {builtinEntries.map((entry) => {
            const badge = readinessBadgeSpec(entry.readiness.kind);
            const isSelected = selectedEntry?.instance.id === entry.instance.id;
            return (
              <Pressable
                key={entry.instance.id}
                type="button"
                data-testid={`onboarding-provider-card-${entry.instance.id}`}
                aria-pressed={isSelected}
                onClick={() => setSelectedId(entry.instance.id)}
                className={cn(
                  "flex min-w-0 flex-col gap-2 rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  isSelected
                    ? "border-primary bg-selected"
                    : "border-border bg-card hover:border-border-hover hover:bg-surface-hover",
                )}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <AgentBrandIcon
                    name={t(entry.meta.shortNameKey)}
                    iconUrl={null}
                    origin="builtin"
                    providerKind={entry.instance.providerKind}
                    size="sm"
                  />
                  <span className="truncate text-sm font-medium text-foreground">
                    {t(entry.meta.shortNameKey)}
                  </span>
                </div>

                <p className="line-clamp-1 text-xs text-muted-foreground">
                  {t(entry.meta.subtitleKey)}
                </p>

                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  {entry.isProbing ? (
                    <AppSpinner className="size-3 shrink-0" />
                  ) : (
                    <span
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        badge.dotClass,
                      )}
                    />
                  )}
                  <span className="truncate">{t(badge.labelKey)}</span>
                </div>
              </Pressable>
            );
          })}
        </div>

        {/* Selected agent status and sign-in summary with the one relevant fix action */}
        {selectedEntry && (
          <div className="flex flex-col gap-3">
            <div className="@container flex flex-col divide-y divide-border-subtle rounded-xl border border-border bg-card">
              <ProviderStatusLine
                active={selectedEntry}
                hostActionsAvailable={hostActionsAvailable}
                guidance={guidance.guidance}
                latestVersion={guidance.latestVersion}
                onRecheck={() =>
                  void recheckInstance(selectedEntry.instance.id)
                }
                onOpenDocs={() =>
                  void openDocs(selectedEntry.instance.providerKind)
                }
                onRunGuidance={
                  guidanceSetupRequest
                    ? () => launchSetupTerminal(guidanceSetupRequest)
                    : undefined
                }
              />
              {selectedEntry.readiness.cliAvailable && (
                <ProviderLoginLine
                  active={selectedEntry}
                  onRunLogin={
                    loginSetupRequest
                      ? () => launchSetupTerminal(loginSetupRequest)
                      : undefined
                  }
                  action={
                    isAntigravity ? (
                      <AntigravityLoginButtons
                        authMethod={agyAuthMethod}
                        authenticated={agyAuthenticated}
                        controller={agyController}
                      />
                    ) : undefined
                  }
                >
                  {isAntigravity ? (
                    <AntigravityLoginStatus controller={agyController} />
                  ) : undefined}
                </ProviderLoginLine>
              )}
            </div>

            <div className="flex flex-wrap justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="onboarding-open-proxy-settings-button"
                onClick={() => {
                  const nav = useNavigationStore.getState();
                  nav.setSettingsSection("general");
                  nav.setActiveView("settings");
                }}
              >
                <Globe data-icon="inline-start" />
                {t("onboarding.configureProxy")}
              </Button>

              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="onboarding-open-settings-button"
                onClick={() => openProviderSettings(selectedEntry.instance.id)}
              >
                <Settings data-icon="inline-start" />
                {t("onboarding.configureInSettings")}
              </Button>
            </div>
          </div>
        )}

        {anyCanEnterWorkbench && (
          <OnboardingRepositoryCard disabled={!hostActionsAvailable} />
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <Button
            type="button"
            variant="ghost"
            onClick={() => void completeOnboarding()}
            className="text-muted-foreground"
          >
            {t("onboarding.skipForNow")}
          </Button>

          <Button
            type="button"
            data-testid="onboarding-enter-workbench"
            disabled={!anyCanEnterWorkbench}
            onClick={() => void handleEnterWorkbench()}
          >
            <span>{t("onboarding.enterWorkbench")}</span>
            <ArrowRight data-icon="inline-end" />
          </Button>
        </div>
      </div>
    </div>
  );
}
