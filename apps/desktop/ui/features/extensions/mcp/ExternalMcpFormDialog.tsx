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
import { Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppDialogContent, AppDialogTitle } from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useModalScope } from "@/state";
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

// Editable key-value row editor supporting 3-state secret placeholders (`keep` / `set` / `clear`).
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
        const isKeepingStored =
          row.sensitive && row.hasStoredSecret && row.secretAction === "keep";
        const isClearingStored =
          row.sensitive && row.hasStoredSecret && row.secretAction === "clear";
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
              className="h-8 min-w-32 flex-1 font-mono text-xs"
            />
            {isKeepingStored ? (
              <div className="flex min-w-44 flex-1 items-center justify-between gap-2 rounded-md border border-border-subtle bg-panel px-2.5 py-1.5 text-xs text-muted-foreground">
                <span data-testid={`${testIdPrefix}-stored-placeholder`}>
                  {t("extensions.mcp.form.secretStoredPlaceholder")}
                </span>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() =>
                      updateRow(row.rowId, { secretAction: "set", value: "" })
                    }
                  >
                    {t("extensions.mcp.form.secretReplaceAction")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() =>
                      updateRow(row.rowId, { secretAction: "clear", value: "" })
                    }
                  >
                    {t("extensions.mcp.form.secretClearAction")}
                  </Button>
                </div>
              </div>
            ) : isClearingStored ? (
              <div className="flex min-w-44 flex-1 items-center justify-between gap-2 rounded-md border border-border-subtle bg-warning-surface px-2.5 py-1.5 text-xs text-warning-surface-foreground">
                <span>{t("extensions.mcp.form.secretClearedHint")}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    updateRow(row.rowId, { secretAction: "keep", value: "" })
                  }
                >
                  {t("extensions.mcp.form.secretKeepAction")}
                </Button>
              </div>
            ) : (
              <Input
                type={row.sensitive ? "password" : "text"}
                value={row.value}
                placeholder={valuePlaceholder}
                onChange={(event) =>
                  updateRow(row.rowId, {
                    value: event.target.value,
                    secretAction: "set",
                  })
                }
                className="h-8 min-w-44 flex-1 font-mono text-xs"
              />
            )}

            <div className="inline-flex items-center gap-1.5">
              <Checkbox
                id={`sensitive-${row.rowId}`}
                checked={row.sensitive}
                onCheckedChange={(checked) =>
                  updateRow(row.rowId, {
                    sensitive: Boolean(checked),
                    secretAction:
                      checked && row.hasStoredSecret ? "keep" : "set",
                  })
                }
              />
              <Label
                htmlFor={`sensitive-${row.rowId}`}
                className="cursor-pointer text-xs font-normal text-muted-foreground"
              >
                {t("extensions.mcp.form.sensitiveToggle")}
              </Label>
            </div>

            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("extensions.mcp.deleteServer")}
              onClick={() =>
                onChange(rows.filter((item) => item.rowId !== row.rowId))
              }
            >
              <Trash2 className="size-3.5 text-muted-foreground" />
            </Button>
          </div>
        );
      })}

      <Button
        type="button"
        variant="outline"
        size="xs"
        onClick={addRow}
        className="w-fit gap-1.5"
      >
        <Plus className="size-3.5" />
        <span>{addLabel}</span>
      </Button>
    </div>
  );
}

// Pure presentational form body exported for deterministic unit testing and modal rendering.
export function ExternalMcpFormDialogBody({
  mode,
  initialDraft,
  editingServerId,
  submitting = false,
  onSubmitCreate,
  onSubmitUpdate,
  onCancel,
}: ExternalMcpFormDialogBodyProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<ExternalMcpFormDraft>(initialDraft);
  const [validationError, setValidationError] = useState<string | null>(null);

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

  const isKeepingBearer =
    draft.authKind === "bearer" &&
    draft.hasStoredBearerToken &&
    draft.bearerAction === "keep";
  const isClearingBearer =
    draft.authKind === "bearer" &&
    draft.hasStoredBearerToken &&
    draft.bearerAction === "clear";

  return (
    <form
      onSubmit={handleSubmit}
      data-testid="external-mcp-form-body"
      className="flex flex-col gap-4"
    >
      <AppDialogTitle>
        {mode === "edit"
          ? t("extensions.mcp.editServer")
          : t("extensions.mcp.addServer")}
      </AppDialogTitle>

      <div className="flex max-h-[65vh] flex-col gap-4 overflow-y-auto pr-1">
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
            onChange={(event) =>
              setDraft((prev) => ({ ...prev, name: event.target.value }))
            }
          />
        </div>

        <div className="flex items-center justify-between gap-3 rounded-lg border border-border-subtle bg-surface px-3 py-2">
          <span className="text-sm text-foreground">
            {t("extensions.mcp.form.enabledLabel")}
          </span>
          <ToggleSwitch
            checked={draft.enabled}
            ariaLabel={t("extensions.mcp.form.enabledLabel")}
            onCheckedChange={(enabled) =>
              setDraft((prev) => ({ ...prev, enabled }))
            }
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
            onValueChange={(transportKind) =>
              setDraft((prev) => ({ ...prev, transportKind }))
            }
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
          <>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="mcp-form-command"
                className="text-sm font-medium text-foreground"
              >
                {t("extensions.mcp.form.commandLabel")}
              </label>
              <Input
                id="mcp-form-command"
                data-testid="mcp-form-command"
                value={draft.command}
                placeholder={t("extensions.mcp.form.commandPlaceholder")}
                className="font-mono text-xs"
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, command: event.target.value }))
                }
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="mcp-form-args"
                className="text-sm font-medium text-foreground"
              >
                {t("extensions.mcp.form.argsLabel")}
              </label>
              <Textarea
                id="mcp-form-args"
                rows={3}
                value={draft.argsText}
                placeholder={t("extensions.mcp.form.argsPlaceholder")}
                className="font-mono text-xs"
                onChange={(event) =>
                  setDraft((prev) => ({
                    ...prev,
                    argsText: event.target.value,
                  }))
                }
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="mcp-form-cwd"
                className="text-sm font-medium text-foreground"
              >
                {t("extensions.mcp.form.cwdLabel")}
              </label>
              <Input
                id="mcp-form-cwd"
                value={draft.cwd}
                placeholder={t("extensions.mcp.form.cwdPlaceholder")}
                className="font-mono text-xs"
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, cwd: event.target.value }))
                }
              />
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
                onChange={(envRows) =>
                  setDraft((prev) => ({ ...prev, envRows }))
                }
              />
            </div>
          </>
        ) : (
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
                className="font-mono text-xs"
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, url: event.target.value }))
                }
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
                onValueChange={(authKind) =>
                  setDraft((prev) => ({ ...prev, authKind }))
                }
                options={[
                  { value: "none", label: t("extensions.mcp.form.authNone") },
                  {
                    value: "bearer",
                    label: t("extensions.mcp.form.authBearer"),
                  },
                  {
                    value: "custom_headers",
                    label: t("extensions.mcp.form.authCustomHeaders"),
                  },
                ]}
              />
            </div>

            {draft.authKind === "bearer" && (
              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-foreground">
                  {t("extensions.mcp.form.bearerTokenLabel")}
                </span>
                {isKeepingBearer ? (
                  <div
                    data-testid="mcp-bearer-stored-placeholder"
                    className="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-xs text-muted-foreground"
                  >
                    <span>
                      {t("extensions.mcp.form.secretStoredPlaceholder")}
                    </span>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            bearerAction: "set",
                            bearerToken: "",
                          }))
                        }
                      >
                        {t("extensions.mcp.form.secretReplaceAction")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            bearerAction: "clear",
                            bearerToken: "",
                          }))
                        }
                      >
                        {t("extensions.mcp.form.secretClearAction")}
                      </Button>
                    </div>
                  </div>
                ) : isClearingBearer ? (
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-warning-surface px-3 py-2 text-xs text-warning-surface-foreground">
                    <span>{t("extensions.mcp.form.secretClearedHint")}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          bearerAction: "keep",
                          bearerToken: "",
                        }))
                      }
                    >
                      {t("extensions.mcp.form.secretKeepAction")}
                    </Button>
                  </div>
                ) : (
                  <Input
                    type="password"
                    data-testid="mcp-form-bearer-token"
                    value={draft.bearerToken}
                    placeholder={t("extensions.mcp.form.bearerPlaceholderNew")}
                    className="font-mono text-xs"
                    onChange={(event) =>
                      setDraft((prev) => ({
                        ...prev,
                        bearerToken: event.target.value,
                        bearerAction: "set",
                      }))
                    }
                  />
                )}
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-foreground">
                {t("extensions.mcp.form.headersLabel")}
              </span>
              <KeyValueRowsEditor
                rows={draft.headerRows}
                keyPlaceholder={t("extensions.mcp.form.headerKeyPlaceholder")}
                valuePlaceholder={t(
                  "extensions.mcp.form.headerValuePlaceholder",
                )}
                addLabel={t("extensions.mcp.form.addHeader")}
                testIdPrefix="mcp-header"
                onChange={(headerRows) =>
                  setDraft((prev) => ({ ...prev, headerRows }))
                }
              />
            </div>
          </>
        )}
      </div>

      {validationError && (
        <p
          data-testid="mcp-form-validation-error"
          className="text-xs text-destructive"
        >
          {validationError}
        </p>
      )}

      <div className="flex items-center justify-end gap-2 border-t border-border-subtle pt-3">
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          {t("extensions.mcp.form.cancel")}
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={submitting}
          data-testid="mcp-form-submit"
        >
          {mode === "edit"
            ? t("extensions.mcp.form.save")
            : t("extensions.mcp.form.create")}
        </Button>
      </div>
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
  useModalScope("external-mcp-form", open);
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
      <AppDialogContent className="sm:max-w-xl">
        <ExternalMcpFormDialogBody
          key={buildExternalMcpFormKey(open, editingConfig)}
          mode={editingConfig ? "edit" : "create"}
          initialDraft={initialDraft}
          editingServerId={editingConfig?.id}
          submitting={submitting}
          onSubmitCreate={(input) => void onSubmitCreate(input)}
          onSubmitUpdate={(input) => void onSubmitUpdate(input)}
          onCancel={onClose}
        />
      </AppDialogContent>
    </Dialog>
  );
}
