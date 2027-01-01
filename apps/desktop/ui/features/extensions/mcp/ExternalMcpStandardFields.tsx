/**
 * Standard form fields (name, transport mode, stdio command/args/env, and remote URL/AppSelect auth/headers)
 * for `ExternalMcpFormDialog`.
 */
import {
  type ExternalMcpTransportKind,
  MAX_EXTERNAL_MCP_ENV_VARS,
  MAX_EXTERNAL_MCP_HEADERS,
} from "@pamu/contracts";
import { FolderSearch } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { CommandArgsEditor } from "@/components/command-args";
import { AppSelect, FormFieldLabel } from "@/components/FormField";
import { SegmentedControl } from "@/components/SegmentedControl";
import {
  SecretField,
  type SecretKeyValueRow,
  SecretKeyValueRowsEditor,
} from "@/components/secret-field";
import { Input } from "@/components/ui/input";
import type { EditableKeyValueRow, ExternalMcpFormDraft } from "./mcpHelpers";

// Mirrors Rust bounds from core/provider-api/src/{instances/mod.rs,external_mcp/config.rs}.
const MAX_EXTERNAL_MCP_KV_NAME_BYTES = 128;
const MAX_EXTERNAL_MCP_KV_VALUE_BYTES = 8192;

// Bridges MCP EditableKeyValueRow entries to the shared SecretKeyValueRow contract.
function toSharedKvRows(
  rows: readonly EditableKeyValueRow[],
): SecretKeyValueRow[] {
  return rows.map((row) => ({
    rowId: row.rowId,
    name: row.name,
    sensitive: row.sensitive,
    value: row.value,
    hasStoredSecret: row.hasStoredSecret,
    secretMode: row.secretAction,
  }));
}

// Converts updated shared SecretKeyValueRow entries back into MCP EditableKeyValueRow state.
function fromSharedKvRows(
  rows: readonly SecretKeyValueRow[],
): EditableKeyValueRow[] {
  return rows.map((row) => ({
    rowId: row.rowId,
    name: row.name,
    sensitive: row.sensitive,
    value: row.value,
    hasStoredSecret: row.hasStoredSecret,
    secretAction: row.secretMode,
  }));
}

// Renders stdio transport inputs (command, literal args, and environment variables).
function StdioTransportFields({
  draft,
  disabled,
  commandErrorId,
  hostActionsAvailable,
  onBrowseExecutable,
  onPatch,
}: {
  draft: ExternalMcpFormDraft;
  disabled: boolean;
  commandErrorId?: string;
  hostActionsAvailable: boolean;
  onBrowseExecutable?: () => Promise<string | null>;
  onPatch: (patch: Partial<ExternalMcpFormDraft>) => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <FormFieldLabel htmlFor="mcp-form-command">
          {t("extensions.mcp.form.commandLabel")}
        </FormFieldLabel>
        <div className="flex items-center gap-2">
          <Input
            id="mcp-form-command"
            data-testid="mcp-form-command"
            aria-invalid={Boolean(commandErrorId) || undefined}
            aria-describedby={commandErrorId}
            value={draft.command}
            placeholder={t("extensions.mcp.form.commandPlaceholder")}
            className="h-8 min-w-0 flex-1 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
            onChange={(event) => onPatch({ command: event.target.value })}
          />
          {hostActionsAvailable && onBrowseExecutable && (
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => {
                void onBrowseExecutable().then((picked) => {
                  if (picked) onPatch({ command: picked });
                });
              }}
              className="shrink-0"
            >
              <FolderSearch data-icon="inline-start" />
              {t("extensions.mcp.form.browse")}
            </Button>
          )}
        </div>
      </div>

      <CommandArgsEditor
        framed={false}
        disabled={disabled}
        args={draft.args}
        onChange={(nextArgs) => onPatch({ args: nextArgs })}
        label={t("extensions.mcp.form.argsLabel")}
        addLabel={t("extensions.mcp.form.addArg")}
        placeholder={
          t("extensions.mcp.form.argsPlaceholder").split("\n")[0] ?? ""
        }
        moveUpLabel={t("extensions.mcp.form.moveUp")}
        moveDownLabel={t("extensions.mcp.form.moveDown")}
        removeLabel={t("extensions.mcp.form.removeArg")}
        editorTestId="mcp-args-editor"
        addButtonTestId="mcp-add-arg-button"
        inputTestIdPrefix="mcp-arg-input"
      />

      <SecretKeyValueRowsEditor
        disabled={disabled}
        rows={toSharedKvRows(draft.envRows)}
        label={t("extensions.mcp.form.envLabel")}
        addLabel={t("extensions.mcp.form.addEnv")}
        keyLabel={t("extensions.mcp.form.envKeyLabel")}
        valueLabel={t("extensions.mcp.form.envValueLabel")}
        keyPlaceholder={t("extensions.mcp.form.envKeyPlaceholder")}
        valuePlaceholder={t("extensions.mcp.form.envValuePlaceholder")}
        secretPlaceholder={t("extensions.mcp.form.envValuePlaceholder")}
        sensitiveLabel={t("extensions.mcp.form.sensitiveToggle")}
        removeLabel={t("extensions.mcp.form.removeEnv")}
        maxRows={MAX_EXTERNAL_MCP_ENV_VARS}
        maxNameBytes={MAX_EXTERNAL_MCP_KV_NAME_BYTES}
        maxValueBytes={MAX_EXTERNAL_MCP_KV_VALUE_BYTES}
        showColumnHeaders
        rowIdPrefix="mcp-env"
        getRowTestIds={(row) => ({
          row: `mcp-env-row-${row.name || row.rowId}`,
          maskedBadge: "mcp-env-stored-placeholder",
          sensitiveToggle: `mcp-env-sensitive-${row.name || row.rowId}`,
        })}
        onChange={(next) => onPatch({ envRows: fromSharedKvRows(next) })}
      />
    </>
  );
}

// Renders remote HTTP/SSE transport inputs (URL, AppSelect auth mode, bearer token, and custom headers).
function RemoteTransportFields({
  draft,
  disabled,
  urlErrorId,
  onPatch,
}: {
  draft: ExternalMcpFormDraft;
  disabled: boolean;
  urlErrorId?: string;
  onPatch: (patch: Partial<ExternalMcpFormDraft>) => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <FormFieldLabel htmlFor="mcp-form-url">
          {t("extensions.mcp.form.urlLabel")}
        </FormFieldLabel>
        <Input
          id="mcp-form-url"
          data-testid="mcp-form-url"
          aria-invalid={Boolean(urlErrorId) || undefined}
          aria-describedby={urlErrorId}
          value={draft.url}
          placeholder={t("extensions.mcp.form.urlPlaceholder")}
          className="h-8 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
          onChange={(event) => onPatch({ url: event.target.value })}
        />
      </div>

      <div className="flex flex-col gap-1.5 border-t border-border-subtle pt-4">
        <FormFieldLabel htmlFor="mcp-form-auth">
          {t("extensions.mcp.form.authLabel")}
        </FormFieldLabel>
        <AppSelect<ExternalMcpFormDraft["authKind"]>
          id="mcp-form-auth"
          testId="mcp-form-auth"
          value={draft.authKind}
          disabled={disabled}
          ariaLabel={t("extensions.mcp.form.authLabel")}
          align="start"
          triggerClassName="w-full"
          onValueChange={(authKind) => onPatch({ authKind })}
          options={[
            {
              value: "none",
              label: t("extensions.mcp.form.authNone"),
              testId: "mcp-form-auth-option-none",
            },
            {
              value: "bearer",
              label: t("extensions.mcp.form.authBearer"),
              testId: "mcp-form-auth-option-bearer",
            },
            {
              value: "custom_headers",
              label: t("extensions.mcp.form.authCustomHeaders"),
              testId: "mcp-form-auth-option-custom-headers",
            },
            ...(draft.transportKind === "streamable_http"
              ? [
                  {
                    value: "oauth" as const,
                    label: t("externalMcp.form.authOAuth"),
                    testId: "mcp-form-auth-option-oauth",
                  },
                ]
              : []),
          ]}
        />
      </div>

      {draft.authKind === "oauth" && (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <FormFieldLabel htmlFor="mcp-form-oauth-client-id">
              {t("externalMcp.form.oauthClientIdLabel")}
            </FormFieldLabel>
            <Input
              id="mcp-form-oauth-client-id"
              data-testid="mcp-form-oauth-client-id"
              value={draft.oauthClientId}
              placeholder={t("externalMcp.form.oauthClientIdPlaceholder")}
              className="h-8 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
              onChange={(event) =>
                onPatch({ oauthClientId: event.target.value })
              }
            />
          </div>

          <SecretField
            disabled={disabled}
            label={t("externalMcp.form.oauthClientSecretLabel")}
            draft={{
              hasStoredSecret: draft.hasStoredOAuthClientSecret,
              mode: draft.oauthClientSecretAction,
              inputValue: draft.oauthClientSecret,
            }}
            placeholder={t("externalMcp.form.oauthClientSecretPlaceholder")}
            maskedBadgeTestId="mcp-oauth-secret-stored-placeholder"
            inputTestId="mcp-form-oauth-client-secret"
            onChange={(next) =>
              onPatch({
                hasStoredOAuthClientSecret: next.hasStoredSecret,
                oauthClientSecretAction: next.mode,
                oauthClientSecret: next.inputValue,
              })
            }
          />

          <div className="flex flex-col gap-1.5">
            <FormFieldLabel htmlFor="mcp-form-oauth-scopes">
              {t("externalMcp.form.oauthScopesLabel")}
            </FormFieldLabel>
            <Input
              id="mcp-form-oauth-scopes"
              data-testid="mcp-form-oauth-scopes"
              value={draft.oauthScopes}
              placeholder={t("externalMcp.form.oauthScopesPlaceholder")}
              className="h-8 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
              onChange={(event) => onPatch({ oauthScopes: event.target.value })}
            />
          </div>
        </div>
      )}

      {draft.authKind === "bearer" && (
        <SecretField
          disabled={disabled}
          label={t("extensions.mcp.form.bearerTokenLabel")}
          draft={{
            hasStoredSecret: draft.hasStoredBearerToken,
            mode: draft.bearerAction,
            inputValue: draft.bearerToken,
          }}
          placeholder={t("extensions.mcp.form.bearerPlaceholderNew")}
          maskedBadgeTestId="mcp-bearer-stored-placeholder"
          inputTestId="mcp-form-bearer-token"
          onChange={(next) =>
            onPatch({
              hasStoredBearerToken: next.hasStoredSecret,
              bearerAction: next.mode,
              bearerToken: next.inputValue,
            })
          }
        />
      )}

      {(draft.authKind === "bearer" || draft.authKind === "custom_headers") && (
        <SecretKeyValueRowsEditor
          disabled={disabled}
          rows={toSharedKvRows(draft.headerRows)}
          label={t("extensions.mcp.form.headersLabel")}
          addLabel={t("extensions.mcp.form.addHeader")}
          keyLabel={t("extensions.mcp.form.headerKeyLabel")}
          valueLabel={t("extensions.mcp.form.headerValueLabel")}
          keyPlaceholder={t("extensions.mcp.form.headerKeyPlaceholder")}
          valuePlaceholder={t("extensions.mcp.form.headerValuePlaceholder")}
          secretPlaceholder={t("extensions.mcp.form.headerValuePlaceholder")}
          sensitiveLabel={t("extensions.mcp.form.sensitiveToggle")}
          removeLabel={t("extensions.mcp.form.removeHeader")}
          maxRows={MAX_EXTERNAL_MCP_HEADERS}
          maxNameBytes={MAX_EXTERNAL_MCP_KV_NAME_BYTES}
          maxValueBytes={MAX_EXTERNAL_MCP_KV_VALUE_BYTES}
          showColumnHeaders
          rowIdPrefix="mcp-header"
          getRowTestIds={(row) => ({
            row: `mcp-header-row-${row.name || row.rowId}`,
            maskedBadge: "mcp-header-stored-placeholder",
            sensitiveToggle: `mcp-header-sensitive-${row.name || row.rowId}`,
          })}
          onChange={(next) => onPatch({ headerRows: fromSharedKvRows(next) })}
        />
      )}
    </>
  );
}

// Renders the standard single-server form fields (name, transport selector, and transport inputs).
export function StandardFormFields({
  draft,
  disabled,
  nameErrorId,
  commandErrorId,
  urlErrorId,
  hostActionsAvailable,
  onBrowseExecutable,
  onPatch,
}: {
  draft: ExternalMcpFormDraft;
  disabled: boolean;
  nameErrorId?: string;
  commandErrorId?: string;
  urlErrorId?: string;
  hostActionsAvailable: boolean;
  onBrowseExecutable?: () => Promise<string | null>;
  onPatch: (patch: Partial<ExternalMcpFormDraft>) => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <FormFieldLabel htmlFor="mcp-form-name">
          {t("extensions.mcp.form.nameLabel")}
        </FormFieldLabel>
        <Input
          id="mcp-form-name"
          data-testid="mcp-form-name"
          aria-invalid={Boolean(nameErrorId) || undefined}
          aria-describedby={nameErrorId}
          value={draft.name}
          placeholder={t("extensions.mcp.form.namePlaceholder")}
          className="h-8 border-input-border bg-input text-base text-foreground placeholder:text-subtle-foreground"
          onChange={(event) => onPatch({ name: event.target.value })}
        />
      </div>

      <div className="flex flex-col gap-1.5 border-t border-border-subtle pt-4">
        <FormFieldLabel>
          {t("extensions.mcp.form.transportLabel")}
        </FormFieldLabel>
        <SegmentedControl<ExternalMcpTransportKind>
          testId="mcp-form-transport"
          value={draft.transportKind}
          ariaLabel={t("extensions.mcp.form.transportLabel")}
          onValueChange={(transportKind) => onPatch({ transportKind })}
          options={[
            { value: "stdio", label: t("extensions.mcp.transportLabel.stdio") },
            {
              value: "streamable_http",
              label: t("extensions.mcp.transportLabel.streamable_http"),
            },
            { value: "sse", label: t("extensions.mcp.transportLabel.sse") },
          ]}
        />
      </div>

      <div className="flex flex-col gap-4 border-t border-border-subtle pt-4">
        {draft.transportKind === "stdio" ? (
          <StdioTransportFields
            draft={draft}
            disabled={disabled}
            commandErrorId={commandErrorId}
            hostActionsAvailable={hostActionsAvailable}
            onBrowseExecutable={onBrowseExecutable}
            onPatch={onPatch}
          />
        ) : (
          <RemoteTransportFields
            draft={draft}
            disabled={disabled}
            urlErrorId={urlErrorId}
            onPatch={onPatch}
          />
        )}
      </div>
    </>
  );
}
