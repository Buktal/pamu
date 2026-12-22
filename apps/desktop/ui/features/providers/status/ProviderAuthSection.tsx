/**
 * Section 2 of the Provider Instance detail panel: account authentication status and actions.
 * Supports Google Antigravity's 4 authentication methods, in-app OAuth login/cancel/logout,
 * OAuth URL open/copy fallback, zero-echo API key editing via `SecretField`, and explicit model refresh.
 */

import type { AntigravityAuthMethod } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  LogIn,
  LogOut,
  RefreshCw,
  Square,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { Button, Pressable } from "@/components/Button";
import { FormField, FormFieldLabel } from "@/components/FormField";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge, type StatusBadgeTone } from "@/components/StatusBadge";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import {
  SecretField,
  type SecretFieldDraft,
} from "@/features/providers/config/SecretField";
import type { SimpleTranslateFn, TranslationKey } from "@/i18n";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { appToast } from "@/state";
import type { AntigravityLoginPhase } from "./useAntigravityAuth";
import type { ProviderInstanceState } from "./useProviderInstances";

const ANTIGRAVITY_AUTH_METHODS: readonly {
  id: AntigravityAuthMethod;
  labelKey: TranslationKey;
}[] = [
  { id: "oauth-personal", labelKey: "provider.agyAuthOauthPersonal" },
  { id: "oauth-business", labelKey: "provider.agyAuthOauthBusiness" },
  { id: "gemini-api-key", labelKey: "provider.agyAuthGeminiApiKey" },
  { id: "agent-platform", labelKey: "provider.agyAuthAgentPlatform" },
];

export interface AntigravityAuthControllerView {
  phase: AntigravityLoginPhase;
  isLoginInProgress: boolean;
  authUrl: string | null;
  hint: string | null;
  error: string | null;
  isLoggingOut: boolean;
  isRefreshingModels: boolean;
  refreshedModelCount: number | null;
  startLogin: () => void;
  cancelLogin: () => void;
  logout: () => void;
  refreshModels: () => void;
}

export interface ProviderAuthSectionProps {
  active: ProviderInstanceState;
  authMethod: AntigravityAuthMethod;
  apiKey: SecretFieldDraft;
  gcpProject: string;
  gcpLocation: string;
  onAuthMethodChange: (method: AntigravityAuthMethod) => void;
  onApiKeyChange: (next: SecretFieldDraft) => void;
  onGcpProjectChange: (value: string) => void;
  onGcpLocationChange: (value: string) => void;
  /** Cohesive live OAuth & model-refresh controller state for Antigravity instances. */
  antigravityAuth: AntigravityAuthControllerView;
}

// Formats account authentication status summary and semantic badge tone cleanly across all drivers.
function summarizeAuth(
  active: ProviderInstanceState,
  t: SimpleTranslateFn,
): {
  dotClass: string;
  tone: StatusBadgeTone;
  title: string;
  detail: string;
} {
  const { readiness, meta } = active;
  if (!readiness.cliAvailable) {
    return {
      dotClass: "bg-subtle-foreground",
      tone: "neutral",
      title: t("provider.authWaitingCli"),
      detail: t("provider.authWaitingCliHint"),
    };
  }
  if (readiness.auth?.status === "authenticated") {
    const parts = [readiness.auth.label, readiness.auth.account].filter(
      Boolean,
    );
    return {
      dotClass: "bg-success",
      tone: "success",
      title: t("provider.authAuthenticated"),
      detail:
        parts.length > 0
          ? parts.join(" · ")
          : t("provider.authAuthenticatedFallback"),
    };
  }
  if (readiness.auth?.status === "unauthenticated") {
    return {
      dotClass: "bg-warning",
      tone: "warning",
      title: t("provider.authUnauthenticated"),
      detail: readiness.auth.detail ?? t("provider.authUnauthenticatedHint"),
    };
  }
  return {
    dotClass: "bg-warning",
    tone: "warning",
    title: t("provider.authUnknown"),
    detail: readiness.auth?.detail ?? t(meta.authUnknownHintKey),
  };
}

// Renders authentication status, Antigravity 4-method interactive auth & model refresh, or CLI login guidance.
export function ProviderAuthSection({
  active,
  authMethod,
  apiKey,
  gcpProject,
  gcpLocation,
  onAuthMethodChange,
  onApiKeyChange,
  onGcpProjectChange,
  onGcpLocationChange,
  antigravityAuth,
}: ProviderAuthSectionProps) {
  const {
    phase: agyPhase,
    isLoginInProgress: agyLoginInProgress,
    authUrl: agyAuthUrl,
    hint: agyHint,
    error: agyError,
    isLoggingOut: agyLoggingOut,
    isRefreshingModels: agyRefreshingModels,
    refreshedModelCount: agyRefreshedModelCount,
    startLogin: onAgyStartLogin,
    cancelLogin: onAgyCancelLogin,
    logout: onAgyLogout,
    refreshModels: onAgyRefreshModels,
  } = antigravityAuth;
  const { t } = useTranslation();
  const [copiedCmd, copyCmd] = useCopyFeedback();
  const [copiedUrl, copyUrl] = useCopyFeedback();
  const summary = summarizeAuth(active, t);
  const isAntigravity = active.instance.providerKind === "antigravity";
  const isOauthMethod =
    authMethod === "oauth-personal" || authMethod === "oauth-business";
  const needsApiKey =
    authMethod === "gemini-api-key" || authMethod === "agent-platform";
  const needsGcpFields =
    authMethod === "oauth-business" || authMethod === "agent-platform";

  return (
    <div
      data-testid="provider-auth-section"
      className="flex flex-col gap-3.5 rounded-xl border border-border-subtle bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 text-base font-medium text-foreground">
          <KeyRound className="size-4 text-muted-foreground" />
          <span>{t("provider.authCardTitle")}</span>
        </span>
        <StatusBadge tone={summary.tone} shape="pill" className="gap-1.5 py-1">
          <span className={cn("size-1.5 rounded-full", summary.dotClass)} />
          <span>{summary.title}</span>
        </StatusBadge>
      </div>

      <p className="text-xs text-muted-foreground">{summary.detail}</p>

      {isAntigravity ? (
        <div className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-panel p-3">
          {/* 4-method selector */}
          <FormField>
            <FormFieldLabel className="text-xs text-muted-foreground">
              {t("provider.agyAuthMethodLabel")}
            </FormFieldLabel>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {ANTIGRAVITY_AUTH_METHODS.map((option) => {
                const selected = authMethod === option.id;
                return (
                  <Pressable
                    key={option.id}
                    type="button"
                    data-testid={`agy-auth-method-${option.id}`}
                    aria-pressed={selected}
                    onClick={() => onAuthMethodChange(option.id)}
                    className={cn(
                      "flex items-center justify-between rounded-lg border px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      selected
                        ? "border-border-hover bg-selected font-medium text-foreground"
                        : "border-border-subtle bg-card text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                    )}
                  >
                    <span className="truncate">{t(option.labelKey)}</span>
                    {selected && <Check className="size-3.5 shrink-0" />}
                  </Pressable>
                );
              })}
            </div>
          </FormField>

          {/* Conditional GCP project & location for oauth-business and agent-platform */}
          {needsGcpFields && (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <FormField>
                <FormFieldLabel
                  htmlFor="agy-gcp-project"
                  className="text-xs text-muted-foreground"
                >
                  {t("provider.agyGcpProjectLabel")}
                </FormFieldLabel>
                <Input
                  id="agy-gcp-project"
                  data-testid="agy-gcp-project-input"
                  type="text"
                  value={gcpProject}
                  onChange={(e) => onGcpProjectChange(e.target.value)}
                  placeholder={t("provider.agyGcpProjectPlaceholder")}
                  className="h-8 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
                />
              </FormField>
              <FormField>
                <FormFieldLabel
                  htmlFor="agy-gcp-location"
                  className="text-xs text-muted-foreground"
                >
                  {t("provider.agyGcpLocationLabel")}
                </FormFieldLabel>
                <Input
                  id="agy-gcp-location"
                  data-testid="agy-gcp-location-input"
                  type="text"
                  value={gcpLocation}
                  onChange={(e) => onGcpLocationChange(e.target.value)}
                  placeholder={t("provider.agyGcpLocationPlaceholder")}
                  className="h-8 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
                />
              </FormField>
            </div>
          )}

          {/* Conditional masked API key field (zero plaintext echo) */}
          {needsApiKey && (
            <SecretField
              id="agy-apikey"
              label={t("provider.agyApiKeyLabel")}
              draft={apiKey}
              maskedBadgeTestId="agy-apikey-masked-badge"
              replaceTestId="agy-apikey-replace"
              clearTestId="agy-apikey-clear"
              inputTestId="agy-apikey-input"
              onChange={onApiKeyChange}
            />
          )}

          {/* In-app OAuth login / cancel / logout + explicit Refresh Models controls */}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {isOauthMethod &&
              (agyLoginInProgress ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="agy-cancel-login-button"
                  onClick={onAgyCancelLogin}
                >
                  <Square data-icon="inline-start" className="fill-current" />
                  {t("provider.agyCancelLogin")}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  data-testid="agy-login-button"
                  onClick={onAgyStartLogin}
                >
                  <LogIn data-icon="inline-start" />
                  {t("provider.agySignIn")}
                </Button>
              ))}

            {isOauthMethod && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="agy-logout-button"
                disabled={agyLoggingOut || agyLoginInProgress}
                onClick={onAgyLogout}
              >
                {agyLoggingOut ? (
                  <Spinner data-icon="inline-start" />
                ) : (
                  <LogOut data-icon="inline-start" />
                )}
                {t("provider.agySignOut")}
              </Button>
            )}

            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="agy-refresh-models-button"
              disabled={agyRefreshingModels}
              onClick={onAgyRefreshModels}
            >
              {agyRefreshingModels ? (
                <Spinner data-icon="inline-start" />
              ) : (
                <RefreshCw data-icon="inline-start" />
              )}
              {t("provider.agyRefreshModels")}
            </Button>

            {agyRefreshedModelCount !== null && (
              <StatusBadge
                tone="neutral"
                data-testid="agy-refreshed-models-count"
              >
                {t("provider.agyModelsRefreshed", {
                  count: agyRefreshedModelCount,
                })}
              </StatusBadge>
            )}
          </div>

          {/* Live OAuth status, fallback URL copy/open, and error messages */}
          {agyAuthUrl && (
            <StatusAlert
              tone="info"
              density="compact"
              data-testid="agy-auth-url-box"
              title={t("provider.agyAuthUrlHint")}
              className="flex-col items-stretch"
            >
              <div className="mt-1 flex items-center gap-1.5 rounded-md border border-border-subtle bg-card px-2 py-1 text-foreground">
                <code className="min-w-0 flex-1 truncate font-mono text-xs">
                  {agyAuthUrl}
                </code>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("provider.copyAuthUrl")}
                  onClick={() => void copyUrl(agyAuthUrl)}
                >
                  {copiedUrl ? <Check className="text-success" /> : <Copy />}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("provider.openAuthUrl")}
                  onClick={() => {
                    void openExternalUrl(agyAuthUrl).catch((error) => {
                      appToast.errorFromUnknown(error, "errors.openDocsFailed");
                    });
                  }}
                >
                  <ExternalLink />
                </Button>
              </div>
            </StatusAlert>
          )}

          {agyHint && (
            <p className="text-xs text-muted-foreground">{agyHint}</p>
          )}
          {agyPhase === "completed" && (
            <StatusAlert
              tone="success"
              density="compact"
              data-testid="agy-login-completed"
              description={t("provider.agyLoginCompleted")}
            />
          )}
          {agyPhase === "cancelled" && (
            <StatusAlert
              tone="neutral"
              density="compact"
              data-testid="agy-login-cancelled"
              description={t("provider.agyLoginCancelled")}
            />
          )}
          {agyError && (
            <StatusAlert
              tone="destructive"
              density="compact"
              icon={<AlertCircle />}
              description={agyError}
            />
          )}
        </div>
      ) : (
        active.meta.loginCommand && (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-panel px-3 py-2">
              <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                {active.meta.loginCommand.command}
              </code>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={
                  copiedCmd
                    ? t("provider.copied")
                    : t(active.meta.loginCommand.labelKey)
                }
                onClick={() => {
                  if (active.meta.loginCommand) {
                    void copyCmd(active.meta.loginCommand.command);
                  }
                }}
                className="shrink-0 text-muted-foreground"
              >
                {copiedCmd ? <Check className="text-success" /> : <Copy />}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {t(active.meta.loginHintKey)}
            </p>
          </div>
        )
      )}
    </div>
  );
}
