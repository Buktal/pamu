/**
 * Modal dialog for adding a new Provider Instance (multi-account built-in, remote OpenCode,
 * or Generic ACP local command) while enforcing the 64-instance ceiling with explicit guidance.
 * Reuses `providerFieldSchema` and `AcpCommandArgsEditor` to stay in lockstep with the edit form.
 */

import type {
  CreateProviderInstanceInput,
  ProviderAccentColor,
  ProviderKind,
} from "@pamu/contracts";
import { cn } from "cn";
import { AlertCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  FormField,
  FormFieldError,
  FormFieldLabel,
} from "@/components/FormField";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { AcpCommandArgsEditor } from "@/features/providers/config/AcpCommandArgsEditor";
import {
  type AddInstanceDraft,
  compileCreateInstanceInput,
  createInitialAddDraft,
  getProviderAddFields,
  type ProviderFieldDescriptor,
  validateAddInstanceDraft,
} from "@/features/providers/config/providerFieldSchema";
import {
  ALL_PROVIDER_IDS,
  MAX_PROVIDER_INSTANCES,
  PROVIDER_ACCENT_COLORS,
  PROVIDER_ACCENT_DOT_CLASS,
  PROVIDER_UI_CATALOG,
} from "@/features/providers/providerDescriptorUi";
import type { TranslationKey } from "@/i18n";
import { isImeComposing } from "@/lib/shortcuts";

export interface AddProviderInstanceDialogProps {
  open: boolean;
  existingInstanceCount: number;
  onClose: () => void;
  onCreate: (input: CreateProviderInstanceInput) => Promise<boolean>;
}

export interface AddProviderInstanceDialogBodyProps {
  existingInstanceCount: number;
  draft: AddInstanceDraft;
  argRowIds?: readonly string[];
  submitting: boolean;
  visibleError: TranslationKey | null;
  onSelectProvider: (providerKind: ProviderKind) => void;
  onDraftChange: (
    updater: (prev: AddInstanceDraft) => AddInstanceDraft,
  ) => void;
  onAddArg?: () => void;
  onRemoveArg?: (index: number) => void;
  onClose: () => void;
  onSubmit: () => void;
}

// Reads a string-valued Add-dialog field from AddInstanceDraft by schema field ID.
function readAddFieldValue(
  draft: AddInstanceDraft,
  fieldId: ProviderFieldDescriptor["id"],
): string {
  switch (fieldId) {
    case "homePath":
      return draft.homePath;
    case "serverUrl":
      return draft.serverUrl;
    case "commandPath":
      return draft.commandPath;
    default:
      return "";
  }
}

// Returns a pure draft updater for a single Add-dialog string field.
function updateAddFieldValue(
  fieldId: ProviderFieldDescriptor["id"],
  value: string,
): (prev: AddInstanceDraft) => AddInstanceDraft {
  return (prev) => {
    switch (fieldId) {
      case "homePath":
        return { ...prev, homePath: value };
      case "serverUrl":
        return { ...prev, serverUrl: value };
      case "commandPath":
        return { ...prev, commandPath: value };
      default:
        return prev;
    }
  };
}

// Pure dialog body for adding a Provider Instance (exported separately for deterministic SSR tests).
export function AddProviderInstanceDialogBody({
  existingInstanceCount,
  draft,
  argRowIds,
  submitting,
  visibleError,
  onSelectProvider,
  onDraftChange,
  onAddArg,
  onRemoveArg,
  onClose,
  onSubmit,
}: AddProviderInstanceDialogBodyProps) {
  const { t } = useTranslation();
  const atLimit = existingInstanceCount >= MAX_PROVIDER_INSTANCES;
  const canSubmit =
    !atLimit &&
    !submitting &&
    validateAddInstanceDraft(draft, existingInstanceCount) === null;
  const providerAddFields = getProviderAddFields(draft.providerKind);

  return (
    <div
      data-testid="add-provider-instance-body"
      className="flex flex-col gap-4"
    >
      {atLimit && (
        <StatusAlert
          tone="destructive"
          density="compact"
          data-testid="add-instance-limit-warning"
          icon={<AlertCircle />}
          description={t("provider.limitReachedError", {
            max: MAX_PROVIDER_INSTANCES,
          })}
        />
      )}

      {/* Provider selection grid: 5 built-ins + Generic ACP (Local Command) */}
      <FormField>
        <FormFieldLabel className="text-xs text-muted-foreground">
          {t("provider.addSelectProvider")}
        </FormFieldLabel>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {ALL_PROVIDER_IDS.map((providerId) => {
            const meta = PROVIDER_UI_CATALOG[providerId];
            const selected = draft.providerKind === providerId;
            return (
              <Pressable
                key={providerId}
                type="button"
                data-testid={`add-driver-option-${providerId}`}
                aria-pressed={selected}
                disabled={atLimit || submitting}
                onClick={() => onSelectProvider(providerId)}
                className={cn(
                  "flex flex-col gap-1 rounded-lg border p-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                  selected
                    ? "border-border-hover bg-selected text-foreground"
                    : "border-border-subtle bg-panel text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                )}
              >
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      PROVIDER_ACCENT_DOT_CLASS[meta.defaultAccentColor],
                    )}
                  />
                  <span className="truncate text-sm font-medium text-foreground">
                    {t(meta.shortNameKey)}
                  </span>
                </div>
              </Pressable>
            );
          })}
        </div>
      </FormField>

      {/* Display name & semantic accent color swatch picker */}
      <FormField>
        <FormFieldLabel
          htmlFor="add-instance-display-name"
          className="text-xs text-muted-foreground"
        >
          {t("provider.displayNameLabel")}
        </FormFieldLabel>
        <Input
          id="add-instance-display-name"
          data-testid="add-instance-name-input"
          type="text"
          disabled={atLimit || submitting}
          value={draft.displayName}
          onChange={(event) =>
            onDraftChange((prev) => ({
              ...prev,
              displayName: event.target.value,
            }))
          }
          onKeyDown={(event) => {
            if (isImeComposing(event.nativeEvent)) return;
            if (event.key === "Enter") {
              event.preventDefault();
              onSubmit();
            }
          }}
          placeholder={t("provider.displayNamePlaceholder")}
          className="h-8 border-input-border bg-input text-sm text-foreground placeholder:text-subtle-foreground"
        />
      </FormField>

      <FormField>
        <FormFieldLabel className="text-xs text-muted-foreground">
          {t("provider.accentColorLabel")}
        </FormFieldLabel>
        <div className="flex flex-wrap items-center gap-2">
          {PROVIDER_ACCENT_COLORS.map((color: ProviderAccentColor) => {
            const selected = draft.accentColor === color;
            return (
              <Pressable
                key={color}
                type="button"
                data-testid={`add-accent-${color}`}
                aria-label={color}
                aria-pressed={selected}
                disabled={atLimit || submitting}
                onClick={() =>
                  onDraftChange((prev) => ({ ...prev, accentColor: color }))
                }
                className={cn(
                  "inline-flex size-6 items-center justify-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "border-foreground bg-selected"
                    : "border-border-subtle bg-panel hover:border-border-hover",
                )}
              >
                <span
                  className={cn(
                    "size-3.5 rounded-full",
                    PROVIDER_ACCENT_DOT_CLASS[color],
                  )}
                />
              </Pressable>
            );
          })}
        </div>
      </FormField>

      {/* Schema-driven provider-specific initial shortcut fields */}
      {providerAddFields.length > 0 && (
        <div className="flex flex-col gap-2.5">
          {providerAddFields.map((field) => {
            if (field.kind === "literalArgs") {
              return (
                <AcpCommandArgsEditor
                  key={field.id}
                  args={draft.commandArgs}
                  disabled={atLimit || submitting}
                  framed={false}
                  allowReorder={false}
                  showHint={false}
                  showEmptyHint={false}
                  rowIds={argRowIds}
                  onAdd={onAddArg}
                  onRemove={onRemoveArg}
                  addButtonTestId="add-acp-arg-button"
                  inputTestIdPrefix={field.addTestId ?? "add-acp-arg-input"}
                  onChange={(nextArgs) =>
                    onDraftChange((prev) => ({
                      ...prev,
                      commandArgs: nextArgs,
                    }))
                  }
                />
              );
            }

            return (
              <FormField key={field.id} className="gap-1">
                <FormFieldLabel
                  htmlFor={field.addInputId}
                  className="text-xs text-muted-foreground"
                >
                  {t(field.labelKey)}
                </FormFieldLabel>
                <Input
                  id={field.addInputId}
                  data-testid={field.addTestId}
                  type="text"
                  disabled={atLimit || submitting}
                  value={readAddFieldValue(draft, field.id)}
                  onChange={(event) =>
                    onDraftChange(
                      updateAddFieldValue(field.id, event.target.value),
                    )
                  }
                  placeholder={
                    field.placeholderKey ? t(field.placeholderKey) : undefined
                  }
                  className="h-8 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
                />
              </FormField>
            );
          })}
        </div>
      )}

      {visibleError && !atLimit && (
        <FormFieldError data-testid="add-instance-validation-error">
          {t(visibleError, { max: MAX_PROVIDER_INSTANCES })}
        </FormFieldError>
      )}

      <AppDialogFooter>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={submitting}
          onClick={onClose}
        >
          {t("deleteThreadDialog.cancel")}
        </Button>
        <Button
          type="button"
          variant={canSubmit ? "default" : "outline"}
          size="sm"
          data-testid="add-instance-submit-button"
          disabled={!canSubmit}
          onClick={onSubmit}
        >
          {submitting && <Spinner data-icon="inline-start" />}
          {t("provider.addInstanceSubmit")}
        </Button>
      </AppDialogFooter>
    </div>
  );
}

// Renders the Add Provider Instance dialog covering 5 built-ins + Generic ACP (local command).
export function AddProviderInstanceDialog({
  open,
  existingInstanceCount,
  onClose,
  onCreate,
}: AddProviderInstanceDialogProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<AddInstanceDraft>(() =>
    createInitialAddDraft("claude"),
  );
  const [argRowIds, setArgRowIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submittedOnce, setSubmittedOnce] = useState(false);

  useEffect(() => {
    if (open) {
      setDraft(createInitialAddDraft("claude"));
      setArgRowIds([]);
      setSubmittedOnce(false);
      setSubmitting(false);
    }
  }, [open]);

  const atLimit = existingInstanceCount >= MAX_PROVIDER_INSTANCES;
  const validationError = validateAddInstanceDraft(
    draft,
    existingInstanceCount,
  );
  const visibleError = atLimit
    ? "provider.limitReachedError"
    : submittedOnce
      ? validationError
      : null;

  // Switches the selected provider while preserving any typed display name.
  const handleSelectProvider = (providerKind: ProviderKind) => {
    setArgRowIds([]);
    setDraft((prev) => ({
      ...createInitialAddDraft(providerKind),
      displayName: prev.displayName,
    }));
  };

  // Validates and submits the new provider instance payload.
  const handleSubmit = async () => {
    setSubmittedOnce(true);
    if (validationError || submitting) return;
    setSubmitting(true);
    try {
      const ok = await onCreate(compileCreateInstanceInput(draft));
      if (ok) onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !submitting) onClose();
      }}
    >
      <AppDialogContent
        showCloseButton={!submitting}
        data-testid="add-provider-instance-dialog"
        className="max-h-[85vh] overflow-y-auto sm:max-w-lg"
      >
        <DialogHeader>
          <AppDialogTitle className="text-lg">
            {t("provider.addInstanceTitle")}
          </AppDialogTitle>
          <AppDialogDescription>
            {t("provider.addInstanceDescription", {
              count: existingInstanceCount,
              max: MAX_PROVIDER_INSTANCES,
            })}
          </AppDialogDescription>
        </DialogHeader>

        <AddProviderInstanceDialogBody
          existingInstanceCount={existingInstanceCount}
          draft={draft}
          argRowIds={argRowIds}
          submitting={submitting}
          visibleError={visibleError}
          onSelectProvider={handleSelectProvider}
          onDraftChange={setDraft}
          onAddArg={() => {
            setArgRowIds((prev) => [
              ...prev,
              `new-arg-${Date.now()}-${prev.length}`,
            ]);
            setDraft((prev) => ({
              ...prev,
              commandArgs: [...prev.commandArgs, ""],
            }));
          }}
          onRemoveArg={(index) => {
            setArgRowIds((prev) => prev.filter((_, idx) => idx !== index));
            setDraft((prev) => ({
              ...prev,
              commandArgs: prev.commandArgs.filter((_, idx) => idx !== index),
            }));
          }}
          onClose={onClose}
          onSubmit={() => void handleSubmit()}
        />
      </AppDialogContent>
    </Dialog>
  );
}
