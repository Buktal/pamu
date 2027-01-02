/**
 * Renders the Global Outbound Proxy setting row inside Settings -> General.
 * Supports system proxy, direct (no proxy), and custom HTTP/HTTPS/SOCKS5 proxy URL (`host:port`
 * accepted, credentials stored exclusively via `InstanceSecretStore`) + NO_PROXY list.
 */

import { cn } from "cn";
import { Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  AppSelect,
  FieldContent,
  FormField,
  FormFieldDescription,
  FormFieldLabel,
} from "@/components/FormField";
import { matchesSettingsRowSearch } from "@/components/SettingsLayout";
import { useNavigationStore } from "@/state";
import { OutboundProxyCustomFields } from "./OutboundProxyCustomFields";
import { useOutboundProxySetting } from "./outboundProxySetting";

export {
  buildOutboundProxySavePayload,
  isValidCustomProxyUrl,
  normalizeCustomProxyUrl,
  parseProxyUrlWithCredentials,
} from "./outboundProxySetting";

// Settings row allowing immediate outbound proxy policy selection and custom proxy configuration.
export function OutboundProxySettingRow() {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const controller = useOutboundProxySetting();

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
            value={controller.mode}
            onValueChange={(next) => void controller.handleModeChange(next)}
            options={modeOptions}
            ariaLabel={t("settings.general.outboundProxy.label")}
            testId="outbound-proxy-mode-select"
          />
        </div>
      </div>

      {controller.mode === "custom" && (
        <OutboundProxyCustomFields
          customUrl={controller.customUrl}
          noProxy={controller.noProxy}
          username={controller.username}
          password={controller.password}
          hasSavedPassword={controller.hasSavedPassword}
          clearPassword={controller.clearPassword}
          isDirty={controller.isDirty}
          saving={controller.saving}
          urlInputId={controller.urlInputId}
          error={controller.error}
          onCustomUrlChange={controller.handleCustomUrlChange}
          onNoProxyChange={controller.handleNoProxyChange}
          onUsernameChange={controller.handleUsernameChange}
          onPasswordChange={controller.handlePasswordChange}
          onToggleClearPassword={controller.handleToggleClearPassword}
          onSave={() => void controller.handleSaveCustom()}
        />
      )}

      {controller.savedNotice && !controller.error && (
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
