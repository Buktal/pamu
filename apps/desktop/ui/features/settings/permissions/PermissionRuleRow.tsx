/**
 * Renders one saved workspace command rule row with inline editing and one-click revoke.
 */

import type { CommandRuleEffect } from "@pamu/contracts";
import { Check, Pencil, ShieldBan, ShieldCheck, Trash2, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppInputGroup, AppInputGroupInput } from "@/components/FormField";
import { SegmentedControl } from "@/components/SegmentedControl";
import { StatusBadge } from "@/components/StatusBadge";
import {
  createImeCompositionGuard,
  isSubmitEnterBlocked,
  shouldSuppressImeKeyEvent,
} from "@/lib/ime";
import {
  type CommandRuleRowEntry,
  formatCommandRulePatternError,
  validateCommandRulePattern,
} from "./permissionRulesModel";

export interface PermissionRuleRowProps {
  entry: CommandRuleRowEntry;
  showScopeBadge: boolean;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  busy: boolean;
  onUpdate: (
    scopeKey: string,
    ruleId: string,
    createdAt: number,
    nextEffect: CommandRuleEffect,
    nextPattern: string,
  ) => Promise<boolean>;
  onDelete: (scopeKey: string, ruleId: string) => Promise<void>;
}

// Displays one persisted command rule with inline edit and one-click delete controls.
export function PermissionRuleRow({
  entry,
  showScopeBadge,
  editing,
  onEditingChange,
  busy,
  onUpdate,
  onDelete,
}: PermissionRuleRowProps) {
  const { t } = useTranslation();
  const errorId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const editButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasEditingRef = useRef(editing);
  const restoreFocusRef = useRef(false);
  const imeGuardRef = useRef(createImeCompositionGuard());
  const [draftEffect, setDraftEffect] = useState<CommandRuleEffect>(
    entry.rule.effect,
  );
  const [draftPattern, setDraftPattern] = useState(entry.rule.pattern);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    const wasEditing = wasEditingRef.current;
    wasEditingRef.current = editing;
    if (!wasEditing && editing) {
      restoreFocusRef.current = false;
      inputRef.current?.focus();
    } else if (wasEditing && !editing) {
      imeGuardRef.current.reset();
      if (restoreFocusRef.current) {
        restoreFocusRef.current = false;
        editButtonRef.current?.focus();
      }
    }
  }, [editing]);

  const isAllow = entry.rule.effect === "allow";

  const startEdit = () => {
    setDraftEffect(entry.rule.effect);
    setDraftPattern(entry.rule.pattern);
    setValidationError(null);
    onEditingChange(true);
  };

  const cancelEdit = () => {
    restoreFocusRef.current = true;
    onEditingChange(false);
    setValidationError(null);
  };

  const commitEdit = async () => {
    if (busy) return;
    const error = validateCommandRulePattern(draftPattern);
    if (error) {
      setValidationError(formatCommandRulePatternError(error, t));
      return;
    }
    setValidationError(null);
    const saved = await onUpdate(
      entry.scopeKey,
      entry.rule.id,
      entry.rule.createdAt,
      draftEffect,
      draftPattern.trim(),
    );
    if (saved) {
      restoreFocusRef.current = true;
      onEditingChange(false);
    } else {
      setValidationError(t("settings.permissions.error.saveFailed"));
    }
  };

  const isDirty =
    draftEffect !== entry.rule.effect ||
    draftPattern.trim() !== entry.rule.pattern;

  if (editing) {
    return (
      <div
        data-testid="permission-rule-row-editing"
        className="flex flex-col gap-2 px-4 py-3"
      >
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            variant="recessed"
            size="sm"
            value={draftEffect}
            disabled={busy}
            ariaLabel={t("settings.permissions.effectLabel")}
            onValueChange={setDraftEffect}
            options={[
              {
                value: "allow",
                label: t("settings.permissions.effectAllow"),
                icon: <ShieldCheck />,
              },
              {
                value: "deny",
                label: t("settings.permissions.effectDeny"),
                icon: <ShieldBan />,
              },
            ]}
          />
          <div className="min-w-48 flex-1">
            <AppInputGroup>
              <AppInputGroupInput
                ref={inputRef}
                type="text"
                disabled={busy}
                value={draftPattern}
                aria-invalid={validationError ? true : undefined}
                aria-describedby={validationError ? errorId : undefined}
                onChange={(event) => {
                  setDraftPattern(event.target.value);
                  setValidationError(null);
                }}
                onCompositionStart={() =>
                  imeGuardRef.current.onCompositionStart()
                }
                onCompositionEnd={() => imeGuardRef.current.onCompositionEnd()}
                onKeyDown={(event) => {
                  if (shouldSuppressImeKeyEvent(event, imeGuardRef.current)) {
                    return;
                  }
                  if (event.key === "Enter") {
                    if (
                      isSubmitEnterBlocked(
                        event.nativeEvent,
                        imeGuardRef.current,
                      )
                    ) {
                      return;
                    }
                    event.preventDefault();
                    void commitEdit();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    cancelEdit();
                  }
                }}
                aria-label={t("settings.permissions.patternLabel")}
                className="font-mono text-sm"
              />
            </AppInputGroup>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant={isDirty ? "default" : "outline"}
              size="lg"
              disabled={busy}
              data-testid="permission-rule-save-edit"
              onClick={() => void commitEdit()}
            >
              <Check data-icon="inline-start" />
              {t("settings.permissions.saveAction")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={busy}
              aria-label={t("settings.permissions.cancelAction")}
              onClick={cancelEdit}
            >
              <X />
            </Button>
          </div>
        </div>
        {validationError && (
          <p
            id={errorId}
            role="alert"
            className="text-xs text-destructive-surface-foreground"
          >
            {validationError}
          </p>
        )}
      </div>
    );
  }

  return (
    <div
      data-testid="permission-rule-row"
      data-rule-effect={entry.rule.effect}
      className="flex items-center justify-between gap-3 px-4 py-2.5"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        {isAllow ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
            <ShieldCheck className="size-3.5 shrink-0 text-success" />
            {t("settings.permissions.effectAllow")}
          </span>
        ) : (
          <StatusBadge tone="destructive" className="shrink-0 gap-1">
            <ShieldBan className="size-3.5 shrink-0" />
            {t("settings.permissions.effectDeny")}
          </StatusBadge>
        )}
        <code className="min-w-0 truncate font-mono text-sm text-foreground">
          {entry.rule.pattern}
        </code>
        {showScopeBadge && (
          <>
            <span aria-hidden="true" className="text-subtle-foreground">
              ·
            </span>
            <span
              title={entry.scopeKey}
              className="max-w-48 truncate text-xs text-subtle-foreground"
            >
              {entry.scopeLabel}
            </span>
          </>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Button
          ref={editButtonRef}
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={busy}
          data-testid="permission-rule-edit-button"
          aria-label={`${t("settings.permissions.editAction")}: ${entry.rule.pattern}`}
          onClick={startEdit}
          className="text-muted-foreground hover:text-foreground"
        >
          <Pencil />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={busy}
          data-testid="permission-rule-delete-button"
          aria-label={`${t("settings.permissions.deleteAction")}: ${entry.rule.pattern}`}
          onClick={() => void onDelete(entry.scopeKey, entry.rule.id)}
          className="text-muted-foreground hover:text-destructive-surface-foreground"
        >
          <Trash2 />
        </Button>
      </div>
    </div>
  );
}
