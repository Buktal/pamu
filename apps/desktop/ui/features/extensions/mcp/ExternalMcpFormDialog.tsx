/**
 * Create/Edit modal dialog for user-level Pamu external MCP servers.
 * Supports `Stdio` (command, args, cwd, env rows) and remote `StreamableHttp` / `Sse` (URL,
 * auth mode None/Bearer/CustomHeaders, header rows) with 3-state secret placeholders
 * (`keep` / `set` / `clear`) so stored secrets are never echoed back in plaintext.
 */
import type {
  CreateExternalMcpServerInput,
  ExternalMcpServerConfig,
  ExternalMcpTransportKind,
  UpdateExternalMcpServerInput,
} from "@pamu/contracts";
import { FolderOpen, FolderSearch, Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  isDesktopHost,
  pickProviderExecutable,
  pickWorkspaceDirectory,
} from "@/agent/shell";
import { Button } from "@/components/Button";
import { CommandArgsEditor } from "@/components/command-args";
import { FormFieldError } from "@/components/FormField";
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
  omitHeader?: boolean;
  omitFooter?: boolean;
  onBrowseExecutable?: () => Promise<string | null>;
  onBrowseDirectory?: () => Promise<string | null>;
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

// Editable key-value row editor supporting ToggleSwitch masking and 3-state secret placeholders.
function KeyValueRowsEditor({
  rows,
  keyPlaceholder,
  valuePlaceholder,
  addLabel,
  testIdPrefix,
  onChange,
}: {
  rows: readonly EditableKeyValueRow[];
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
            className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-surface p-2"
          >
            <Input
              value={row.name}
              placeholder={keyPlaceholder}
              onChange={(event) =>
                updateRow(row.rowId, { name: event.target.value })
              }
              className="h-8 min-w-32 flex-1 font-mono text-sm"
            />
            {row.sensitive ? (
              <SecretField
                compact
                draft={secretDraft}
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
                placeholder={valuePlaceholder}
                onChange={(event) =>
                  updateRow(row.rowId, {
                    value: event.target.value,
                    secretAction: "set",
                  })
                }
                className="h-8 min-w-44 flex-1 font-mono text-sm"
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

      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={addRow}
        className="w-fit gap-1.5"
      >
        <Plus className="size-3.5" />
        <span>{addLabel}</span>
      </Button>
    </div>
  );
}

// Renders stdio transport inputs (command, literal args, cwd, and environment variables).
function StdioTransportFields({
  draft,
  hostActionsAvailable,
  onBrowseExecutable,
  onBrowseDirectory,
  onPatch,
}: {
  draft: ExternalMcpFormDraft;
  hostActionsAvailable: boolean;
  onBrowseExecutable?: () => Promise<string | null>;
  onBrowseDirectory?: () => Promise<string | null>;
  onPatch: (patch: Partial<ExternalMcpFormDraft>) => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <label
          htmlFor="mcp-form-command"
          className="text-sm font-medium text-foreground"
        >
          {t("extensions.mcp.form.commandLabel")}
        </label>
        <div className="flex items-center gap-2">
          <Input
            id="mcp-form-command"
            data-testid="mcp-form-command"
            value={draft.command}
            placeholder={t("extensions.mcp.form.commandPlaceholder")}
            className="h-8 min-w-0 flex-1 font-mono text-sm"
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

      <div className="flex flex-col gap-1.5">
        <label
          htmlFor="mcp-form-cwd"
          className="text-sm font-medium text-foreground"
        >
          {t("extensions.mcp.form.cwdLabel")}
        </label>
        <div className="flex items-center gap-2">
          <Input
            id="mcp-form-cwd"
            value={draft.cwd}
            placeholder={t("extensions.mcp.form.cwdPlaceholder")}
            className="h-8 min-w-0 flex-1 font-mono text-sm"
            onChange={(event) => onPatch({ cwd: event.target.value })}
          />
          {hostActionsAvailable && onBrowseDirectory && (
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => {
                void onBrowseDirectory().then((picked) => {
                  if (picked) onPatch({ cwd: picked });
                });
              }}
              className="shrink-0"
            >
              <FolderOpen data-icon="inline-start" />
              {t("extensions.mcp.form.browse")}
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-sm font-medium text-foreground">
          {t("extensions.mcp.form.envLabel")}
        </span>
        <KeyValueRowsEditor
          rows={draft.envRows}
          keyPlaceholder={t("extensions.mcp.form.envKeyPlaceholder")}
          valuePlaceholder={t("extensions.mcp.form.envValuePlaceholder")}
          addLabel={t("extensions.mcp.form.addEnv")}
          testIdPrefix="mcp-env"
          onChange={(envRows) => onPatch({ envRows })}
        />
      </div>
    </>
  );
}

// Renders remote HTTP/SSE transport inputs (URL, auth mode, bearer token, and conditional custom headers).
function RemoteTransportFields({
  draft,
  onPatch,
}: {
  draft: ExternalMcpFormDraft;
  onPatch: (patch: Partial<ExternalMcpFormDraft>) => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <label
          htmlFor="mcp-form-url"
          className="text-sm font-medium text-foreground"
        >
          {t("extensions.mcp.form.urlLabel")}
        </label>
        <Input
          id="mcp-form-url"
          data-testid="mcp-form-url"
          value={draft.url}
          placeholder={t("extensions.mcp.form.urlPlaceholder")}
          className="h-8 font-mono text-sm"
          onChange={(event) => onPatch({ url: event.target.value })}
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-sm font-medium text-foreground">
          {t("extensions.mcp.form.authLabel")}
        </span>
        <SegmentedControl<ExternalMcpFormDraft["authKind"]>
          value={draft.authKind}
          ariaLabel={t("extensions.mcp.form.authLabel")}
          fullWidth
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
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium text-foreground">
            {t("extensions.mcp.form.headersLabel")}
          </span>
          <KeyValueRowsEditor
            rows={draft.headerRows}
            keyPlaceholder={t("extensions.mcp.form.headerKeyPlaceholder")}
            valuePlaceholder={t("extensions.mcp.form.headerValuePlaceholder")}
            addLabel={t("extensions.mcp.form.addHeader")}
            testIdPrefix="mcp-header"
            onChange={(headerRows) => onPatch({ headerRows })}
          />
        </div>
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
  omitHeader = false,
  omitFooter = false,
  onBrowseExecutable,
  onBrowseDirectory,
  onSubmitCreate,
  onSubmitUpdate,
  onCancel,
}: ExternalMcpFormDialogBodyProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<ExternalMcpFormDraft>(initialDraft);
  const [validationError, setValidationError] = useState<string | null>(null);

  const isDirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(initialDraft),
    [draft, initialDraft],
  );
  // Allow submit when dirty (or create mode) so inline validation feedback is never deadlocked.
  const canClickSubmit = !submitting && (mode !== "edit" || isDirty);

  const patchDraft = (patch: Partial<ExternalMcpFormDraft>) => {
    setValidationError(null);
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const errKey = validateExternalMcpDraft(draft);
    if (errKey) {
      setValidationError(t(`extensions.mcp.form.${errKey}`));
      return;
    }
    setValidationError(null);
    if (mode === "edit" && editingServerId && onSubmitUpdate) {
      onSubmitUpdate(buildUpdateExternalMcpInput(editingServerId, draft));
    } else if (onSubmitCreate) {
      onSubmitCreate(buildCreateExternalMcpInput(draft));
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      data-testid="external-mcp-form-body"
      className="flex min-h-0 flex-1 flex-col gap-4"
    >
      {!omitHeader && (
        <AppDialogHeader>
          <AppDialogTitle>
            {mode === "edit"
              ? t("extensions.mcp.editServer")
              : t("extensions.mcp.addServer")}
          </AppDialogTitle>
        </AppDialogHeader>
      )}

      <AppDialogBody className="-mx-5 flex flex-col gap-4 px-5 py-1">
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="mcp-form-name"
            className="text-sm font-medium text-foreground"
          >
            {t("extensions.mcp.form.nameLabel")}
          </label>
          <Input
            id="mcp-form-name"
            data-testid="mcp-form-name"
            value={draft.name}
            placeholder={t("extensions.mcp.form.namePlaceholder")}
            className="h-8 text-sm"
            onChange={(event) => patchDraft({ name: event.target.value })}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium text-foreground">
            {t("extensions.mcp.form.transportLabel")}
          </span>
          <SegmentedControl<ExternalMcpTransportKind>
            value={draft.transportKind}
            ariaLabel={t("extensions.mcp.form.transportLabel")}
            fullWidth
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

        {draft.transportKind === "stdio" ? (
          <StdioTransportFields
            draft={draft}
            hostActionsAvailable={hostActionsAvailable}
            onBrowseExecutable={onBrowseExecutable}
            onBrowseDirectory={onBrowseDirectory}
            onPatch={patchDraft}
          />
        ) : (
          <RemoteTransportFields draft={draft} onPatch={patchDraft} />
        )}
      </AppDialogBody>

      {validationError && (
        <FormFieldError data-testid="mcp-form-validation-error">
          {validationError}
        </FormFieldError>
      )}

      {!omitFooter && (
        <AppDialogFooter className="shrink-0 items-center gap-2 sm:justify-between">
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
      )}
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
  const { t } = useTranslation();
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
      <AppDialogContent className="flex max-h-[85dvh] flex-col gap-4 overflow-hidden sm:max-w-xl">
        <AppDialogHeader>
          <AppDialogTitle>
            {editingConfig
              ? t("extensions.mcp.editServer")
              : t("extensions.mcp.addServer")}
          </AppDialogTitle>
        </AppDialogHeader>
        <ExternalMcpFormDialogBody
          key={buildExternalMcpFormKey(open, editingConfig)}
          mode={editingConfig ? "edit" : "create"}
          initialDraft={initialDraft}
          editingServerId={editingConfig?.id}
          submitting={submitting}
          hostActionsAvailable={desktopHost}
          omitHeader
          omitFooter={false}
          onBrowseExecutable={pickProviderExecutable}
          onBrowseDirectory={pickWorkspaceDirectory}
          onSubmitCreate={(input) => void onSubmitCreate(input)}
          onSubmitUpdate={(input) => void onSubmitUpdate(input)}
          onCancel={onClose}
        />
      </AppDialogContent>
    </Dialog>
  );
}
