/**
 * Custom proxy configuration form fields (URL, NO_PROXY bypass, optional username & password).
 * Keeps plaintext passwords write-only; saved vault entries appear only as presence state.
 */

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  FormField,
  FormFieldError,
  FormFieldLabel,
} from "@/components/FormField";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/shortcuts";

export interface OutboundProxyCustomFieldsProps {
  customUrl: string;
  noProxy: string;
  username: string;
  password: string;
  hasSavedPassword: boolean;
  clearPassword: boolean;
  isDirty: boolean;
  saving: boolean;
  urlInputId: string;
  error: string | null;
  onCustomUrlChange: (value: string) => void;
  onNoProxyChange: (value: string) => void;
  onUsernameChange: (value: string) => void;
  onPasswordChange: (value: string) => void;
  onToggleClearPassword: () => void;
  onSave: () => void;
}

// Renders URL, bypass list, username, and write-only password inputs for custom outbound proxies.
export function OutboundProxyCustomFields(
  props: OutboundProxyCustomFieldsProps,
) {
  const { t } = useTranslation();
  const noProxyInputId = useId();
  const usernameInputId = useId();
  const passwordInputId = useId();

  const onEnterSave = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "Enter" && props.isDirty && !props.saving) {
      event.preventDefault();
      props.onSave();
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
        <FormField className="gap-1">
          <FormFieldLabel
            htmlFor={props.urlInputId}
            className="text-sm font-normal text-subtle-foreground"
          >
            {t("settings.general.outboundProxy.urlLabel")}
          </FormFieldLabel>
          <Input
            id={props.urlInputId}
            data-testid="outbound-proxy-url-input"
            value={props.customUrl}
            onChange={(event) => props.onCustomUrlChange(event.target.value)}
            onKeyDown={onEnterSave}
            placeholder={t("settings.general.outboundProxy.urlPlaceholder")}
            className="h-8 bg-input font-mono text-sm"
          />
          {props.error && (
            <FormFieldError
              data-testid="outbound-proxy-error"
              className="text-xs"
            >
              {props.error}
            </FormFieldError>
          )}
        </FormField>

        <FormField className="gap-1">
          <FormFieldLabel
            htmlFor={noProxyInputId}
            className="text-sm font-normal text-subtle-foreground"
          >
            {t("settings.general.outboundProxy.noProxyLabel")}
          </FormFieldLabel>
          <Input
            id={noProxyInputId}
            data-testid="outbound-proxy-noproxy-input"
            value={props.noProxy}
            onChange={(event) => props.onNoProxyChange(event.target.value)}
            onKeyDown={onEnterSave}
            placeholder={t("settings.general.outboundProxy.noProxyPlaceholder")}
            className="h-8 bg-input font-mono text-sm"
          />
        </FormField>

        <FormField className="gap-1">
          <FormFieldLabel
            htmlFor={usernameInputId}
            className="text-sm font-normal text-subtle-foreground"
          >
            {t("settings.general.outboundProxy.usernameLabel")}
          </FormFieldLabel>
          <Input
            id={usernameInputId}
            data-testid="outbound-proxy-username-input"
            autoComplete="off"
            value={props.username}
            onChange={(event) => props.onUsernameChange(event.target.value)}
            onKeyDown={onEnterSave}
            placeholder={t(
              "settings.general.outboundProxy.usernamePlaceholder",
            )}
            className="h-8 bg-input text-sm"
          />
        </FormField>

        <FormField className="gap-1">
          <FormFieldLabel
            htmlFor={passwordInputId}
            className="text-sm font-normal text-subtle-foreground"
          >
            {t("settings.general.outboundProxy.passwordLabel")}
          </FormFieldLabel>
          <div className="flex items-center gap-1.5">
            <Input
              id={passwordInputId}
              data-testid="outbound-proxy-password-input"
              type="password"
              autoComplete="new-password"
              disabled={props.clearPassword}
              value={props.password}
              onChange={(event) => props.onPasswordChange(event.target.value)}
              onKeyDown={onEnterSave}
              placeholder={
                props.hasSavedPassword && !props.clearPassword
                  ? t("settings.general.outboundProxy.passwordSavedPlaceholder")
                  : t("settings.general.outboundProxy.passwordPlaceholder")
              }
              className="h-8 flex-1 bg-input text-sm"
            />
            {props.hasSavedPassword && (
              <Button
                type="button"
                variant={
                  props.clearPassword ? "destructive-outline" : "outline"
                }
                size="sm"
                data-testid="outbound-proxy-clear-password-button"
                onClick={props.onToggleClearPassword}
              >
                {t("settings.general.outboundProxy.clearPasswordAction")}
              </Button>
            )}
          </div>
        </FormField>
      </div>

      <div className="flex justify-end">
        <Button
          type="button"
          variant={props.isDirty ? "default" : "outline"}
          size="default"
          data-testid="outbound-proxy-save-button"
          disabled={!props.isDirty || props.saving}
          onClick={props.onSave}
        >
          {t("settings.general.outboundProxy.saveAction")}
        </Button>
      </div>
    </div>
  );
}
