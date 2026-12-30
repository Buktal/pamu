/**
 * Renders one saved workspace command rule row with inline editing and one-click revoke.
 */

import type { CommandRuleEffect } from "@pamu/contracts";
import { cn } from "cn";
import { Check, Pencil, ShieldBan, ShieldCheck, Trash2, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  AppSelect,
} from "@/components/FormField";
import { isImeComposing } from "@/lib/shortcuts";
import {
  type CommandRuleRowEntry,
  validateCommandRulePattern,
} from "./permissionRulesModel";

export interface PermissionRuleRowProps {
  entry: CommandRuleRowEntry;
  showScopeBadge: boolean;
  busy: boolean;
  onUpdate: (
    scopeKey: string,
    ruleId: string,
    createdAt: number,
    nextEffect: CommandRuleEffect,
    nextPattern: string,
  ) => Promise<void>;
  onDelete: (scopeKey: string, ruleId: string) => Promise<void>;
}

// Displays one persisted command rule with inline edit and one-click delete controls.
export function PermissionRuleRow({
  entry,
  showScopeBadge,
  busy,
  onUpdate,
  onDelete,
}: PermissionRuleRowProps) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [draftEffect, setDraftEffect] = useState<CommandRuleEffect>(
    entry.rule.effect,
  );
  const [draftPattern, setDraftPattern] = useState(entry.rule.pattern);
  const [validationError, setValidationError] = useState<string | null>(null);

  const isAllow = entry.rule.effect === "allow";

  const startEdit = () => {
    setDraftEffect(entry.rule.effect);
    setDraftPattern(entry.rule.pattern);
    setValidationError(null);
    setEditing(true);
  };

  const cancelEdit = () => {
    setEditing(false);
    setValidationError(null);
  };

  const commitEdit = async () => {
    const error = validateCommandRulePattern(draftPattern);
    if (error) {
      setValidationError(t(`settings.permissions.error.${error}`));
      return;
    }
    setValidationError(null);
    await onUpdate(
      entry.scopeKey,
      entry.rule.id,
      entry.rule.createdAt,
      draftEffect,
      draftPattern.trim(),
    );
    setEditing(false);
  };

  if (editing) {
    return (
      <div
        data-testid="permission-rule-row-editing"
        className="flex flex-col gap-2 px-4 py-3"
      >
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-32 shrink-0">
            <AppSelect
              value={draftEffect}
              onValueChange={(value) => setDraftEffect(value)}
              options={[
                {
                  value: "allow",
                  label: t("settings.permissions.effectAllow"),
                },
                { value: "deny", label: t("settings.permissions.effectDeny") },
              ]}
              ariaLabel={t("settings.permissions.effectLabel")}
            />
          </div>
          <div className="min-w-48 flex-1">
            <AppInputGroup>
              <AppInputGroupInput
                type="text"
                value={draftPattern}
                onChange={(event) => {
                  setDraftPattern(event.target.value);
                  setValidationError(null);
                }}
                onKeyDown={(event) => {
                  if (isImeComposing(event.nativeEvent)) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void commitEdit();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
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
              variant="secondary"
              size="sm"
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
          <p className="text-xs text-destructive-surface-foreground">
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
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium",
            isAllow
              ? "bg-success-surface text-success-surface-foreground"
              : "bg-destructive-surface text-destructive-surface-foreground",
          )}
        >
          {isAllow ? (
            <ShieldCheck className="size-3.5 shrink-0" />
          ) : (
            <ShieldBan className="size-3.5 shrink-0" />
          )}
          {isAllow
            ? t("settings.permissions.effectAllow")
            : t("settings.permissions.effectDeny")}
        </span>
        <code className="min-w-0 truncate font-mono text-sm text-foreground">
          {entry.rule.pattern}
        </code>
        {showScopeBadge && (
          <span
            title={entry.scopeKey}
            className="max-w-48 truncate rounded-md bg-surface px-1.5 py-0.5 text-xs text-subtle-foreground"
          >
            {entry.scopeLabel}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={busy}
          data-testid="permission-rule-edit-button"
          aria-label={t("settings.permissions.editAction")}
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
          aria-label={t("settings.permissions.deleteAction")}
          onClick={() => void onDelete(entry.scopeKey, entry.rule.id)}
          className="text-muted-foreground hover:text-destructive-surface-foreground"
        >
          <Trash2 />
        </Button>
      </div>
    </div>
  );
}
