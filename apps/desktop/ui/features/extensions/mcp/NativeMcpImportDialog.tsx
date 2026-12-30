/**
 * Confirmation modal for one-click import of a read-only provider-native MCP configuration
 * into Pamu's managed user external MCP list.
 * Uses a structured `p-0 gap-0` dialog shell with a single recessed config summary container,
 * preserves `${env:VAR}` references, prompts explicit secret fills inline for redacted literal
 * credentials, and guards same-name conflicts with rename or explicit overwrite.
 */
import type {
  ExternalMcpServerConfig,
  ImportNativeMcpServerRequest,
  McpServerState,
  NativeMcpImportPreview,
  NativeMcpKeyValueEntry,
  NativeMcpSecretFill,
} from "@pamu/contracts";
import { Download, Eye, EyeOff, ShieldAlert } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppCheckbox, FormFieldLabel } from "@/components/FormField";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

export interface NativeImportConflictContext {
  matchingUserServer: Pick<ExternalMcpServerConfig, "id" | "name"> | null;
  shadowsWorkspaceServer: boolean;
  sameNameAsNative: boolean;
  suggestedUniqueName: string;
}

export interface NativeMcpImportDialogBodyProps {
  preview: NativeMcpImportPreview;
  existingUserServers: readonly Pick<ExternalMcpServerConfig, "id" | "name">[];
  workspaceServers: readonly Pick<McpServerState, "name">[];
  submitting?: boolean;
  onSubmitImport: (request: ImportNativeMcpServerRequest) => void;
  onCancel: () => void;
}

export interface NativeMcpImportDialogProps {
  open: boolean;
  preview: NativeMcpImportPreview | null;
  existingUserServers: readonly Pick<ExternalMcpServerConfig, "id" | "name">[];
  workspaceServers: readonly Pick<McpServerState, "name">[];
  submitting?: boolean;
  onSubmitImport: (
    request: ImportNativeMcpServerRequest,
  ) => Promise<void> | void;
  onClose: () => void;
}

// Suggests a collision-free target name when importing a native MCP whose name already exists in Pamu.
export function suggestUniqueNativeImportName(
  sourceName: string,
  existingUserNames: ReadonlySet<string>,
): string {
  const base = sourceName.trim() || "mcp";
  if (!existingUserNames.has(base.toLowerCase())) {
    return base;
  }
  const firstCandidate = `${base}-imported`;
  if (!existingUserNames.has(firstCandidate.toLowerCase())) {
    return firstCandidate;
  }
  for (let suffix = 2; suffix <= 99; suffix += 1) {
    const candidate = `${base}-imported-${suffix}`;
    if (!existingUserNames.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `${base}-${Date.now()}`;
}

// Computes same-name conflict and override/coexistence relationships for a candidate import target name.
export function deriveNativeImportConflictContext(params: {
  preview: NativeMcpImportPreview;
  targetName: string;
  existingUserServers: readonly Pick<ExternalMcpServerConfig, "id" | "name">[];
  workspaceServers: readonly Pick<McpServerState, "name">[];
}): NativeImportConflictContext {
  const { preview, targetName, existingUserServers, workspaceServers } = params;
  const trimmed = targetName.trim().toLowerCase();
  const existingNames = new Set(
    existingUserServers.map((srv) => srv.name.trim().toLowerCase()),
  );
  const matchingUserServer =
    trimmed.length > 0
      ? (existingUserServers.find(
          (srv) => srv.name.trim().toLowerCase() === trimmed,
        ) ?? null)
      : null;
  const shadowsWorkspaceServer =
    trimmed.length > 0 &&
    workspaceServers.some((srv) => srv.name.trim().toLowerCase() === trimmed);
  const sameNameAsNative =
    trimmed.length > 0 && trimmed === preview.sourceName.trim().toLowerCase();

  return {
    matchingUserServer,
    shadowsWorkspaceServer,
    sameNameAsNative,
    suggestedUniqueName: suggestUniqueNativeImportName(
      preview.sourceName,
      existingNames,
    ),
  };
}

// Builds a typed `ImportNativeMcpServerRequest` from user-confirmed name, conflict choice, and secret fills.
export function buildNativeImportRequest(params: {
  preview: NativeMcpImportPreview;
  targetName: string;
  enabled: boolean;
  overwriteExisting: boolean;
  envFillValues: Readonly<Record<string, string>>;
  headerFillValues: Readonly<Record<string, string>>;
}): ImportNativeMcpServerRequest {
  const envFills: NativeMcpSecretFill[] = Object.entries(params.envFillValues)
    .map(([name, value]) => ({ name, value: value.trim(), sensitive: true }))
    .filter((entry) => entry.value.length > 0);
  const headerFills: NativeMcpSecretFill[] = Object.entries(
    params.headerFillValues,
  )
    .map(([name, value]) => ({ name, value: value.trim(), sensitive: true }))
    .filter((entry) => entry.value.length > 0);

  return {
    provider: params.preview.provider,
    sourceName: params.preview.sourceName,
    targetName: params.targetName.trim() || params.preview.sourceName,
    enabled: params.enabled,
    conflictStrategy: params.overwriteExisting
      ? "overwrite_existing"
      : "fail_on_conflict",
    envFills,
    headerFills,
  };
}

// Renders hairline-divided preserved env vars or HTTP headers (including `${env:VAR}` refs).
function PreservedKeyValueList({
  label,
  entries,
}: {
  label: string;
  entries: readonly NativeMcpKeyValueEntry[];
}) {
  if (entries.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 border-t border-border/50 pt-2.5">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <dl className="flex flex-col divide-y divide-border/50">
        {entries.map((entry) => (
          <div
            key={entry.name}
            className="flex flex-wrap items-baseline justify-between gap-2 py-1 font-mono text-xs first:pt-0 last:pb-0"
          >
            <dt className="font-medium text-foreground">{entry.name}</dt>
            <dd className="min-w-0 truncate text-muted-foreground">
              {entry.value ?? ""}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

// Renders secret fill inputs with show/hide toggles (helpful when entering `${env:VAR}` refs).
function RedactedSecretInputs({
  entries,
  idPrefix,
  testIdPrefix,
  values,
  placeholder,
  disabled,
  onChangeValue,
}: {
  entries: readonly NativeMcpKeyValueEntry[];
  idPrefix: string;
  testIdPrefix: string;
  values: Readonly<Record<string, string>>;
  placeholder: string;
  disabled: boolean;
  onChangeValue: (name: string, nextValue: string) => void;
}) {
  const { t } = useTranslation();
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const toggleReveal = (name: string) => {
    setRevealed((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  return (
    <>
      {entries.map((entry) => {
        const isShown = revealed.has(entry.name);
        return (
          <div key={entry.name} className="flex flex-col gap-1.5">
            <FormFieldLabel
              htmlFor={`${idPrefix}-${entry.name}`}
              className="font-mono text-sm text-foreground"
            >
              {entry.name}
            </FormFieldLabel>
            <div className="flex items-center gap-1.5">
              <Input
                id={`${idPrefix}-${entry.name}`}
                type={isShown ? "text" : "password"}
                data-testid={`${testIdPrefix}-${entry.name}`}
                value={values[entry.name] ?? ""}
                disabled={disabled}
                placeholder={placeholder}
                onChange={(event) =>
                  onChangeValue(entry.name, event.target.value)
                }
                className="h-8 min-w-0 flex-1 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-md"
                disabled={disabled}
                aria-label={
                  isShown
                    ? t("extensions.mcp.importDialog.secretHideValue")
                    : t("extensions.mcp.importDialog.secretShowValue")
                }
                data-testid={`${testIdPrefix}-toggle-${entry.name}`}
                onClick={() => toggleReveal(entry.name)}
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                {isShown ? <EyeOff /> : <Eye />}
              </Button>
            </div>
          </div>
        );
      })}
    </>
  );
}

// Single recessed summary block for the extracted native config without nested pills or sub-cards.
function ExtractedConfigPreviewCard({
  preview,
}: {
  preview: NativeMcpImportPreview;
}) {
  const { t } = useTranslation();
  const preservedEnv = preview.env.filter((entry) => !entry.redacted);
  const preservedHeaders = preview.headers.filter((entry) => !entry.redacted);
  const commandSummary = [preview.command ?? "", ...preview.args]
    .filter((part) => part.length > 0)
    .join(" ");

  return (
    <div
      data-testid="native-import-config-preview"
      className="flex flex-col gap-2.5 rounded-lg bg-surface-recessed p-3.5 text-sm"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="font-medium text-foreground">
          {preview.sourceLabel}
          <span className="mx-1.5 text-subtle-foreground">·</span>
          <span className="font-normal text-muted-foreground">
            {t(`extensions.mcp.transportLabel.${preview.transportKind}`)}
          </span>
        </span>
        <span className="truncate font-mono text-xs text-subtle-foreground">
          {preview.sourcePath}
        </span>
      </div>

      <dl className="flex flex-col gap-1.5 border-t border-border/50 pt-2.5">
        {preview.transportKind === "stdio" ? (
          <>
            <div className="flex flex-wrap items-baseline gap-2">
              <dt className="shrink-0 text-muted-foreground">
                {t("extensions.mcp.form.commandLabel")}:
              </dt>
              <dd className="min-w-0 break-words [overflow-wrap:anywhere] font-mono text-xs text-foreground">
                {commandSummary}
              </dd>
            </div>
            {preview.droppedCwd && (
              <p
                data-testid="native-import-dropped-cwd-notice"
                className="m-0 text-xs text-subtle-foreground"
              >
                {t("extensions.mcp.importDialog.droppedCwdNotice")}
              </p>
            )}
          </>
        ) : (
          <div className="flex flex-wrap items-baseline gap-2">
            <dt className="shrink-0 text-muted-foreground">
              {t("extensions.mcp.form.urlLabel")}:
            </dt>
            <dd className="min-w-0 break-words [overflow-wrap:anywhere] font-mono text-xs text-foreground">
              {preview.url ?? ""}
            </dd>
          </div>
        )}
      </dl>

      <PreservedKeyValueList
        label={t("extensions.mcp.importDialog.preservedEnvLabel")}
        entries={preservedEnv}
      />
      <PreservedKeyValueList
        label={t("extensions.mcp.importDialog.preservedHeadersLabel")}
        entries={preservedHeaders}
      />
    </div>
  );
}

// Presentational import confirmation form shared by `NativeMcpImportDialog`.
export function NativeMcpImportDialogBody({
  preview,
  existingUserServers,
  workspaceServers,
  submitting = false,
  onSubmitImport,
  onCancel,
}: NativeMcpImportDialogBodyProps) {
  const { t } = useTranslation();
  const [targetName, setTargetName] = useState(preview.sourceName);
  const [enabled, setEnabled] = useState(preview.nativeEnabled);
  const [overwriteExisting, setOverwriteExisting] = useState(false);
  const [envFillValues, setEnvFillValues] = useState<Record<string, string>>(
    () => ({}),
  );
  const [headerFillValues, setHeaderFillValues] = useState<
    Record<string, string>
  >(() => ({}));

  const conflict = useMemo(
    () =>
      deriveNativeImportConflictContext({
        preview,
        targetName,
        existingUserServers,
        workspaceServers,
      }),
    [existingUserServers, preview, targetName, workspaceServers],
  );

  const redactedEnvEntries = useMemo(
    () => preview.env.filter((entry) => entry.redacted),
    [preview.env],
  );
  const redactedHeaderEntries = useMemo(
    () => preview.headers.filter((entry) => entry.redacted),
    [preview.headers],
  );
  const hasUrlRedaction = preview.redactedFields.includes("url");
  const hasAnyRedaction =
    redactedEnvEntries.length > 0 ||
    redactedHeaderEntries.length > 0 ||
    hasUrlRedaction;

  const trimmedName = targetName.trim();
  const blockedByConflict =
    conflict.matchingUserServer !== null && !overwriteExisting;
  const canSubmit = !submitting && trimmedName.length > 0 && !blockedByConflict;

  const handleConfirm = () => {
    if (!canSubmit) return;
    onSubmitImport(
      buildNativeImportRequest({
        preview,
        targetName,
        enabled,
        overwriteExisting:
          conflict.matchingUserServer !== null && overwriteExisting,
        envFillValues,
        headerFillValues,
      }),
    );
  };

  return (
    <div
      data-testid="native-mcp-import-dialog-body"
      className="flex min-h-0 flex-1 flex-col"
    >
      <AppDialogHeader flush className="shrink-0">
        <AppDialogTitle>
          {t("extensions.mcp.importDialog.title")}
        </AppDialogTitle>
        <AppDialogDescription>
          {t("extensions.mcp.importDialog.description")}
        </AppDialogDescription>
      </AppDialogHeader>

      <AppDialogBody className="flex flex-col gap-4 px-5 py-4">
        <ExtractedConfigPreviewCard preview={preview} />

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-3">
            <FormFieldLabel htmlFor="native-mcp-import-name">
              {t("extensions.mcp.importDialog.targetNameLabel")}
            </FormFieldLabel>
            <div className="inline-flex items-center gap-2">
              <span className="text-sm text-muted-foreground">
                {t("extensions.mcp.form.enabledLabel")}
              </span>
              <ToggleSwitch
                checked={enabled}
                disabled={submitting}
                testId="native-import-enabled-toggle"
                ariaLabel={t("extensions.mcp.form.enabledLabel")}
                onCheckedChange={setEnabled}
              />
            </div>
          </div>
          <Input
            id="native-mcp-import-name"
            data-testid="native-import-name-input"
            value={targetName}
            disabled={submitting}
            placeholder={t("extensions.mcp.form.namePlaceholder")}
            className="h-8 border-input-border bg-input text-base text-foreground placeholder:text-subtle-foreground"
            onChange={(event) => {
              setTargetName(event.target.value);
              setOverwriteExisting(false);
            }}
          />
          {!preview.nativeEnabled && (
            <p
              data-testid="native-import-disabled-hint"
              className="m-0 text-xs text-subtle-foreground"
            >
              {t("extensions.mcp.nativeDisabledBadge")}
            </p>
          )}
        </div>

        {conflict.matchingUserServer && (
          <div className="flex flex-col gap-2.5">
            <StatusAlert
              tone="warning"
              density="compact"
              data-testid="native-import-conflict-alert"
              icon={<ShieldAlert />}
              title={t("extensions.mcp.importDialog.conflictTitle", {
                name: conflict.matchingUserServer.name,
              })}
              description={t("extensions.mcp.importDialog.conflictDescription")}
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={submitting}
                  data-testid="native-import-rename-suggestion"
                  onClick={() => {
                    setTargetName(conflict.suggestedUniqueName);
                    setOverwriteExisting(false);
                  }}
                >
                  {t("extensions.mcp.importDialog.useSuggestedName", {
                    name: conflict.suggestedUniqueName,
                  })}
                </Button>
              }
            />
            <div className="inline-flex items-center gap-2">
              <AppCheckbox
                id="native-import-overwrite-checkbox"
                data-testid="native-import-overwrite-checkbox"
                checked={overwriteExisting}
                disabled={submitting}
                onCheckedChange={(checked) =>
                  setOverwriteExisting(Boolean(checked))
                }
              />
              <FormFieldLabel
                htmlFor="native-import-overwrite-checkbox"
                className="cursor-pointer text-sm font-normal text-foreground"
              >
                {t("extensions.mcp.importDialog.overwriteCheckboxLabel", {
                  name: conflict.matchingUserServer.name,
                })}
              </FormFieldLabel>
            </div>
          </div>
        )}

        {(conflict.sameNameAsNative || conflict.shadowsWorkspaceServer) && (
          <div
            data-testid="native-import-relation-notice"
            className="flex flex-col gap-1 text-sm text-subtle-foreground"
          >
            {conflict.sameNameAsNative && (
              <p className="m-0">
                {preview.overridesNativeOnSameName
                  ? t("extensions.mcp.importDialog.relationOverridesNative", {
                      source: preview.sourceLabel,
                    })
                  : t(
                      "extensions.mcp.importDialog.relationCoexistsWithNative",
                      {
                        source: preview.sourceLabel,
                      },
                    )}
              </p>
            )}
            {conflict.shadowsWorkspaceServer && (
              <p className="m-0">
                {t("extensions.mcp.importDialog.relationShadowsWorkspace")}
              </p>
            )}
          </div>
        )}

        {hasAnyRedaction && (
          <div
            data-testid="native-import-redacted-section"
            className="flex flex-col gap-3 border-t border-border-subtle pt-4"
          >
            <div className="flex flex-col gap-1">
              <span className="text-sm font-medium text-foreground">
                {t("extensions.mcp.importDialog.redactedTitle")}
              </span>
              <p className="m-0 text-sm text-muted-foreground">
                {t("extensions.mcp.importDialog.redactedDescription")}
              </p>
              {hasUrlRedaction && (
                <p className="m-0 text-sm text-warning-surface-foreground">
                  {t("extensions.mcp.importDialog.redactedUrlOrArgsHint")}
                </p>
              )}
            </div>

            <RedactedSecretInputs
              entries={redactedEnvEntries}
              idPrefix="native-import-env"
              testIdPrefix="native-import-env-fill"
              values={envFillValues}
              placeholder={t(
                "extensions.mcp.importDialog.secretFillPlaceholder",
              )}
              disabled={submitting}
              onChangeValue={(name, nextValue) =>
                setEnvFillValues((prev) => ({ ...prev, [name]: nextValue }))
              }
            />
            <RedactedSecretInputs
              entries={redactedHeaderEntries}
              idPrefix="native-import-header"
              testIdPrefix="native-import-header-fill"
              values={headerFillValues}
              placeholder={t(
                "extensions.mcp.importDialog.secretFillPlaceholder",
              )}
              disabled={submitting}
              onChangeValue={(name, nextValue) =>
                setHeaderFillValues((prev) => ({ ...prev, [name]: nextValue }))
              }
            />
          </div>
        )}
      </AppDialogBody>

      <AppDialogFooter flush={false} className="shrink-0 gap-2">
        <Button
          type="button"
          variant="outline"
          size="default"
          disabled={submitting}
          data-testid="native-import-cancel-btn"
          onClick={onCancel}
        >
          {t("extensions.mcp.form.cancel")}
        </Button>
        <Button
          type="button"
          variant={canSubmit ? "default" : "outline"}
          size="default"
          disabled={!canSubmit}
          data-testid="native-import-submit-btn"
          onClick={handleConfirm}
          className="gap-1.5"
        >
          <Download className="size-3.5" />
          <span>
            {conflict.matchingUserServer && overwriteExisting
              ? t("extensions.mcp.importDialog.confirmOverwriteAction")
              : t("extensions.mcp.importDialog.confirmImportAction")}
          </span>
        </Button>
      </AppDialogFooter>
    </div>
  );
}

// Modal wrapper hosting `NativeMcpImportDialogBody` with clean remount key per native preview.
export function NativeMcpImportDialog({
  open,
  preview,
  existingUserServers,
  workspaceServers,
  submitting = false,
  onSubmitImport,
  onClose,
}: NativeMcpImportDialogProps) {
  return (
    <Dialog
      open={open && preview !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          onClose();
        }
      }}
    >
      <AppDialogContent className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl">
        {preview && (
          <NativeMcpImportDialogBody
            key={`${preview.provider}:${preview.sourceName}`}
            preview={preview}
            existingUserServers={existingUserServers}
            workspaceServers={workspaceServers}
            submitting={submitting}
            onSubmitImport={(req) => void onSubmitImport(req)}
            onCancel={onClose}
          />
        )}
      </AppDialogContent>
    </Dialog>
  );
}
