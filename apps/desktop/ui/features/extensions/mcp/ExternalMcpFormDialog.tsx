/**
 * Create/Edit modal dialog for user-level Pamu external MCP servers.
 * Supports `Stdio` (command, args, env rows) and remote `StreamableHttp` / `Sse` (URL,
 * auth mode None/Bearer/CustomHeaders, header rows) with 3-state secret placeholders
 * (`keep` / `set` / `clear`) so stored secrets are never echoed back in plaintext.
 */
import {
  type CreateExternalMcpServerInput,
  type ExternalMcpServerConfig,
  type ExternalMcpTransportKind,
  MAX_EXTERNAL_MCP_ENV_VARS,
  MAX_EXTERNAL_MCP_HEADERS,
  type UpdateExternalMcpServerInput,
} from "@pamu/contracts";
import { isEqual } from "es-toolkit";
import { FolderSearch } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isDesktopHost, pickProviderExecutable } from "@/agent/shell";
import { Button } from "@/components/Button";
import { CommandArgsEditor } from "@/components/command-args";
import { FormFieldError, FormFieldLabel } from "@/components/FormField";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import {
  SecretField,
  type SecretKeyValueRow,
  SecretKeyValueRowsEditor,
} from "@/components/secret-field";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import i18n, { extractErrorMessage } from "@/i18n";
import {
  type ExternalMcpBatchCreateResult,
  formatBatchCreateOutcomeError,
  formatMcpJsonPasteError,
  JsonPasteFields,
} from "./ExternalMcpJsonPasteFields";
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
  parseMcpJsonSnippet,
  pruneCreatedMcpJsonEntries,
} from "./mcpJsonPaste";

export type ExternalMcpFormInputMode = "form" | "json";

// Mirrors Rust bounds from core/provider-api/src/{instances/mod.rs,external_mcp/config.rs}.
const MAX_EXTERNAL_MCP_KV_NAME_BYTES = 128;
const MAX_EXTERNAL_MCP_KV_VALUE_BYTES = 8192;

export interface ExternalMcpFormDialogBodyProps {
  mode: "create" | "edit";
  initialDraft: ExternalMcpFormDraft;
  initialInputMode?: ExternalMcpFormInputMode;
  editingServerId?: string;
  submitting?: boolean;
  hostActionsAvailable?: boolean;
  onBrowseExecutable?: () => Promise<string | null>;
  onSubmitCreate?: (input: CreateExternalMcpServerInput) => void;
  onSubmitCreateBatch?: (
    inputs: CreateExternalMcpServerInput[],
  ) => Promise<ExternalMcpBatchCreateResult>;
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
  ) => Promise<ExternalMcpBatchCreateResult>;
  onSubmitUpdate: (input: UpdateExternalMcpServerInput) => Promise<void> | void;
  onClose: () => void;
}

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

// Renders remote HTTP/SSE transport inputs (URL, auth mode, bearer token, and conditional custom headers).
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

      {draft.authKind !== "none" && (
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
function StandardFormFields({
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

// Runs a JSON-mode batch creation request with stale-response and double-submit protection.
function dispatchBatchCreate(params: {
  inputs: CreateExternalMcpServerInput[];
  onSubmitCreateBatch: (
    inputs: CreateExternalMcpServerInput[],
  ) => Promise<ExternalMcpBatchCreateResult>;
  submitGenRef: React.RefObject<number>;
  submittingRef: React.RefObject<boolean>;
  mountedRef: React.RefObject<boolean>;
  setRawJson: React.Dispatch<React.SetStateAction<string>>;
  setJsonValidationError: (msg: string | null) => void;
}): void {
  const {
    inputs,
    onSubmitCreateBatch,
    submitGenRef,
    submittingRef,
    mountedRef,
    setRawJson,
    setJsonValidationError,
  } = params;
  submittingRef.current = true;
  const submitGen = ++submitGenRef.current;
  void onSubmitCreateBatch(inputs)
    .then((outcome) => {
      if (!mountedRef.current || submitGenRef.current !== submitGen) return;
      if (
        outcome.status === "completed" &&
        outcome.createdNames.length > 0 &&
        outcome.failed.length > 0
      ) {
        setRawJson((prev) =>
          pruneCreatedMcpJsonEntries(prev, outcome.createdNames),
        );
      }
      const message = formatBatchCreateOutcomeError(outcome, i18n.t);
      if (message) {
        setJsonValidationError(message);
      }
    })
    .catch((error) => {
      if (!mountedRef.current || submitGenRef.current !== submitGen) return;
      setJsonValidationError(
        i18n.t("extensions.mcp.form.batchCreateFailed", {
          failed: extractErrorMessage(error) ?? String(error),
        }),
      );
    })
    .finally(() => {
      if (submitGenRef.current === submitGen) {
        submittingRef.current = false;
      }
    });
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
  const enabledSwitchId = useId();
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
  const submitGenRef = useRef(0);
  const batchSubmittingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitGenRef.current += 1;
      batchSubmittingRef.current = false;
    };
  }, []);

  const isJsonMode = mode === "create" && inputMode === "json";
  const validationError = isJsonMode
    ? jsonValidationError
    : validationErrorKey
      ? t(`extensions.mcp.form.${validationErrorKey}`)
      : null;
  const parsedJsonPreview = useMemo(
    () =>
      isJsonMode && rawJson.trim().length > 0
        ? parseMcpJsonSnippet(rawJson, true)
        : null,
    [isJsonMode, rawJson],
  );
  const isDirty = useMemo(
    () => !isEqual(draft, initialDraft),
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
    if (submitting || batchSubmittingRef.current) return;
    if (isJsonMode) {
      const result = parseMcpJsonSnippet(rawJson, draft.enabled);
      if (!result.ok) {
        setJsonValidationError(formatMcpJsonPasteError(result, t));
        return;
      }
      setJsonValidationError(null);
      const inputs = result.servers.map((entry) => entry.input);
      if (onSubmitCreateBatch) {
        dispatchBatchCreate({
          inputs,
          onSubmitCreateBatch,
          submitGenRef,
          submittingRef: batchSubmittingRef,
          mountedRef,
          setRawJson,
          setJsonValidationError,
        });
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
        <fieldset
          disabled={submitting}
          className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0"
        >
          {mode === "create" && (
            <SegmentedControl<ExternalMcpFormInputMode>
              testId="mcp-form-input-mode"
              value={inputMode}
              disabled={submitting}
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
              disabled={submitting}
              parsedPreview={parsedJsonPreview}
              onChange={(next) => {
                setJsonValidationError(null);
                setRawJson(next);
              }}
            />
          ) : (
            <StandardFormFields
              draft={draft}
              disabled={submitting}
              nameErrorId={nameErrorId}
              commandErrorId={commandErrorId}
              urlErrorId={urlErrorId}
              hostActionsAvailable={hostActionsAvailable}
              onBrowseExecutable={onBrowseExecutable}
              onPatch={patchDraft}
            />
          )}
        </fieldset>
      </AppDialogBody>

      {validationError && (
        <div className="max-h-28 shrink-0 overflow-y-auto border-t border-border-subtle px-5 py-2.5">
          <FormFieldError
            id={validationErrorId}
            role="status"
            aria-live="polite"
            data-testid="mcp-form-validation-error"
            className="whitespace-pre-wrap break-words"
          >
            {validationError}
          </FormFieldError>
        </div>
      )}

      <AppDialogFooter
        flush={false}
        className="shrink-0 items-center gap-2 sm:justify-between"
      >
        <div className="inline-flex items-center gap-2">
          <ToggleSwitch
            id={enabledSwitchId}
            checked={draft.enabled}
            disabled={submitting}
            ariaLabel={t("extensions.mcp.form.enabledLabel")}
            onCheckedChange={(enabled) => patchDraft({ enabled })}
          />
          <label
            htmlFor={enabledSwitchId}
            className="cursor-pointer text-sm text-muted-foreground select-none"
          >
            {t("extensions.mcp.form.enabledLabel")}
          </label>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="default"
            disabled={submitting}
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
        if (!nextOpen && !submitting) onClose();
      }}
    >
      <AppDialogContent className="flex max-h-[85dvh] max-w-xl flex-col gap-0 overflow-hidden p-0">
        <ExternalMcpFormDialogBody
          key={buildExternalMcpFormKey(open, editingConfig)}
          mode={editingConfig ? "edit" : "create"}
          initialDraft={initialDraft}
          editingServerId={editingConfig?.id}
          submitting={submitting}
          hostActionsAvailable={desktopHost}
          onBrowseExecutable={pickProviderExecutable}
          onSubmitCreate={(input) => void onSubmitCreate(input)}
          onSubmitCreateBatch={onSubmitCreateBatch}
          onSubmitUpdate={(input) => void onSubmitUpdate(input)}
          onCancel={onClose}
        />
      </AppDialogContent>
    </Dialog>
  );
}
