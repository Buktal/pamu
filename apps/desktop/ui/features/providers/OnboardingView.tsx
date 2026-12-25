/**
 * First-launch agent onboarding stage inside the floating rounded canvas.
 * Lists the 5 built-in agents with brand icons, subtitles, and live status, shows the selected
 * agent's one-line status and sign-in controls (including Antigravity inline OAuth), and unlocks
 * the workbench once any agent is ready.
 */

import { useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { ArrowRight, Globe, Settings } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { registerWorkspace } from "@/agent/client";
import { pickWorkspaceDirectory } from "@/agent/shell";
import { Button, Pressable } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { BrandWatermark } from "@/components/shell-chrome";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import {
  type TerminalExecutionRootRef,
  useNavigationStore,
  useSettingsStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";
import { AgentBrandIcon } from "./marketplace/AgentBrandIcon";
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
import { useAntigravityAuth } from "./status/useAntigravityAuth";
import { useProviderCliGuidance } from "./status/useProviderCliGuidance";
import {
  useProviderInstances,
  useProviderTerminalRoot,
} from "./status/useProviderInstances";

// Centered first-launch onboarding canvas covering all 5 built-in Coding Agents.
export function OnboardingView() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const terminalRoot = useProviderTerminalRoot();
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

  const builtinDefaults = grouped.builtin.filter(
    (entry) => entry.instance.builtinDefault,
  );
  const [selectedId, setSelectedId] = useState<string>(activeInstanceId);

  const selectedEntry =
    builtinDefaults.find((entry) => entry.instance.id === selectedId) ??
    builtinDefaults[0];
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
    ...agyAuth,
    startLogin: () => void agyAuth.startLogin(),
    cancelLogin: () => void agyAuth.cancelLogin(),
    logout: () => void agyAuth.logout(),
    refreshModels: () => void agyAuth.refreshModels(),
  };

  // Prompts for a workspace folder when onboarding has none yet so CLI commands can still run in-app.
  const handleResolveTerminalRoot =
    async (): Promise<TerminalExecutionRootRef | null> => {
      if (terminalRoot) return terminalRoot;
      const picked = await pickWorkspaceDirectory();
      if (!picked) return null;
      const workspace = await registerWorkspace(picked);
      await queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
      useNavigationStore.getState().selectWorkspace(workspace.id);
      return {
        workspaceId: workspace.id,
        worktreePath: null,
        rootKey: buildExecutionRootKey(workspace.id, null),
      };
    };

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
      className="relative flex min-h-0 flex-1 flex-col items-center overflow-x-hidden overflow-y-auto px-6 py-8 [scrollbar-gutter:stable]"
    >
      <div className="@container relative z-10 my-auto flex w-full max-w-3xl flex-col gap-6">
        <div className="relative flex flex-col gap-1.5 text-center">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-1/2 -mt-8 size-40 -translate-x-1/2 -translate-y-1/2"
          >
            <BrandWatermark className="size-full" />
          </div>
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
          className="grid grid-cols-1 gap-2.5 @md:grid-cols-2 @2xl:grid-cols-5"
        >
          {builtinDefaults.map((entry) => {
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
                terminalRoot={terminalRoot}
                onResolveTerminalRoot={
                  hostActionsAvailable ? handleResolveTerminalRoot : undefined
                }
                onRecheck={() =>
                  void recheckInstance(selectedEntry.instance.id)
                }
                onOpenDocs={() =>
                  void openDocs(selectedEntry.instance.providerKind)
                }
              />
              {selectedEntry.readiness.cliAvailable && (
                <ProviderLoginLine
                  active={selectedEntry}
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
                    <AntigravityLoginStatus
                      authMethod={agyAuthMethod}
                      authenticated={agyAuthenticated}
                      controller={agyController}
                    />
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
