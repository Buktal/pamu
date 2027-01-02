/**
 * Renders the Global Outbound Proxy setting row inside Settings -> General.
 * Supports system proxy, direct (no proxy), and custom HTTP/HTTPS/SOCKS5 proxy URL (`host:port`
 * accepted, credentials stored exclusively via `InstanceSecretStore`) + NO_PROXY list.
 * Mirrors Rust proxy URL validation rules defined in `core/platform/src/http.rs`.
 */

import type {
  OutboundProxyMode,
  OutboundProxySettingsPatch,
} from "@pamu/contracts";
import { cn } from "cn";
import { Check } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AppSelect,
  FieldContent,
  FormField,
  FormFieldDescription,
  FormFieldLabel,
} from "@/components/FormField";
import { matchesSettingsRowSearch } from "@/components/SettingsLayout";
import { useNavigationStore, useSettingsStore } from "@/state";
import { OutboundProxyCustomFields } from "./OutboundProxyCustomFields";
import {
  buildOutboundProxySavePayload,
  isValidCustomProxyUrl,
} from "./outboundProxySetting";

// Settings row allowing immediate outbound proxy policy selection and custom proxy configuration.
export function OutboundProxySettingRow() {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const proxy = useSettingsStore((state) => state.settings.outboundProxy);
  const setOutboundProxy = useSettingsStore((state) => state.setOutboundProxy);

  const [mode, setMode] = useState<OutboundProxyMode>(proxy.mode);
  const [customUrl, setCustomUrl] = useState(proxy.customUrl ?? "");
  const [noProxy, setNoProxy] = useState(proxy.noProxy ?? "");
  const [username, setUsername] = useState(proxy.username ?? "");
  const [password, setPassword] = useState("");
  const [clearPassword, setClearPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const [saving, setSaving] = useState(false);

  const urlInputId = useId();
  const isDirty =
    mode !== proxy.mode ||
    customUrl.trim() !== (proxy.customUrl ?? "").trim() ||
    noProxy.trim() !== (proxy.noProxy ?? "").trim() ||
    username.trim() !== (proxy.username ?? "").trim() ||
    password.length > 0 ||
    clearPassword;

  useEffect(() => {
    setMode(proxy.mode);
    setCustomUrl(proxy.customUrl ?? "");
    setNoProxy(proxy.noProxy ?? "");
    setUsername(proxy.username ?? "");
    setPassword("");
    setClearPassword(false);
  }, [proxy.mode, proxy.customUrl, proxy.noProxy, proxy.username]);

  // Clears a staged password-removal flag if the vaulted password reference disappears externally.
  useEffect(() => {
    if (!proxy.passwordSecretRef) {
      setClearPassword(false);
    }
  }, [proxy.passwordSecretRef]);

  // Persists an outbound proxy settings patch and rolls back local draft state on failure.
  const persistProxyUpdate = async (payload: OutboundProxySettingsPatch) => {
    setSaving(true);
    const ok = await setOutboundProxy(payload);
    setSaving(false);
    if (ok) {
      setPassword("");
      setClearPassword(false);
      setSavedNotice(true);
    } else {
      const persisted = useSettingsStore.getState().settings.outboundProxy;
      setMode(persisted.mode);
      setCustomUrl(persisted.customUrl ?? "");
      setNoProxy(persisted.noProxy ?? "");
      setUsername(persisted.username ?? "");
      setPassword("");
      setClearPassword(false);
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
          draftUsername: username,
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
        draftUsername: username,
        draftPassword: password,
        clearPassword,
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
          <FormFieldLabel>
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
        <OutboundProxyCustomFields
          customUrl={customUrl}
          noProxy={noProxy}
          username={username}
          password={password}
          hasSavedPassword={Boolean(proxy.passwordSecretRef)}
          clearPassword={clearPassword}
          isDirty={isDirty}
          saving={saving}
          urlInputId={urlInputId}
          error={error}
          onCustomUrlChange={(v) => {
            setCustomUrl(v);
            setError(null);
            setSavedNotice(false);
          }}
          onNoProxyChange={(v) => {
            setNoProxy(v);
            setSavedNotice(false);
          }}
          onUsernameChange={(v) => {
            setUsername(v);
            setSavedNotice(false);
          }}
          onPasswordChange={(v) => {
            setPassword(v);
            setSavedNotice(false);
          }}
          onToggleClearPassword={() => {
            setClearPassword((prev) => !prev);
            setPassword("");
            setSavedNotice(false);
          }}
          onSave={() => void handleSaveCustom()}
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
