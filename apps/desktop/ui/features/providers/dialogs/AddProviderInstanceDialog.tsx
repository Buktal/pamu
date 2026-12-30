/**
 * Modal dialog for adding a new Provider Instance (multi-account built-in, remote OpenCode,
 * or Generic ACP local command) while enforcing the 64-instance ceiling with explicit guidance.
 * Reuses `providerFieldSchema` and `AcpCommandArgsEditor` to stay in lockstep with the edit form.
 */

import type {
  CreateProviderInstanceInput,
  ProviderKind,
} from "@pamu/contracts";
import { cn } from "cn";
import { AlertCircle, Check, FolderOpen, FolderSearch } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar, AgentAvatarColorPicker } from "@/components/agent-avatar";
import { Button, Pressable } from "@/components/Button";
import {
  FormField,
  FormFieldError,
  FormFieldLabel,
} from "@/components/FormField";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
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
  buildAccentColorLabels,
  MAX_PROVIDER_INSTANCES,
  PROVIDER_UI_CATALOG,
} from "@/features/providers/providerDescriptorUi";
import type { TranslationKey } from "@/i18n";
import { isImeComposing } from "@/lib/shortcuts";

export interface AddProviderInstanceDialogProps {
  open: boolean;
  initialProviderKind?: ProviderKind;
  existingInstanceCount: number;
  hostActionsAvailable?: boolean;
  onBrowseExecutable?: () => Promise<string | null>;
  onBrowseDirectory?: () => Promise<string | null>;
  onClose: () => void;
  onCreate: (input: CreateProviderInstanceInput) => Promise<boolean>;
}

export interface AddProviderInstanceDialogBodyProps {
  existingInstanceCount: number;
  draft: AddInstanceDraft;
  argRowIds?: readonly string[];
  submitting: boolean;
  visibleError: TranslationKey | null;
  omitFooter?: boolean;
  onSelectProvider: (providerKind: ProviderKind) => void;
  onDraftChange: (
    updater: (prev: AddInstanceDraft) => AddInstanceDraft,
  ) => void;
  onAddArg?: () => void;
  onRemoveArg?: (index: number) => void;
  onBrowseExecutable?: () => Promise<string | null>;
  onBrowseDirectory?: () => Promise<string | null>;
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
  omitFooter = false,
  onSelectProvider,
  onDraftChange,
  onAddArg,
  onRemoveArg,
  onBrowseExecutable,
  onBrowseDirectory,
  onClose,
  onSubmit,
}: AddProviderInstanceDialogBodyProps) {
  const { t } = useTranslation();
  const validationErrorId = useId();
  const atLimit = existingInstanceCount >= MAX_PROVIDER_INSTANCES;
  const activeError = visibleError && !atLimit ? visibleError : null;
  const displayNameInvalid = activeError === "provider.displayNameRequired";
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
        <FormFieldLabel className="text-sm text-muted-foreground">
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
                  "flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                  selected
                    ? "border-primary bg-selected text-foreground"
                    : "border-transparent bg-surface-recessed text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                )}
              >
                <AgentAvatar
                  color={meta.defaultAccentColor}
                  providerKind={providerId}
                  state="idle"
                  motionPaused={atLimit || submitting}
                  className="size-5"
                />
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                  {t(meta.shortNameKey)}
                </span>
                {selected && (
                  <Check className="size-3.5 shrink-0 text-primary-surface-foreground" />
                )}
              </Pressable>
            );
          })}
        </div>
      </FormField>

      {/* Display name & compact accent swatch strip */}
      <FormField data-invalid={displayNameInvalid || undefined}>
        <FormFieldLabel
          htmlFor="add-instance-display-name"
          className="text-sm text-muted-foreground"
        >
          {t("provider.displayNameLabel")}
        </FormFieldLabel>
        <Input
          id="add-instance-display-name"
          data-testid="add-instance-name-input"
          type="text"
          disabled={atLimit || submitting}
          aria-invalid={displayNameInvalid || undefined}
          aria-describedby={displayNameInvalid ? validationErrorId : undefined}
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
        <FormFieldLabel className="text-sm text-muted-foreground">
          {t("provider.accentColorLabel")}
        </FormFieldLabel>
        <AgentAvatarColorPicker
          value={draft.accentColor}
          disabled={atLimit || submitting}
          ariaLabel={t("provider.accentColorLabel")}
          colorLabels={buildAccentColorLabels(t)}
          testIdPrefix="add-accent"
          onChange={(color) =>
            onDraftChange((prev) => ({ ...prev, accentColor: color }))
          }
        />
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

            const browseHandler =
              field.id === "commandPath"
                ? onBrowseExecutable
                : field.id === "homePath"
                  ? onBrowseDirectory
                  : undefined;

            const isFieldInvalid =
              (activeError === "provider.acpCommandRequired" &&
                field.id === "commandPath") ||
              (activeError === "provider.invalidServerUrl" &&
                field.id === "serverUrl");

            return (
              <FormField
                key={field.id}
                className="gap-1"
                data-invalid={isFieldInvalid || undefined}
              >
                <FormFieldLabel
                  htmlFor={field.addInputId}
                  className="text-sm text-muted-foreground"
                >
                  {t(field.labelKey)}
                </FormFieldLabel>
                <div className="flex items-center gap-2">
                  <Input
                    id={field.addInputId}
                    data-testid={field.addTestId}
                    type="text"
                    disabled={atLimit || submitting}
                    aria-invalid={isFieldInvalid || undefined}
                    aria-describedby={
                      isFieldInvalid ? validationErrorId : undefined
                    }
                    value={readAddFieldValue(draft, field.id)}
                    onChange={(event) =>
                      onDraftChange(
                        updateAddFieldValue(field.id, event.target.value),
                      )
                    }
                    placeholder={
                      field.placeholderKey ? t(field.placeholderKey) : undefined
                    }
                    className="h-8 min-w-0 flex-1 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
                  />
                  {browseHandler && (
                    <Button
                      type="button"
                      variant="outline"
                      size="lg"
                      disabled={atLimit || submitting}
                      onClick={() => {
                        void browseHandler().then((picked) => {
                          if (picked) {
                            onDraftChange(
                              updateAddFieldValue(field.id, picked),
                            );
                          }
                        });
                      }}
                      className="shrink-0"
                    >
                      {field.id === "commandPath" ? (
                        <FolderSearch data-icon="inline-start" />
                      ) : (
                        <FolderOpen data-icon="inline-start" />
                      )}
                      {t("provider.browse")}
                    </Button>
                  )}
                </div>
              </FormField>
            );
          })}
        </div>
      )}

      {activeError && (
        <FormFieldError
          id={validationErrorId}
          role="status"
          aria-live="polite"
          data-testid="add-instance-validation-error"
        >
          {t(activeError, { max: MAX_PROVIDER_INSTANCES })}
        </FormFieldError>
      )}

      {!omitFooter && (
        <AppDialogFooter>
          <Button
            type="button"
            variant="outline"
            size="default"
            disabled={submitting}
            onClick={onClose}
          >
            {t("deleteThreadDialog.cancel")}
          </Button>
          <Button
            type="button"
            variant={canSubmit ? "default" : "outline"}
            size="default"
            data-testid="add-instance-submit-button"
            disabled={!canSubmit}
            onClick={onSubmit}
          >
            {submitting && <AppSpinner data-icon="inline-start" />}
            {t("provider.addInstanceSubmit")}
          </Button>
        </AppDialogFooter>
      )}
    </div>
  );
}

// Renders the Add Provider Instance dialog covering 5 built-ins + Generic ACP (local command).
export function AddProviderInstanceDialog({
  open,
  initialProviderKind = "claude",
  existingInstanceCount,
  hostActionsAvailable = false,
  onBrowseExecutable,
  onBrowseDirectory,
  onClose,
  onCreate,
}: AddProviderInstanceDialogProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<AddInstanceDraft>(() =>
    createInitialAddDraft(initialProviderKind),
  );
  const [argRowIds, setArgRowIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submittedOnce, setSubmittedOnce] = useState(false);

  useEffect(() => {
    if (open) {
      setDraft(createInitialAddDraft(initialProviderKind));
      setArgRowIds([]);
      setSubmittedOnce(false);
      setSubmitting(false);
    }
  }, [initialProviderKind, open]);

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
        className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <AppDialogHeader flush>
          <AppDialogTitle>{t("provider.addInstanceTitle")}</AppDialogTitle>
          <AppDialogDescription>
            {t("provider.addInstanceDescription", {
              count: existingInstanceCount,
              max: MAX_PROVIDER_INSTANCES,
            })}
          </AppDialogDescription>
        </AppDialogHeader>

        <AppDialogBody className="px-5 py-4">
          <AddProviderInstanceDialogBody
            existingInstanceCount={existingInstanceCount}
            draft={draft}
            argRowIds={argRowIds}
            submitting={submitting}
            visibleError={visibleError}
            omitFooter
            onSelectProvider={handleSelectProvider}
            onDraftChange={setDraft}
            onBrowseExecutable={
              hostActionsAvailable ? onBrowseExecutable : undefined
            }
            onBrowseDirectory={
              hostActionsAvailable ? onBrowseDirectory : undefined
            }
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
        </AppDialogBody>

        <AppDialogFooter flush={false} className="shrink-0">
          <Button
            type="button"
            variant="outline"
            size="default"
            disabled={submitting}
            onClick={onClose}
          >
            {t("deleteThreadDialog.cancel")}
          </Button>
          <Button
            type="button"
            variant={
              !atLimit && !submitting && !validationError
                ? "default"
                : "outline"
            }
            size="default"
            data-testid="add-instance-submit-button"
            disabled={atLimit || submitting || validationError !== null}
            onClick={() => void handleSubmit()}
          >
            {submitting && <AppSpinner data-icon="inline-start" />}
            {t("provider.addInstanceSubmit")}
          </Button>
        </AppDialogFooter>
      </AppDialogContent>
    </Dialog>
  );
}
