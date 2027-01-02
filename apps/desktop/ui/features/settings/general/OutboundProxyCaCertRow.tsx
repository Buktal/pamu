/**
 * Renders the optional enterprise custom `.pem` root CA certificate row inside the
 * Settings -> General -> Network proxy card. Supports typing, native file selection,
 * validation feedback, and clearing without disrupting active proxy settings.
 */

import { cn } from "cn";
import { AlertTriangle, Check, ShieldCheck } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { pickCaCertificate } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
} from "@/components/FormField";
import {
  matchesSettingsRowSearch,
  SettingsRow,
} from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { extractErrorMessage } from "@/i18n";
import { isImeComposing } from "@/lib/shortcuts";
import { appToast, useNavigationStore, useSettingsStore } from "@/state";
import { normalizePathInput } from "@/state/settings/desktopSettingsModel";
import { buildCustomCaCertSavePayload } from "./outboundProxySetting";

type CaCertNotice = "saved" | "cleared" | null;

// Renders inline validation errors or post-save/clear confirmation below the CA certificate row.
function CaCertRowFeedback({
  error,
  notice,
}: {
  error: string | null;
  notice: CaCertNotice;
}) {
  const { t } = useTranslation();
  if (error === null && notice === null) return null;
  return (
    <div className="flex flex-col gap-2 px-4 pb-3">
      {error && (
        <StatusAlert
          tone="destructive"
          data-testid="outbound-proxy-ca-cert-error"
          icon={<AlertTriangle />}
          description={error}
        />
      )}
      {notice && !error && (
        <p
          data-testid="outbound-proxy-ca-cert-saved-notice"
          role="status"
          className="inline-flex items-center gap-1.5 text-sm text-success-surface-foreground"
        >
          <Check className="size-3.5 shrink-0" />
          <span>
            {notice === "saved"
              ? t("settings.general.outboundProxy.caCertSavedNotice")
              : t("settings.general.outboundProxy.caCertClearedNotice")}
          </span>
        </p>
      )}
    </div>
  );
}

// Renders the custom `.pem` root CA selector row bound to `useSettingsStore.settings.outboundProxy`.
export function OutboundProxyCaCertRow() {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const proxy = useSettingsStore((state) => state.settings.outboundProxy);
  const setOutboundProxy = useSettingsStore((state) => state.setOutboundProxy);

  const savedPath = proxy.customCaCertPath ?? null;
  const [draft, setDraft] = useState(savedPath ?? "");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<CaCertNotice>(null);
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const inputId = useId();

  useEffect(() => {
    setDraft(savedPath ?? "");
  }, [savedPath]);

  const normalizedDraft = normalizePathInput(draft);
  const isDirty = normalizedDraft !== savedPath;
  const busy = saving || picking;
  const canClear = !busy && (savedPath !== null || draft.trim().length > 0);
  const highlighted = matchesSettingsRowSearch(settingsSearch, [
    t("settings.general.outboundProxy.caCertLabel"),
    "ca",
    "cert",
    "certificate",
    "pem",
    "tls",
    "ssl",
    "root",
    "proxy",
    "证书",
    "根证书",
    "企业",
  ]);

  const commitPath = async (nextRaw: string | null) => {
    setError(null);
    setNotice(null);
    const normalized = nextRaw !== null ? normalizePathInput(nextRaw) : null;
    const currentProxy = useSettingsStore.getState().settings.outboundProxy;
    if (
      normalized === null &&
      (currentProxy.customCaCertPath ?? null) === null
    ) {
      setDraft("");
      return;
    }
    setSaving(true);
    const payload = buildCustomCaCertSavePayload(currentProxy, normalized);
    let saveError: unknown = null;
    const ok = await setOutboundProxy(payload, {
      suppressToast: true,
      onError: (err) => {
        saveError = err;
      },
    });
    setSaving(false);
    if (ok) {
      setNotice(payload.customCaCertPath ? "saved" : "cleared");
    } else {
      setError(
        extractErrorMessage(saveError) ??
          t("settings.general.outboundProxy.errorCaCertApplyFailed"),
      );
    }
  };

  const handleBrowse = async () => {
    setPicking(true);
    setError(null);
    setNotice(null);
    try {
      const picked = await pickCaCertificate();
      if (picked) {
        setDraft(picked);
      }
    } catch (pickError) {
      appToast.errorFromUnknown(pickError, "errors.pickExecutableFailed");
    } finally {
      setPicking(false);
    }
  };

  const handleClear = async () => {
    if (savedPath === null) {
      setDraft("");
      setError(null);
      setNotice(null);
      return;
    }
    await commitPath(null);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "Enter" && isDirty && !busy) {
      event.preventDefault();
      void commitPath(draft);
    }
  };

  return (
    <div
      data-testid="outbound-proxy-ca-cert-row"
      data-highlighted={highlighted ? "true" : undefined}
      className={cn("transition-colors", highlighted && "bg-selected")}
    >
      <SettingsRow
        label={
          <label htmlFor={inputId}>
            {t("settings.general.outboundProxy.caCertLabel")}
          </label>
        }
        description={t("settings.general.outboundProxy.caCertDescription")}
        controlWidth="auto"
        control={
          <div className="flex w-full max-w-80 min-w-0 flex-col gap-2 sm:w-80">
            <AppInputGroup
              className={cn(
                "h-8 w-full rounded-lg border-input-border bg-input",
                error && "border-destructive",
              )}
            >
              <InputGroupAddon align="inline-start">
                <ShieldCheck
                  aria-hidden="true"
                  className="size-4 shrink-0 text-subtle-foreground"
                />
              </InputGroupAddon>
              <AppInputGroupInput
                id={inputId}
                data-testid="outbound-proxy-ca-cert-input"
                type="text"
                disabled={busy}
                value={draft}
                title={draft || undefined}
                aria-invalid={error !== null}
                onChange={(event) => {
                  setDraft(event.target.value);
                  setError(null);
                  setNotice(null);
                }}
                onKeyDown={handleKeyDown}
                placeholder={t(
                  "settings.general.outboundProxy.caCertPlaceholder",
                )}
                className="h-8 min-w-0 flex-1 font-mono text-sm text-foreground placeholder:text-subtle-foreground"
              />
            </AppInputGroup>

            <div className="flex items-center justify-end gap-2">
              {canClear && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="outbound-proxy-ca-cert-clear"
                  disabled={busy}
                  onClick={() => void handleClear()}
                  className="mr-auto text-muted-foreground"
                >
                  {t("settings.general.outboundProxy.caCertClearAction")}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="outbound-proxy-ca-cert-browse"
                disabled={busy}
                onClick={() => void handleBrowse()}
              >
                {t("settings.general.outboundProxy.caCertBrowseAction")}
              </Button>
              <Button
                type="button"
                variant={isDirty ? "default" : "outline"}
                size="sm"
                data-testid="outbound-proxy-ca-cert-save"
                disabled={!isDirty || busy}
                onClick={() => void commitPath(draft)}
              >
                {saving && <AppSpinner data-icon="inline-start" />}
                {t("settings.general.outboundProxy.saveAction")}
              </Button>
            </div>
          </div>
        }
      />

      <CaCertRowFeedback error={error} notice={notice} />
    </div>
  );
}
