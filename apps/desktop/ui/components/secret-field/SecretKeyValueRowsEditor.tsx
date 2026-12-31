/**
 * Shared key-value rows editor supporting plaintext values and 3-state masked secrets
 * (`keep` / `set` / `clear`) via `SecretField`, with linked `<label htmlFor>` toggle switches,
 * UTF-8 byte-length bounds, downgrade warnings, and add/remove focus restoration.
 * Consumed by both `ProviderEnvVarsEditor` and `ExternalMcpFormDialog`.
 */

import { Plus, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { GuardedActionButton } from "@/components/Overlays";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Input } from "@/components/ui/input";
import { cn, createClientId } from "@/lib/utils";
import { SecretField } from "./SecretField";
import type { SecretEditMode, SecretFieldDraft } from "./secretFieldModel";

const utf8Encoder = new TextEncoder();

export interface SecretKeyValueRow {
  rowId: string;
  name: string;
  sensitive: boolean;
  value: string;
  hasStoredSecret: boolean;
  secretMode: SecretEditMode;
}

export interface SecretKeyValueRowTestIds {
  row?: string;
  valueInput?: string;
  maskedBadge?: string;
  replaceSecret?: string;
  clearSecret?: string;
  keepSecret?: string;
  sensitiveToggle?: string;
}

export interface SecretKeyValueRowsEditorProps {
  rows: readonly SecretKeyValueRow[];
  label: string;
  description?: string;
  addLabel: string;
  keyLabel: string;
  valueLabel: string;
  keyPlaceholder: string;
  valuePlaceholder: string;
  secretPlaceholder: string;
  sensitiveLabel: string;
  removeLabel: string;
  disabled?: boolean;
  maxRows?: number;
  maxNameBytes?: number;
  maxValueBytes?: number;
  showColumnHeaders?: boolean;
  containerTestId?: string;
  addButtonTestId?: string;
  rowIdPrefix?: string;
  getRowTestIds?: (
    row: SecretKeyValueRow,
    index: number,
  ) => SecretKeyValueRowTestIds;
  onChange: (next: SecretKeyValueRow[]) => void;
}

// Projects a sensitive row onto a SecretFieldDraft without echoing stored secrets.
function toSecretDraft(row: SecretKeyValueRow): SecretFieldDraft {
  return {
    hasStoredSecret: row.hasStoredSecret,
    mode: row.secretMode,
    inputValue: row.value,
  };
}

// Checks whether a string fits within `maxBytes` UTF-8 bytes without encoding short strings.
function exceedsUtf8Bytes(value: string, maxBytes: number): boolean {
  if (value.length * 3 <= maxBytes) return false;
  return utf8Encoder.encode(value).byteLength > maxBytes;
}

// Formats a row-specific accessible control label using the key name when present or 1-based index.
function formatRowAriaLabel(
  baseLabel: string,
  row: SecretKeyValueRow,
  index: number,
): string {
  const key = row.name.trim();
  return key ? `${baseLabel} (${key})` : `${baseLabel} #${index + 1}`;
}

// Computes the next row state when toggling the Sensitive switch without leaking drafts.
function applySensitiveToggle(
  prev: SecretKeyValueRow,
  nextSensitive: boolean,
): { next: SecretKeyValueRow; clearedUnsavedDraft: boolean } {
  if (!nextSensitive) {
    const clearedUnsavedDraft =
      prev.secretMode === "set" && prev.value.length > 0;
    const hasSecretDraft = prev.hasStoredSecret || prev.secretMode === "set";
    return {
      clearedUnsavedDraft,
      next: {
        ...prev,
        sensitive: false,
        value: hasSecretDraft ? "" : prev.value,
        secretMode:
          prev.secretMode === "clear"
            ? "clear"
            : prev.hasStoredSecret
              ? "keep"
              : "set",
      },
    };
  }
  return {
    clearedUnsavedDraft: false,
    next: {
      ...prev,
      sensitive: true,
      value: prev.hasStoredSecret && !prev.value ? "" : prev.value,
      secretMode:
        prev.secretMode === "clear"
          ? "clear"
          : prev.hasStoredSecret && !prev.value
            ? "keep"
            : "set",
    },
  };
}

// Shared responsive grid aligning optional column headers with key/value/toggle/remove controls.
const ROW_GRID_CLASS =
  "grid grid-cols-1 items-center gap-2 sm:grid-cols-[minmax(8rem,12rem)_minmax(0,1fr)_auto_auto] sm:gap-x-3";

// Renders one editable key-value row with a shared SecretField toggle, warnings, and accessible label wiring.
function SecretKeyValueRowItem({
  row,
  index,
  testIds,
  disabled,
  maxNameBytes,
  maxValueBytes,
  keyLabel,
  valueLabel,
  keyPlaceholder,
  valuePlaceholder,
  secretPlaceholder,
  sensitiveLabel,
  removeLabel,
  keyInputRef,
  onUpdate,
  onRemove,
}: {
  row: SecretKeyValueRow;
  index: number;
  testIds: SecretKeyValueRowTestIds;
  disabled: boolean;
  maxNameBytes?: number;
  maxValueBytes?: number;
  keyLabel: string;
  valueLabel: string;
  keyPlaceholder: string;
  valuePlaceholder: string;
  secretPlaceholder: string;
  sensitiveLabel: string;
  removeLabel: string;
  keyInputRef: (node: HTMLInputElement | null) => void;
  onUpdate: (updater: (prev: SecretKeyValueRow) => SecretKeyValueRow) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const switchId = useId();
  const keyErrorId = useId();
  const valueErrorId = useId();
  const downgradeNoticeId = useId();
  const [clearedDraftNotice, setClearedDraftNotice] = useState(false);
  const rowKeyAria = formatRowAriaLabel(keyLabel, row, index);
  const rowValueAria = formatRowAriaLabel(valueLabel, row, index);
  const rowSensitiveAria = formatRowAriaLabel(sensitiveLabel, row, index);
  const rowRemoveAria = formatRowAriaLabel(removeLabel, row, index);

  const keyTooLong =
    maxNameBytes !== undefined && exceedsUtf8Bytes(row.name, maxNameBytes);
  const valueTooLarge =
    maxValueBytes !== undefined && exceedsUtf8Bytes(row.value, maxValueBytes);
  const willClearStored = row.hasStoredSecret && !row.sensitive;
  const valueDescribedBy =
    [
      valueTooLarge ? valueErrorId : null,
      willClearStored ? downgradeNoticeId : null,
    ]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <div className="flex flex-col gap-1">
      <div data-testid={testIds.row} className={ROW_GRID_CLASS}>
        <Input
          ref={keyInputRef}
          type="text"
          autoComplete="off"
          spellCheck={false}
          aria-label={rowKeyAria}
          aria-invalid={keyTooLong || undefined}
          aria-describedby={keyTooLong ? keyErrorId : undefined}
          placeholder={keyPlaceholder}
          disabled={disabled}
          value={row.name}
          onChange={(event) =>
            onUpdate((prev) => ({ ...prev, name: event.target.value }))
          }
          className="h-8 min-w-0 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-placeholder-foreground"
        />

        {row.sensitive ? (
          <SecretField
            compact
            draft={toSecretDraft(row)}
            disabled={disabled}
            ariaLabel={rowValueAria}
            ariaInvalid={valueTooLarge}
            ariaDescribedBy={valueDescribedBy}
            placeholder={secretPlaceholder}
            maskedBadgeTestId={testIds.maskedBadge}
            replaceTestId={testIds.replaceSecret}
            clearTestId={testIds.clearSecret}
            keepTestId={testIds.keepSecret}
            inputTestId={testIds.valueInput}
            onChange={(nextSecret) => {
              setClearedDraftNotice(false);
              onUpdate((prev) => ({
                ...prev,
                hasStoredSecret: nextSecret.hasStoredSecret,
                secretMode: nextSecret.mode,
                value: nextSecret.inputValue,
              }));
            }}
            className="min-w-0"
          />
        ) : (
          <Input
            type="text"
            autoComplete="off"
            spellCheck={false}
            data-testid={testIds.valueInput}
            aria-label={rowValueAria}
            aria-invalid={valueTooLarge || undefined}
            aria-describedby={valueDescribedBy}
            placeholder={valuePlaceholder}
            disabled={disabled}
            value={row.value}
            onChange={(event) => {
              setClearedDraftNotice(false);
              onUpdate((prev) => ({
                ...prev,
                value: event.target.value,
                secretMode: "set",
              }));
            }}
            className="h-8 min-w-0 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-placeholder-foreground"
          />
        )}

        <div className="inline-flex shrink-0 items-center gap-1.5">
          <ToggleSwitch
            id={switchId}
            checked={row.sensitive}
            disabled={disabled}
            ariaLabel={rowSensitiveAria}
            testId={testIds.sensitiveToggle}
            className="after:inset-x-0"
            onCheckedChange={(nextSensitive) => {
              let cleared = false;
              onUpdate((prev) => {
                const { next, clearedUnsavedDraft } = applySensitiveToggle(
                  prev,
                  nextSensitive,
                );
                cleared = clearedUnsavedDraft;
                return next;
              });
              setClearedDraftNotice(cleared);
            }}
          />
          <label
            htmlFor={switchId}
            className="cursor-pointer text-xs text-muted-foreground select-none"
          >
            {sensitiveLabel}
          </label>
        </div>

        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={disabled}
          aria-label={rowRemoveAria}
          onClick={onRemove}
          className="shrink-0 justify-self-end text-muted-foreground hover:text-destructive-surface-foreground"
        >
          <Trash2 className="size-3.5" />
        </Button>
      </div>

      {(willClearStored || clearedDraftNotice) && (
        <div
          role="status"
          className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-warning-surface-foreground"
        >
          {willClearStored && (
            <span id={downgradeNoticeId}>
              {t("provider.secretSensitiveOffWillClear")}
            </span>
          )}
          {clearedDraftNotice && (
            <span className="text-muted-foreground">
              {t("provider.secretUnsavedCleared")}
            </span>
          )}
        </div>
      )}
      {(keyTooLong || valueTooLarge) && (
        <div
          role="alert"
          className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-destructive-surface-foreground"
        >
          {keyTooLong && maxNameBytes !== undefined && (
            <span id={keyErrorId}>
              {t("provider.secretKeyTooLong", { max: maxNameBytes })}
            </span>
          )}
          {valueTooLarge && maxValueBytes !== undefined && (
            <span id={valueErrorId}>
              {t("provider.secretValueTooLarge", { max: maxValueBytes })}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

// Renders an editable list of plaintext or secret-masked key-value rows.
export function SecretKeyValueRowsEditor({
  rows,
  label,
  description,
  addLabel,
  keyLabel,
  valueLabel,
  keyPlaceholder,
  valuePlaceholder,
  secretPlaceholder,
  sensitiveLabel,
  removeLabel,
  disabled = false,
  maxRows,
  maxNameBytes,
  maxValueBytes,
  showColumnHeaders = false,
  containerTestId,
  addButtonTestId,
  rowIdPrefix = "kv",
  getRowTestIds,
  onChange,
}: SecretKeyValueRowsEditorProps) {
  const { t } = useTranslation();
  const groupLabelId = useId();
  const groupDescId = useId();
  const addButtonRef = useRef<HTMLButtonElement | null>(null);
  const keyInputRefs = useRef(new Map<string, HTMLInputElement | null>());
  const pendingFocusRef = useRef<string | "add" | null>(null);
  const atLimit = maxRows !== undefined && rows.length >= maxRows;

  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  useEffect(() => {
    const target = pendingFocusRef.current;
    if (!target) return;
    if (target === "add") {
      pendingFocusRef.current = null;
      addButtonRef.current?.focus();
      return;
    }
    const input = keyInputRefs.current.get(target);
    if (input) {
      pendingFocusRef.current = null;
      input.focus();
    } else if (!rows.some((row) => row.rowId === target)) {
      return;
    }
  }, [rows]);

  const updateRow = (
    rowId: string,
    updater: (row: SecretKeyValueRow) => SecretKeyValueRow,
  ) => {
    const nextRows = rowsRef.current.map((row) =>
      row.rowId === rowId ? updater(row) : row,
    );
    rowsRef.current = nextRows;
    onChange(nextRows);
  };

  const addRow = () => {
    if (maxRows !== undefined && rowsRef.current.length >= maxRows) return;
    const rowId = createClientId(rowIdPrefix);
    pendingFocusRef.current = rowId;
    const nextRows = [
      ...rowsRef.current,
      {
        rowId,
        name: "",
        sensitive: false,
        value: "",
        hasStoredSecret: false,
        secretMode: "set" as const,
      },
    ];
    rowsRef.current = nextRows;
    onChange(nextRows);
  };

  const removeRow = (index: number, rowId: string) => {
    const current = rowsRef.current;
    const resolvedIndex = current.findIndex((item) => item.rowId === rowId);
    const nextRows = current.filter((item) => item.rowId !== rowId);
    const targetIndex = resolvedIndex >= 0 ? resolvedIndex : index;
    const fallback = nextRows[targetIndex] ?? nextRows[targetIndex - 1];
    pendingFocusRef.current = fallback ? fallback.rowId : "add";
    rowsRef.current = nextRows;
    onChange(nextRows);
  };

  return (
    <fieldset
      aria-labelledby={groupLabelId}
      aria-describedby={description ? groupDescId : undefined}
      data-testid={containerTestId}
      className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span
            id={groupLabelId}
            className="shrink-0 text-base font-medium text-foreground"
          >
            {label}
          </span>
          {description && (
            <p id={groupDescId} className="m-0 text-sm text-subtle-foreground">
              {description}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {atLimit && maxRows !== undefined && (
            <span className="font-mono text-xs tabular-nums text-subtle-foreground">
              {rows.length}/{maxRows}
            </span>
          )}
          <GuardedActionButton
            ref={addButtonRef}
            type="button"
            variant="outline"
            size="sm"
            data-testid={addButtonTestId}
            disabled={disabled || atLimit}
            disabledReason={
              atLimit && maxRows !== undefined
                ? t("provider.secretRowLimitReached", { max: maxRows })
                : null
            }
            onClick={addRow}
            className="shrink-0"
          >
            <Plus data-icon="inline-start" />
            {addLabel}
          </GuardedActionButton>
        </div>
      </div>

      {rows.length > 0 && (
        <div className="flex flex-col gap-2">
          {showColumnHeaders && (
            <div
              aria-hidden="true"
              className={cn(
                ROW_GRID_CLASS,
                "hidden sm:grid text-xs text-muted-foreground",
              )}
            >
              <span>{keyLabel}</span>
              <span>{valueLabel}</span>
              <span className="invisible inline-flex items-center gap-1.5">
                <span className="w-8" />
                <span className="text-xs">{sensitiveLabel}</span>
              </span>
              <span className="size-6" />
            </div>
          )}
          {rows.map((row, index) => (
            <SecretKeyValueRowItem
              key={row.rowId}
              row={row}
              index={index}
              testIds={getRowTestIds?.(row, index) ?? {}}
              disabled={disabled}
              maxNameBytes={maxNameBytes}
              maxValueBytes={maxValueBytes}
              keyLabel={keyLabel}
              valueLabel={valueLabel}
              keyPlaceholder={keyPlaceholder}
              valuePlaceholder={valuePlaceholder}
              secretPlaceholder={secretPlaceholder}
              sensitiveLabel={sensitiveLabel}
              removeLabel={removeLabel}
              keyInputRef={(node) => {
                if (node) keyInputRefs.current.set(row.rowId, node);
                else keyInputRefs.current.delete(row.rowId);
              }}
              onUpdate={(updater) => updateRow(row.rowId, updater)}
              onRemove={() => removeRow(index, row.rowId)}
            />
          ))}
        </div>
      )}
    </fieldset>
  );
}
