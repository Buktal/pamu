/**
 * Renders the Global Outbound Proxy setting row inside Settings -> General.
 * Supports system proxy, direct (no proxy), and custom HTTP/HTTPS/SOCKS5 proxy URL + NO_PROXY list.
 * Mirrors Rust proxy URL validation rules defined in `core/adapters/support/src/http.rs`.
 */

import type { OutboundProxyMode } from "@pamu/contracts";
import { cn } from "cn";
import { AlertTriangle, Check } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppSelect,
  FieldContent,
  FormField,
  FormFieldDescription,
  FormFieldLabel,
} from "@/components/FormField";
import { matchesSettingsRowSearch } from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/shortcuts";
import { useNavigationStore, useSettingsStore } from "@/state";

const ALLOWED_PROXY_SCHEMES = ["http:", "https:", "socks5:", "socks5h:"];

// Validates a custom outbound proxy URL at the UI boundary mirroring Rust OutboundProxySettings.
export function isValidCustomProxyUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      ALLOWED_PROXY_SCHEMES.includes(parsed.protocol) &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

// Builds a safe outbound proxy update payload, scrubbing invalid custom URLs when switching to system or direct.
export function buildOutboundProxySavePayload(params: {
  nextMode: OutboundProxyMode;
  draftCustomUrl: string;
  draftNoProxy: string;
  persistedCustomUrl: string | null;
}): {
  mode: OutboundProxyMode;
  customUrl: string | null;
  noProxy: string | null;
} {
  const noProxy = params.draftNoProxy.trim() || null;
  if (params.nextMode === "custom") {
    return {
      mode: "custom",
      customUrl: params.draftCustomUrl.trim() || null,
      noProxy,
    };
  }
  const trimmedDraftUrl = params.draftCustomUrl.trim();
  const customUrl = isValidCustomProxyUrl(trimmedDraftUrl)
    ? trimmedDraftUrl
    : params.persistedCustomUrl &&
        isValidCustomProxyUrl(params.persistedCustomUrl)
      ? params.persistedCustomUrl
      : null;
  return {
    mode: params.nextMode,
    customUrl,
    noProxy,
  };
}

// Settings row allowing immediate outbound proxy policy selection and custom proxy URL persistence.
export function OutboundProxySettingRow() {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const proxy = useSettingsStore((state) => state.settings.outboundProxy);
  const setOutboundProxy = useSettingsStore((state) => state.setOutboundProxy);

  const [mode, setMode] = useState<OutboundProxyMode>(proxy.mode);
  const [customUrl, setCustomUrl] = useState(proxy.customUrl ?? "");
  const [noProxy, setNoProxy] = useState(proxy.noProxy ?? "");
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const [saving, setSaving] = useState(false);

  const urlInputId = useId();
  const noProxyInputId = useId();
  const isDirty =
    mode !== proxy.mode ||
    customUrl.trim() !== (proxy.customUrl ?? "").trim() ||
    noProxy.trim() !== (proxy.noProxy ?? "").trim();

  useEffect(() => {
    setMode(proxy.mode);
    setCustomUrl(proxy.customUrl ?? "");
    setNoProxy(proxy.noProxy ?? "");
  }, [proxy.mode, proxy.customUrl, proxy.noProxy]);

  // Persists one validated proxy update and rolls local drafts back to stored settings on rejection.
  const persistProxyUpdate = async (
    payload: ReturnType<typeof buildOutboundProxySavePayload>,
  ) => {
    setSaving(true);
    const ok = await setOutboundProxy(payload);
    setSaving(false);
    if (ok) {
      setSavedNotice(true);
    } else {
      const persisted = useSettingsStore.getState().settings.outboundProxy;
      setMode(persisted.mode);
      setCustomUrl(persisted.customUrl ?? "");
      setNoProxy(persisted.noProxy ?? "");
    }
  };

  const handleModeChange = async (nextMode: OutboundProxyMode) => {
    setMode(nextMode);
    setError(null);
    setSavedNotice(false);
    if (nextMode !== "custom") {
      await persistProxyUpdate(
        buildOutboundProxySavePayload({
          nextMode,
          draftCustomUrl: customUrl,
          draftNoProxy: noProxy,
          persistedCustomUrl: proxy.customUrl,
        }),
      );
    }
  };

  const handleSaveCustom = async () => {
    setError(null);
    setSavedNotice(false);
    if (mode === "custom" && !isValidCustomProxyUrl(customUrl)) {
      setError(t("settings.general.outboundProxy.errorInvalidUrl"));
      return;
    }
    await persistProxyUpdate(
      buildOutboundProxySavePayload({
        nextMode: mode,
        draftCustomUrl: customUrl,
        draftNoProxy: noProxy,
        persistedCustomUrl: proxy.customUrl,
      }),
    );
  };

  const modeOptions = [
    {
      value: "system" as const,
      label: t("settings.general.outboundProxy.modeSystem"),
    },
    {
      value: "direct" as const,
      label: t("settings.general.outboundProxy.modeDirect"),
    },
    {
      value: "custom" as const,
      label: t("settings.general.outboundProxy.modeCustom"),
    },
  ];

  const highlighted = matchesSettingsRowSearch(settingsSearch, [
    t("settings.general.outboundProxy.label"),
    "proxy",
    "network",
    "http",
    "socks5",
    "代理",
    "网络",
  ]);

  return (
    <FormField
      orientation="vertical"
      data-testid="outbound-proxy-setting-row"
      data-highlighted={highlighted ? "true" : undefined}
      className={cn(
        "gap-2.5 px-4 py-3 transition-colors",
        highlighted && "bg-selected",
      )}
    >
      <div className="grid grid-cols-1 items-center gap-4 sm:grid-cols-[minmax(0,1fr)_192px]">
        <FieldContent>
          <FormFieldLabel htmlFor={mode === "custom" ? urlInputId : undefined}>
            {t("settings.general.outboundProxy.label")}
          </FormFieldLabel>
          <FormFieldDescription>
            {t("settings.general.outboundProxy.description")}
          </FormFieldDescription>
        </FieldContent>

        <div className="flex w-full items-center justify-end">
          <AppSelect
            value={mode}
            onValueChange={(next) => void handleModeChange(next)}
            options={modeOptions}
            ariaLabel={t("settings.general.outboundProxy.label")}
            testId="outbound-proxy-mode-select"
          />
        </div>
      </div>

      {mode === "custom" && (
        <div className="flex flex-wrap items-end gap-2">
          <div className="grid min-w-0 flex-1 grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label
                htmlFor={urlInputId}
                className="text-sm text-subtle-foreground"
              >
                {t("settings.general.outboundProxy.urlLabel")}
              </label>
              <Input
                id={urlInputId}
                data-testid="outbound-proxy-url-input"
                value={customUrl}
                onChange={(event) => {
                  setCustomUrl(event.target.value);
                  setError(null);
                  setSavedNotice(false);
                }}
                onKeyDown={(event) => {
                  if (isImeComposing(event.nativeEvent)) return;
                  if (event.key === "Enter" && isDirty && !saving) {
                    event.preventDefault();
                    void handleSaveCustom();
                  }
                }}
                placeholder={t("settings.general.outboundProxy.urlPlaceholder")}
                className="h-8 bg-input font-mono text-sm"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label
                htmlFor={noProxyInputId}
                className="text-sm text-subtle-foreground"
              >
                {t("settings.general.outboundProxy.noProxyLabel")}
              </label>
              <Input
                id={noProxyInputId}
                data-testid="outbound-proxy-noproxy-input"
                value={noProxy}
                onChange={(event) => {
                  setNoProxy(event.target.value);
                  setSavedNotice(false);
                }}
                onKeyDown={(event) => {
                  if (isImeComposing(event.nativeEvent)) return;
                  if (event.key === "Enter" && isDirty && !saving) {
                    event.preventDefault();
                    void handleSaveCustom();
                  }
                }}
                placeholder={t(
                  "settings.general.outboundProxy.noProxyPlaceholder",
                )}
                className="h-8 bg-input font-mono text-sm"
              />
            </div>
          </div>

          {isDirty && (
            <Button
              type="button"
              variant="default"
              size="default"
              data-testid="outbound-proxy-save-button"
              disabled={saving}
              onClick={() => void handleSaveCustom()}
            >
              {t("settings.general.outboundProxy.saveAction")}
            </Button>
          )}
        </div>
      )}

      {error && (
        <StatusAlert
          tone="destructive"
          data-testid="outbound-proxy-error"
          icon={<AlertTriangle />}
          description={error}
        />
      )}

      {savedNotice && !error && (
        <p
          data-testid="outbound-proxy-saved-notice"
          role="status"
          className="inline-flex items-center gap-1.5 text-sm text-success-surface-foreground"
        >
          <Check className="size-3.5 shrink-0" />
          <span>{t("settings.general.outboundProxy.savedNotice")}</span>
        </p>
      )}
    </FormField>
  );
}
