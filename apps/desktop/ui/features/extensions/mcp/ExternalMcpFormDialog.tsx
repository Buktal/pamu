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
import { FormFieldError, FormFieldLabel } from "@/components/FormField";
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

export interface ExternalMcpFormDialogBodyProps {
  mode: "create" | "edit";
  initialDraft: ExternalMcpFormDraft;
  editingServerId?: string;
  submitting?: boolean;
  hostActionsAvailable?: boolean;
  onBrowseExecutable?: () => Promise<string | null>;
  onSubmitCreate?: (input: CreateExternalMcpServerInput) => void;
  onSubmitUpdate?: (input: UpdateExternalMcpServerInput) => void;
  onCancel: () => void;
}

export interface ExternalMcpFormDialogProps {
  open: boolean;
  editingConfig: ExternalMcpServerConfig | null;
  submitting?: boolean;
  onSubmitCreate: (input: CreateExternalMcpServerInput) => Promise<void> | void;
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

// Pure presentational form body exported for deterministic unit testing and modal rendering.
export function ExternalMcpFormDialogBody({
  mode,
  initialDraft,
  editingServerId,
  submitting = false,
  hostActionsAvailable = false,
  onBrowseExecutable,
  onSubmitCreate,
  onSubmitUpdate,
  onCancel,
}: ExternalMcpFormDialogBodyProps) {
  const { t } = useTranslation();
  const validationErrorId = useId();
  const [draft, setDraft] = useState<ExternalMcpFormDraft>(initialDraft);
  const [validationErrorKey, setValidationErrorKey] =
    useState<ReturnType<typeof validateExternalMcpDraft>>(null);
  const validationError = validationErrorKey
    ? t(`extensions.mcp.form.${validationErrorKey}`)
    : null;

  const isDirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(initialDraft),
    [draft, initialDraft],
  );
  // Allow submit when dirty (or create mode) so inline validation feedback is never deadlocked.
  const canClickSubmit = !submitting && (mode !== "edit" || isDirty);

  const patchDraft = (patch: Partial<ExternalMcpFormDraft>) => {
    setValidationErrorKey(null);
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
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

  const nameErrorId =
    validationErrorKey === "validationNameRequired"
      ? validationErrorId
      : undefined;
  const commandErrorId =
    validationErrorKey === "validationCommandRequired"
      ? validationErrorId
      : undefined;
  const urlErrorId =
    validationErrorKey === "validationUrlRequired"
      ? validationErrorId
      : undefined;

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
            onChange={(event) => patchDraft({ name: event.target.value })}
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
            onValueChange={(transportKind) => patchDraft({ transportKind })}
            options={[
              {
                value: "stdio",
                label: t("extensions.mcp.transportLabel.stdio"),
              },
              {
                value: "streamable_http",
                label: t("extensions.mcp.transportLabel.streamable_http"),
              },
              {
                value: "sse",
                label: t("extensions.mcp.transportLabel.sse"),
              },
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
              onPatch={patchDraft}
            />
          ) : (
            <RemoteTransportFields
              draft={draft}
              urlErrorId={urlErrorId}
              onPatch={patchDraft}
            />
          )}
        </div>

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
            {mode === "edit"
              ? t("extensions.mcp.form.save")
              : t("extensions.mcp.form.create")}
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
          onSubmitUpdate={(input) => void onSubmitUpdate(input)}
          onCancel={onClose}
        />
      </AppDialogContent>
    </Dialog>
  );
}
