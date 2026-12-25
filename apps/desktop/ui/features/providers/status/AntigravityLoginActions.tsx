/**
 * Inline Google Antigravity sign-in controls split into two slots for `ProviderLoginLine`:
 * right-aligned action buttons (`AntigravityLoginButtons`) so signed-in/idle states stay one line,
 * and conditional follow-up details (`AntigravityLoginStatus`) for OAuth fallback URLs or outcomes.
 */

import type { AntigravityAuthMethod } from "@pamu/contracts";
import type { TFunction } from "i18next";
import { ExternalLink, LogIn, LogOut, RefreshCw, Square } from "lucide-react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { appToast } from "@/state";
import { ProviderCommandLine } from "./ProviderCommandLine";
import type { AntigravityLoginPhase } from "./useAntigravityAuth";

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

export interface AntigravityLoginProps {
  authMethod: AntigravityAuthMethod;
  authenticated: boolean;
  controller: AntigravityAuthControllerView;
}

// Resolves the single most relevant outcome message for the current login phase.
function resolveOutcomeMessage(
  controller: AntigravityAuthControllerView,
  t: TFunction,
): { text: string; testId?: string; error?: boolean } | null {
  if (controller.error) return { text: controller.error, error: true };
  if (controller.phase === "completed") {
    return {
      text: t("provider.agyLoginCompleted"),
      testId: "agy-login-completed",
    };
  }
  if (controller.phase === "cancelled") {
    return {
      text: t("provider.agyLoginCancelled"),
      testId: "agy-login-cancelled",
    };
  }
  if (controller.refreshedModelCount !== null) {
    return {
      text: t("provider.agyModelsRefreshed", {
        count: controller.refreshedModelCount,
      }),
      testId: "agy-refreshed-models-count",
    };
  }
  return controller.hint ? { text: controller.hint } : null;
}

// Renders the right-aligned Antigravity sign-in, sign-out, and refresh-models actions on the login line.
export function AntigravityLoginButtons({
  authMethod,
  authenticated,
  controller,
}: AntigravityLoginProps) {
  const { t } = useTranslation();
  const isOauth =
    authMethod === "oauth-personal" || authMethod === "oauth-business";

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="agy-refresh-models-button"
        disabled={controller.isRefreshingModels}
        onClick={controller.refreshModels}
      >
        {controller.isRefreshingModels ? (
          <AppSpinner data-icon="inline-start" />
        ) : (
          <RefreshCw data-icon="inline-start" />
        )}
        {t("provider.agyRefreshModels")}
      </Button>
      {isOauth &&
        (controller.isLoginInProgress ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="agy-cancel-login-button"
            onClick={controller.cancelLogin}
          >
            <Square data-icon="inline-start" className="fill-current" />
            {t("provider.agyCancelLogin")}
          </Button>
        ) : authenticated ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="agy-logout-button"
            disabled={controller.isLoggingOut}
            onClick={controller.logout}
          >
            {controller.isLoggingOut ? (
              <AppSpinner data-icon="inline-start" />
            ) : (
              <LogOut data-icon="inline-start" />
            )}
            {t("provider.agySignOut")}
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="agy-login-button"
            onClick={controller.startLogin}
          >
            <LogIn data-icon="inline-start" />
            {t("provider.agySignIn")}
          </Button>
        ))}
    </>
  );
}

// Renders conditional Antigravity follow-ups (fallback OAuth URL, API key hint, or outcome message).
export function AntigravityLoginStatus({
  authMethod,
  authenticated,
  controller,
}: AntigravityLoginProps) {
  const { t } = useTranslation();
  const isOauth =
    authMethod === "oauth-personal" || authMethod === "oauth-business";
  const outcome = resolveOutcomeMessage(controller, t);
  const showApiKeyHint = !isOauth && !authenticated;

  if (!showApiKeyHint && !controller.authUrl && !outcome) return null;

  return (
    <div className="flex flex-col gap-2">
      {showApiKeyHint && (
        <p className="text-sm text-muted-foreground">
          {t("provider.agyApiKeyLoginHint")}
        </p>
      )}
      {controller.authUrl && (
        <div data-testid="agy-auth-url-box" className="flex flex-col gap-1.5">
          <span className="text-sm text-muted-foreground">
            {t("provider.agyAuthUrlHint")}
          </span>
          <div className="flex items-center gap-1">
            <div className="min-w-0 flex-1">
              <ProviderCommandLine
                command={controller.authUrl}
                testIdPrefix="agy-auth-url"
                copyLabel={t("provider.copyAuthUrl")}
              />
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("provider.openAuthUrl")}
              onClick={() => {
                const url = controller.authUrl;
                if (!url) return;
                void openExternalUrl(url).catch((error) => {
                  appToast.errorFromUnknown(error, "errors.openDocsFailed");
                });
              }}
            >
              <ExternalLink />
            </Button>
          </div>
        </div>
      )}
      {outcome && (
        <p
          data-testid={outcome.testId}
          className={
            outcome.error
              ? "text-sm text-destructive-surface-foreground"
              : "text-sm text-muted-foreground"
          }
        >
          {outcome.text}
        </p>
      )}
    </div>
  );
}
