/**
 * Flat optional HTTP access rows rendered inside Local MCP Service Card 1 when HTTP is enabled:
 * inline error alert (strictly on port conflict or startup error), listen scope, numeric port,
 * explicit 127.0.0.1 endpoint URL copy row, and single masked Bearer token copy & rotate row.
 */
import type {
  LocalMcpHttpBindMode,
  LocalMcpSettingsPatch,
  LocalMcpStateSnapshot,
} from "@pamu/contracts";
import { AlertCircle, Check, Copy, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSelect, FormField, FormFieldError } from "@/components/FormField";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  matchesSettingsRowSearch,
  SettingsRow,
} from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import { Input } from "@/components/ui/input";
import { useCopyFeedback } from "@/lib/clipboard";
import { shouldSuppressImeKeyEvent } from "@/lib/ime";

export interface LocalMcpHttpRowsProps {
  state: LocalMcpStateSnapshot;
  settingsSearch: string;
  busy: boolean;
  portDraft: string;
  portError: string | null;
  portDirty: boolean;
  onPortDraftChange: (value: string) => void;
  onCommitPort: () => Promise<void>;
  onPatchSettings: (patch: LocalMcpSettingsPatch) => Promise<void>;
  onRebindFreePort: () => Promise<void>;
  onCopyHttpToken: () => Promise<boolean>;
  onRegenerateHttpToken: () => Promise<void>;
}

// Renders an inline actionable HTTP error alert strictly when the listener failed or port collided.
function LocalMcpHttpErrorBanner({
  state,
  busy,
  onRebindFreePort,
}: Pick<LocalMcpHttpRowsProps, "state" | "busy" | "onRebindFreePort">) {
  const { t } = useTranslation();
  if (state.httpPortInUse === null && state.httpError === null) return null;
  return (
    <div className="px-4 py-3">
      <StatusAlert
        tone="destructive"
        density="compact"
        data-testid="local-mcp-http-error-alert"
        icon={<AlertCircle />}
        title={
          state.httpPortInUse !== null
            ? t("localMcp.httpPortInUseTitle", { port: state.httpPortInUse })
            : t("localMcp.httpErrorTitle")
        }
        description={
          state.httpPortInUse !== null
            ? t("localMcp.httpPortInUseDescription")
            : state.httpError
        }
        action={
          state.httpPortInUse !== null ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="local-mcp-rebind-port-button"
              disabled={busy}
              onClick={() => void onRebindFreePort()}
            >
              {t("localMcp.httpRebindFreePortAction")}
            </Button>
          ) : undefined
        }
      />
    </div>
  );
}

// Renders the read-only explicit 127.0.0.1 URL row and single masked Bearer token copy/rotate row.
function LocalMcpHttpEndpointAndTokenRows({
  state,
  settingsSearch,
  busy,
  onCopyHttpToken,
  onRegenerateHttpToken,
}: Pick<
  LocalMcpHttpRowsProps,
  | "state"
  | "settingsSearch"
  | "busy"
  | "onCopyHttpToken"
  | "onRegenerateHttpToken"
>) {
  const { t } = useTranslation();
  const [urlCopied, copyUrl] = useCopyFeedback();
  const [tokenCopied, copyToken] = useCopyFeedback(1800, onCopyHttpToken);

  return (
    <>
      <SettingsRow
        testId="local-mcp-http-url-row"
        label={t("localMcp.httpUrlLabel")}
        description={
          <span
            data-testid="local-mcp-http-url-value"
            className="block truncate font-mono text-sm text-subtle-foreground"
          >
            {state.httpUrl ?? t("localMcp.httpUrlDescription")}
          </span>
        }
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("localMcp.httpUrlLabel"),
          "url",
          "endpoint",
          "127.0.0.1",
          "地址",
        ])}
        control={
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="icon-lg"
                  data-testid="local-mcp-copy-url-button"
                  aria-label={t("localMcp.copyUrlAction")}
                  disabled={!state.httpUrl}
                  onClick={() => {
                    if (state.httpUrl) void copyUrl(state.httpUrl);
                  }}
                />
              }
            >
              {urlCopied ? <Check className="text-success" /> : <Copy />}
            </TooltipTrigger>
            <AppTooltipContent side="bottom">
              <span className="text-sm">
                {urlCopied
                  ? t("localMcp.copiedAction")
                  : t("localMcp.copyUrlAction")}
              </span>
            </AppTooltipContent>
          </Tooltip>
        }
      />

      <SettingsRow
        testId="local-mcp-http-token-row"
        label={t("localMcp.httpTokenLabel")}
        description={
          <span
            data-testid="local-mcp-http-token-masked"
            className="block truncate font-mono text-sm text-subtle-foreground"
          >
            {state.httpAuthTokenMasked ?? t("localMcp.httpTokenNotGenerated")}
          </span>
        }
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("localMcp.httpTokenLabel"),
          "token",
          "bearer",
          "令牌",
        ])}
        control={
          <>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-lg"
                    data-testid="local-mcp-copy-token-button"
                    aria-label={t("localMcp.copyTokenAction")}
                    disabled={busy || !state.hasHttpAuthToken}
                    onClick={() => void copyToken()}
                  />
                }
              >
                {tokenCopied ? <Check className="text-success" /> : <Copy />}
              </TooltipTrigger>
              <AppTooltipContent side="bottom">
                <span className="text-sm">
                  {tokenCopied
                    ? t("localMcp.copiedAction")
                    : t("localMcp.copyTokenAction")}
                </span>
              </AppTooltipContent>
            </Tooltip>
            <Button
              type="button"
              variant="outline"
              size="lg"
              data-testid="local-mcp-regenerate-token-button"
              disabled={busy}
              onClick={() => void onRegenerateHttpToken()}
            >
              <RefreshCw data-icon="inline-start" />
              {t("localMcp.regenerateTokenAction")}
            </Button>
          </>
        }
      />
    </>
  );
}

// Renders flat HTTP listener configuration rows and conditional inline error alerts.
export function LocalMcpHttpRows(props: LocalMcpHttpRowsProps) {
  const { t } = useTranslation();
  const {
    state,
    settingsSearch,
    busy,
    portDraft,
    portError,
    portDirty,
    onPortDraftChange,
    onCommitPort,
    onPatchSettings,
    onRebindFreePort,
    onCopyHttpToken,
    onRegenerateHttpToken,
  } = props;

  const bindOptions: { value: LocalMcpHttpBindMode; label: string }[] = [
    { value: "loopback", label: t("localMcp.httpBindLoopback") },
    { value: "lan", label: t("localMcp.httpBindLan") },
  ];

  return (
    <>
      <LocalMcpHttpErrorBanner
        state={state}
        busy={busy}
        onRebindFreePort={onRebindFreePort}
      />

      <SettingsRow
        testId="local-mcp-bind-mode-row"
        label={t("localMcp.httpBindModeLabel")}
        description={t("localMcp.httpBindModeDescription")}
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("localMcp.httpBindModeLabel"),
          "bind",
          "loopback",
          "lan",
          "监听",
        ])}
        control={
          <AppSelect
            value={state.settings.httpBindMode}
            disabled={busy}
            onValueChange={(next) =>
              void onPatchSettings({ httpBindMode: next })
            }
            options={bindOptions}
            ariaLabel={t("localMcp.httpBindModeLabel")}
            testId="local-mcp-bind-mode-select"
          />
        }
      />

      <SettingsRow
        testId="local-mcp-port-row"
        label={t("localMcp.httpPortLabel")}
        description={t("localMcp.httpPortDescription")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("localMcp.httpPortLabel"),
          "port",
          "端口",
        ])}
        control={
          <FormField className="items-end gap-1">
            <div className="flex items-center justify-end gap-2">
              <Input
                type="text"
                inputMode="numeric"
                value={portDraft}
                disabled={busy}
                aria-label={t("localMcp.httpPortLabel")}
                aria-invalid={portError !== null || undefined}
                data-testid="local-mcp-port-input"
                onChange={(event) =>
                  onPortDraftChange(event.currentTarget.value)
                }
                onKeyDown={(event) => {
                  if (shouldSuppressImeKeyEvent(event)) return;
                  if (event.key === "Enter" && portDirty) {
                    void onCommitPort();
                  }
                }}
                className="h-8 w-28 text-right font-mono tabular-nums"
              />
              {portDirty && (
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  data-testid="local-mcp-port-apply-button"
                  disabled={busy}
                  onClick={() => void onCommitPort()}
                >
                  {t("localMcp.httpPortApplyAction")}
                </Button>
              )}
            </div>
            {portError && (
              <FormFieldError
                data-testid="local-mcp-port-error"
                className="text-right text-xs"
              >
                {portError}
              </FormFieldError>
            )}
          </FormField>
        }
      />

      <LocalMcpHttpEndpointAndTokenRows
        state={state}
        settingsSearch={settingsSearch}
        busy={busy}
        onCopyHttpToken={onCopyHttpToken}
        onRegenerateHttpToken={onRegenerateHttpToken}
      />
    </>
  );
}
