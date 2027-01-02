/**
 * Create/Edit modal dialog for user-level Pamu external MCP servers.
 * Coordinates standard Form fields, smart paste for JSON/CLI/URLs, and secret-safe
 * bidirectional Form <-> JSON switching via `useExternalMcpFormController`.
 */
import type {
  CreateExternalMcpServerInput,
  ExternalMcpServerConfig,
  UpdateExternalMcpServerInput,
} from "@pamu/contracts";
import { useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { isDesktopHost, pickProviderExecutable } from "@/agent/shell";
import { Button } from "@/components/Button";
import { FormFieldError } from "@/components/FormField";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Dialog } from "@/components/ui/dialog";
import {
  type ExternalMcpBatchCreateResult,
  JsonPasteFields,
} from "./ExternalMcpJsonPasteFields";
import { StandardFormFields } from "./ExternalMcpStandardFields";
import {
  buildExternalMcpFormKey,
  createEmptyExternalMcpDraft,
  draftFromExternalMcpConfig,
  type ExternalMcpFormDraft,
} from "./mcpHelpers";
import {
  type ExternalMcpFormInputMode,
  hasSnapshotSecrets,
  useExternalMcpFormController,
} from "./useExternalMcpFormController";

export type { ExternalMcpFormInputMode };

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

// Renders the dialog footer with the enabled switch, cancel button, and single primary submit CTA.
function ExternalMcpFormFooter({
  enabledSwitchId,
  enabled,
  submitting,
  canClickSubmit,
  submitLabel,
  onToggleEnabled,
  onCancel,
}: {
  enabledSwitchId: string;
  enabled: boolean;
  submitting: boolean;
  canClickSubmit: boolean;
  submitLabel: string;
  onToggleEnabled: (enabled: boolean) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();

  return (
    <AppDialogFooter
      flush={false}
      className="shrink-0 items-center gap-2 sm:justify-between"
    >
      <div className="inline-flex items-center gap-2">
        <ToggleSwitch
          id={enabledSwitchId}
          checked={enabled}
          disabled={submitting}
          ariaLabel={t("extensions.mcp.form.enabledLabel")}
          onCheckedChange={onToggleEnabled}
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
  const enabledSwitchId = useId();
  const controller = useExternalMcpFormController({
    mode,
    initialDraft,
    initialInputMode,
    editingServerId,
    submitting,
    onSubmitCreate,
    onSubmitCreateBatch,
    onSubmitUpdate,
  });

  const submitLabel =
    mode === "edit"
      ? t("extensions.mcp.form.save")
      : controller.isJsonMode &&
          controller.parsedJsonPreview?.ok &&
          controller.parsedJsonPreview.servers.length > 1
        ? t("extensions.mcp.form.createMultiple", {
            count: controller.parsedJsonPreview.servers.length,
          })
        : t("extensions.mcp.form.create");

  return (
    <form
      onSubmit={controller.handleSubmit}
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
          <SegmentedControl<ExternalMcpFormInputMode>
            testId="mcp-form-input-mode"
            value={controller.inputMode}
            disabled={submitting}
            ariaLabel={t("extensions.mcp.form.modeLabel")}
            onValueChange={controller.handleModeChange}
            options={[
              { value: "form", label: t("extensions.mcp.form.modeForm") },
              { value: "json", label: t("externalMcp.form.modeJson") },
            ]}
          />

          {controller.isJsonMode ? (
            <JsonPasteFields
              mode={mode}
              rawJson={controller.rawJson}
              jsonErrorId={
                controller.jsonValidationError ? validationErrorId : undefined
              }
              disabled={submitting}
              hasMaskedSecrets={hasSnapshotSecrets(controller.secretSnapshot)}
              parsedPreview={controller.parsedJsonPreview}
              onChange={controller.handleRawJsonChange}
              onFillForm={
                mode === "create" ? controller.applyJsonToForm : undefined
              }
            />
          ) : (
            <StandardFormFields
              draft={controller.draft}
              disabled={submitting}
              nameErrorId={
                controller.validationErrorKey === "validationNameRequired"
                  ? validationErrorId
                  : undefined
              }
              commandErrorId={
                controller.validationErrorKey === "validationCommandRequired"
                  ? validationErrorId
                  : undefined
              }
              urlErrorId={
                controller.validationErrorKey === "validationUrlRequired"
                  ? validationErrorId
                  : undefined
              }
              hostActionsAvailable={hostActionsAvailable}
              onBrowseExecutable={onBrowseExecutable}
              onPatch={controller.patchDraft}
            />
          )}
        </fieldset>
      </AppDialogBody>

      {controller.validationError && (
        <div className="max-h-28 shrink-0 overflow-y-auto border-t border-border-subtle px-5 py-2.5">
          <FormFieldError
            id={validationErrorId}
            role="status"
            aria-live="polite"
            data-testid="mcp-form-validation-error"
            className="whitespace-pre-wrap wrap-break-word"
          >
            {controller.validationError}
          </FormFieldError>
        </div>
      )}

      <ExternalMcpFormFooter
        enabledSwitchId={enabledSwitchId}
        enabled={controller.draft.enabled}
        submitting={submitting}
        canClickSubmit={controller.canClickSubmit}
        submitLabel={submitLabel}
        onToggleEnabled={(enabled) => controller.patchDraft({ enabled })}
        onCancel={onCancel}
      />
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
