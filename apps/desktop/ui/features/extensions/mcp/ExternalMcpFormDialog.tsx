/**
 * Create/Edit modal dialog for user-level Pamu external MCP servers.
 * Supports `Stdio` (command, args, env rows) and remote `StreamableHttp` / `Sse` (URL,
 * auth mode None/Bearer/CustomHeaders, header rows) with 3-state secret placeholders
 * (`keep` / `set` / `clear`) so stored secrets are never echoed back in plaintext.
 */
import type {
  CreateExternalMcpServerInput,
  ExternalMcpServerConfig,
  ExternalMcpTransportKind,
  UpdateExternalMcpServerInput,
} from "@pamu/contracts";
import { FolderSearch, Plus, Trash2 } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { isDesktopHost, pickProviderExecutable } from "@/agent/shell";
import { Button } from "@/components/Button";
import { CommandArgsEditor } from "@/components/command-args";
import {
  AppTextarea,
  FormFieldDescription,
  FormFieldError,
  FormFieldLabel,
} from "@/components/FormField";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { SecretField, type SecretFieldDraft } from "@/components/secret-field";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  buildCreateExternalMcpInput,
  buildExternalMcpFormKey,
  buildUpdateExternalMcpInput,
  createEmptyExternalMcpDraft,
  draftFromExternalMcpConfig,
  type EditableKeyValueRow,
  type ExternalMcpFormDraft,
  validateExternalMcpDraft,
} from "./mcpHelpers";

import {
  type McpJsonPasteParseResult,
  parseMcpJsonSnippet,
} from "./mcpJsonPaste";

export type ExternalMcpFormInputMode = "form" | "json";

export interface ExternalMcpFormDialogBodyProps {
  mode: "create" | "edit";
  initialDraft: ExternalMcpFormDraft;
  initialInputMode?: ExternalMcpFormInputMode;
  editingServerId?: string;
  submitting?: boolean;
  hostActionsAvailable?: boolean;
  onBrowseExecutable?: () => Promise<string | null>;
  onSubmitCreate?: (input: CreateExternalMcpServerInput) => void;
  onSubmitCreateBatch?: (inputs: CreateExternalMcpServerInput[]) => void;
  onSubmitUpdate?: (input: UpdateExternalMcpServerInput) => void;
  onCancel: () => void;
}

export interface ExternalMcpFormDialogProps {
  open: boolean;
  editingConfig: ExternalMcpServerConfig | null;
  submitting?: boolean;
  onSubmitCreate: (input: CreateExternalMcpServerInput) => Promise<void> | void;
  onSubmitCreateBatch?: (
    inputs: CreateExternalMcpServerInput[],
  ) => Promise<void> | void;
  onSubmitUpdate: (input: UpdateExternalMcpServerInput) => Promise<void> | void;
  onClose: () => void;
}

// Flat key-value row editor supporting ToggleSwitch masking and 3-state secret placeholders.
function KeyValueRowsEditor({
  label,
  rows,
  keyLabel,
  valueLabel,
  keyPlaceholder,
  valuePlaceholder,
  addLabel,
  testIdPrefix,
  onChange,
}: {
  label: string;
  rows: readonly EditableKeyValueRow[];
  keyLabel: string;
  valueLabel: string;
  keyPlaceholder: string;
  valuePlaceholder: string;
  addLabel: string;
  testIdPrefix: string;
  onChange: (next: EditableKeyValueRow[]) => void;
}) {
  const { t } = useTranslation();

  const updateRow = (rowId: string, patch: Partial<EditableKeyValueRow>) => {
    onChange(
      rows.map((row) => (row.rowId === rowId ? { ...row, ...patch } : row)),
    );
  };

  const addRow = () => {
    onChange([
      ...rows,
      {
        rowId: `${testIdPrefix}-${Date.now()}-${rows.length}`,
        name: "",
        sensitive: false,
        value: "",
        hasStoredSecret: false,
        secretAction: "set",
      },
    ]);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <FormFieldLabel>{label}</FormFieldLabel>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={addRow}
          className="shrink-0"
        >
          <Plus data-icon="inline-start" />
          {addLabel}
        </Button>
      </div>

      {rows.length > 0 && (
        <div className="flex flex-col gap-2">
          <div
            aria-hidden="true"
            className="hidden items-center gap-2 text-xs text-muted-foreground sm:flex"
          >
            <span className="min-w-32 flex-1">{keyLabel}</span>
            <span className="min-w-44 flex-1">{valueLabel}</span>
            <span className="w-24 shrink-0" />
          </div>
          {rows.map((row) => {
            const secretDraft: SecretFieldDraft = {
              hasStoredSecret: row.hasStoredSecret,
              mode: row.secretAction,
              inputValue: row.value,
            };
            return (
              <div
                key={row.rowId}
                data-testid={`${testIdPrefix}-row-${row.name || row.rowId}`}
                className="flex flex-wrap items-center gap-2"
              >
                <Input
                  value={row.name}
                  aria-label={keyLabel}
                  placeholder={keyPlaceholder}
                  onChange={(event) =>
                    updateRow(row.rowId, { name: event.target.value })
                  }
                  className="h-8 min-w-32 flex-1 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
                />
                {row.sensitive ? (
                  <SecretField
                    compact
                    draft={secretDraft}
                    ariaLabel={valueLabel}
                    placeholder={valuePlaceholder}
                    maskedBadgeTestId={`${testIdPrefix}-stored-placeholder`}
                    onChange={(next) =>
                      updateRow(row.rowId, {
                        hasStoredSecret: next.hasStoredSecret,
                        secretAction: next.mode,
                        value: next.inputValue,
                      })
                    }
                    className="min-w-44"
                  />
                ) : (
                  <Input
                    type="text"
                    value={row.value}
                    aria-label={valueLabel}
                    placeholder={valuePlaceholder}
                    onChange={(event) =>
                      updateRow(row.rowId, {
                        value: event.target.value,
                        secretAction: "set",
                      })
                    }
                    className="h-8 min-w-44 flex-1 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
                  />
                )}

                <div className="inline-flex shrink-0 items-center gap-1.5">
                  <ToggleSwitch
                    checked={row.sensitive}
                    ariaLabel={t("extensions.mcp.form.sensitiveToggle")}
                    testId={`${testIdPrefix}-sensitive-${row.name || row.rowId}`}
                    onCheckedChange={(checked) =>
                      updateRow(row.rowId, {
                        sensitive: checked,
                        secretAction:
                          checked && row.hasStoredSecret ? "keep" : "set",
                      })
                    }
                  />
                  <span className="text-xs text-muted-foreground">
                    {t("extensions.mcp.form.sensitiveToggle")}
                  </span>
                </div>

                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("extensions.mcp.deleteServer")}
                  onClick={() =>
                    onChange(rows.filter((item) => item.rowId !== row.rowId))
                  }
                  className="text-muted-foreground hover:text-destructive-surface-foreground"
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// Renders stdio transport inputs (command, literal args, and environment variables).
function StdioTransportFields({
  draft,
  commandErrorId,
  hostActionsAvailable,
  onBrowseExecutable,
  onPatch,
}: {
  draft: ExternalMcpFormDraft;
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

      <KeyValueRowsEditor
        label={t("extensions.mcp.form.envLabel")}
        rows={draft.envRows}
        keyLabel={t("extensions.mcp.form.envKeyLabel")}
        valueLabel={t("extensions.mcp.form.envValueLabel")}
        keyPlaceholder={t("extensions.mcp.form.envKeyPlaceholder")}
        valuePlaceholder={t("extensions.mcp.form.envValuePlaceholder")}
        addLabel={t("extensions.mcp.form.addEnv")}
        testIdPrefix="mcp-env"
        onChange={(envRows) => onPatch({ envRows })}
      />
    </>
  );
}

// Renders remote HTTP/SSE transport inputs (URL, auth mode, bearer token, and conditional custom headers).
function RemoteTransportFields({
  draft,
  urlErrorId,
  onPatch,
}: {
  draft: ExternalMcpFormDraft;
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
        <FormFieldLabel>{t("extensions.mcp.form.authLabel")}</FormFieldLabel>
        <SegmentedControl<ExternalMcpFormDraft["authKind"]>
          testId="mcp-form-auth"
          value={draft.authKind}
          ariaLabel={t("extensions.mcp.form.authLabel")}
          onValueChange={(authKind) => onPatch({ authKind })}
          options={[
            { value: "none", label: t("extensions.mcp.form.authNone") },
            { value: "bearer", label: t("extensions.mcp.form.authBearer") },
            {
              value: "custom_headers",
              label: t("extensions.mcp.form.authCustomHeaders"),
            },
          ]}
        />
      </div>

      {draft.authKind === "bearer" && (
        <SecretField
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

      {draft.authKind !== "none" && (
        <KeyValueRowsEditor
          label={t("extensions.mcp.form.headersLabel")}
          rows={draft.headerRows}
          keyLabel={t("extensions.mcp.form.headerKeyLabel")}
          valueLabel={t("extensions.mcp.form.headerValueLabel")}
          keyPlaceholder={t("extensions.mcp.form.headerKeyPlaceholder")}
          valuePlaceholder={t("extensions.mcp.form.headerValuePlaceholder")}
          addLabel={t("extensions.mcp.form.addHeader")}
          testIdPrefix="mcp-header"
          onChange={(headerRows) => onPatch({ headerRows })}
        />
      )}
    </>
  );
}

// Renders the Paste JSON textarea and live parsed server preview for batch creation.
function JsonPasteFields({
  rawJson,
  jsonErrorId,
  parsedPreview,
  onChange,
}: {
  rawJson: string;
  jsonErrorId?: string;
  parsedPreview: McpJsonPasteParseResult | null;
  onChange: (next: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <FormFieldLabel htmlFor="mcp-form-json">
          {t("extensions.mcp.form.jsonLabel")}
        </FormFieldLabel>
        <AppTextarea
          id="mcp-form-json"
          data-testid="mcp-form-json"
          aria-invalid={Boolean(jsonErrorId) || undefined}
          aria-describedby={jsonErrorId}
          rows={10}
          value={rawJson}
          placeholder={t("extensions.mcp.form.jsonPlaceholder")}
          onChange={(event) => onChange(event.target.value)}
          className="min-h-48 resize-y font-mono text-sm leading-relaxed"
        />
        <FormFieldDescription>
          {t("extensions.mcp.form.jsonHint")}
        </FormFieldDescription>
      </div>

      {parsedPreview?.ok && (
        <div
          data-testid="mcp-json-preview"
          className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-surface-recessed px-3 py-2.5 text-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {t("extensions.mcp.form.jsonPreviewSummary", {
                count: parsedPreview.servers.length,
              })}
            </span>
            {parsedPreview.totalSensitiveFields > 0 && (
              <span className="text-xs text-muted-foreground">
                {t("extensions.mcp.form.jsonSensitiveNotice", {
                  count: parsedPreview.totalSensitiveFields,
                })}
              </span>
            )}
          </div>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {parsedPreview.servers.map((entry) => (
              <li
                key={entry.input.name}
                className="flex items-center justify-between gap-2 text-xs text-muted-foreground"
              >
                <span className="truncate font-mono text-foreground">
                  {entry.input.name}
                </span>
                <span className="shrink-0">
                  {t(`extensions.mcp.transportLabel.${entry.transportKind}`)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// Renders the standard single-server form fields (name, transport selector, and transport inputs).
function StandardFormFields({
  draft,
  nameErrorId,
  commandErrorId,
  urlErrorId,
  hostActionsAvailable,
  onBrowseExecutable,
  onPatch,
}: {
  draft: ExternalMcpFormDraft;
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
            commandErrorId={commandErrorId}
            hostActionsAvailable={hostActionsAvailable}
            onBrowseExecutable={onBrowseExecutable}
            onPatch={onPatch}
          />
        ) : (
          <RemoteTransportFields
            draft={draft}
            urlErrorId={urlErrorId}
            onPatch={onPatch}
          />
        )}
      </div>
    </>
  );
}

// Pure presentational form body exported for deterministic unit testing and modal rendering.
export function ExternalMcpFormDialogBody({
  mode,
  initialDraft,
  initialInputMode = "form",
  editingServerId,
  submitting = false,
  hostActionsAvailable = false,
  onBrowseExecutable,
  onSubmitCreate,
  onSubmitCreateBatch,
  onSubmitUpdate,
  onCancel,
}: ExternalMcpFormDialogBodyProps) {
  const { t } = useTranslation();
  const validationErrorId = useId();
  const [inputMode, setInputMode] = useState<ExternalMcpFormInputMode>(
    mode === "create" ? initialInputMode : "form",
  );
  const [draft, setDraft] = useState<ExternalMcpFormDraft>(initialDraft);
  const [rawJson, setRawJson] = useState("");
  const [validationErrorKey, setValidationErrorKey] =
    useState<ReturnType<typeof validateExternalMcpDraft>>(null);
  const [jsonValidationError, setJsonValidationError] = useState<string | null>(
    null,
  );

  const isJsonMode = mode === "create" && inputMode === "json";
  const validationError = isJsonMode
    ? jsonValidationError
    : validationErrorKey
      ? t(`extensions.mcp.form.${validationErrorKey}`)
      : null;
  const parsedJsonPreview = useMemo(
    () =>
      isJsonMode && rawJson.trim().length > 0
        ? parseMcpJsonSnippet(rawJson, draft.enabled)
        : null,
    [draft.enabled, isJsonMode, rawJson],
  );
  const isDirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(initialDraft),
    [draft, initialDraft],
  );
  // Allow submit when dirty (or create mode) so inline validation feedback is never deadlocked.
  const canClickSubmit = !submitting && (mode !== "edit" || isDirty);

  const patchDraft = (patch: Partial<ExternalMcpFormDraft>) => {
    setValidationErrorKey(null);
    setJsonValidationError(null);
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (isJsonMode) {
      const result = parseMcpJsonSnippet(rawJson, draft.enabled);
      if (!result.ok) {
        setJsonValidationError(
          result.errorCode === "validationJsonEntryInvalid"
            ? t("extensions.mcp.form.validationJsonEntryInvalid", {
                name: result.serverName ?? "",
              })
            : t(`extensions.mcp.form.${result.errorCode}`),
        );
        return;
      }
      setJsonValidationError(null);
      const inputs = result.servers.map((entry) => entry.input);
      if (onSubmitCreateBatch) {
        onSubmitCreateBatch(inputs);
      } else if (onSubmitCreate) {
        for (const item of inputs) {
          onSubmitCreate(item);
        }
      }
      return;
    }

    const errKey = validateExternalMcpDraft(draft);
    if (errKey) {
      setValidationErrorKey(errKey);
      return;
    }
    setValidationErrorKey(null);
    if (mode === "edit" && editingServerId && onSubmitUpdate) {
      onSubmitUpdate(buildUpdateExternalMcpInput(editingServerId, draft));
    } else if (onSubmitCreate) {
      onSubmitCreate(buildCreateExternalMcpInput(draft));
    }
  };

  const submitLabel =
    mode === "edit"
      ? t("extensions.mcp.form.save")
      : isJsonMode &&
          parsedJsonPreview?.ok &&
          parsedJsonPreview.servers.length > 1
        ? t("extensions.mcp.form.createMultiple", {
            count: parsedJsonPreview.servers.length,
          })
        : t("extensions.mcp.form.create");

  const nameErrorId =
    !isJsonMode && validationErrorKey === "validationNameRequired"
      ? validationErrorId
      : undefined;
  const commandErrorId =
    !isJsonMode && validationErrorKey === "validationCommandRequired"
      ? validationErrorId
      : undefined;
  const urlErrorId =
    !isJsonMode && validationErrorKey === "validationUrlRequired"
      ? validationErrorId
      : undefined;
  const jsonErrorId =
    isJsonMode && jsonValidationError ? validationErrorId : undefined;

  return (
    <form
      onSubmit={handleSubmit}
      data-testid="external-mcp-form-body"
      className="flex min-h-0 flex-1 flex-col"
    >
      <AppDialogHeader flush>
        <AppDialogTitle>
          {mode === "edit"
            ? t("extensions.mcp.editServer")
            : t("extensions.mcp.addServer")}
        </AppDialogTitle>
      </AppDialogHeader>

      <AppDialogBody className="flex flex-col gap-4 px-5 py-4">
        {mode === "create" && (
          <SegmentedControl<ExternalMcpFormInputMode>
            testId="mcp-form-input-mode"
            value={inputMode}
            ariaLabel={t("extensions.mcp.form.modeLabel")}
            onValueChange={(nextMode) => {
              setValidationErrorKey(null);
              setJsonValidationError(null);
              setInputMode(nextMode);
            }}
            options={[
              { value: "form", label: t("extensions.mcp.form.modeForm") },
              { value: "json", label: t("extensions.mcp.form.modeJson") },
            ]}
          />
        )}

        {isJsonMode ? (
          <JsonPasteFields
            rawJson={rawJson}
            jsonErrorId={jsonErrorId}
            parsedPreview={parsedJsonPreview}
            onChange={(next) => {
              setJsonValidationError(null);
              setRawJson(next);
            }}
          />
        ) : (
          <StandardFormFields
            draft={draft}
            nameErrorId={nameErrorId}
            commandErrorId={commandErrorId}
            urlErrorId={urlErrorId}
            hostActionsAvailable={hostActionsAvailable}
            onBrowseExecutable={onBrowseExecutable}
            onPatch={patchDraft}
          />
        )}

        {validationError && (
          <FormFieldError
            id={validationErrorId}
            role="status"
            aria-live="polite"
            data-testid="mcp-form-validation-error"
          >
            {validationError}
          </FormFieldError>
        )}
      </AppDialogBody>

      <AppDialogFooter
        flush={false}
        className="shrink-0 items-center gap-2 sm:justify-between"
      >
        <div className="inline-flex items-center gap-2">
          <ToggleSwitch
            checked={draft.enabled}
            ariaLabel={t("extensions.mcp.form.enabledLabel")}
            onCheckedChange={(enabled) => patchDraft({ enabled })}
          />
          <span className="text-sm text-muted-foreground">
            {t("extensions.mcp.form.enabledLabel")}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="default"
            onClick={onCancel}
          >
            {t("extensions.mcp.form.cancel")}
          </Button>
          <Button
            type="submit"
            variant={canClickSubmit ? "default" : "outline"}
            size="default"
            disabled={!canClickSubmit}
            data-testid="mcp-form-submit"
          >
            {submitLabel}
          </Button>
        </div>
      </AppDialogFooter>
    </form>
  );
}

// Modal wrapper hosting `ExternalMcpFormDialogBody` inside DESIGN.md AppDialogContent.
export function ExternalMcpFormDialog({
  open,
  editingConfig,
  submitting = false,
  onSubmitCreate,
  onSubmitCreateBatch,
  onSubmitUpdate,
  onClose,
}: ExternalMcpFormDialogProps) {
  const desktopHost = isDesktopHost();
  const initialDraft = useMemo(
    () =>
      editingConfig
        ? draftFromExternalMcpConfig(editingConfig)
        : createEmptyExternalMcpDraft(),
    [editingConfig],
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <AppDialogContent className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl">
        <ExternalMcpFormDialogBody
          key={buildExternalMcpFormKey(open, editingConfig)}
          mode={editingConfig ? "edit" : "create"}
          initialDraft={initialDraft}
          editingServerId={editingConfig?.id}
          submitting={submitting}
          hostActionsAvailable={desktopHost}
          onBrowseExecutable={pickProviderExecutable}
          onSubmitCreate={(input) => void onSubmitCreate(input)}
          onSubmitCreateBatch={
            onSubmitCreateBatch
              ? (inputs) => void onSubmitCreateBatch(inputs)
              : undefined
          }
          onSubmitUpdate={(input) => void onSubmitUpdate(input)}
          onCancel={onClose}
        />
      </AppDialogContent>
    </Dialog>
  );
}
